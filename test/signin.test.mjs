/**
 * Sign-in test: unit-checks the device-code parser, then drives the real
 * SignInManager against a stub CLI that mimics `grok login --device-auth`, and
 * checks that a signed-out route surfaces the device code through the turn
 * error instead of just failing.
 */
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SignInManager, parseDeviceInfo } from '../index.js'
import { mount } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const stub = join(here, 'stubs', 'stub-cli.mjs')

// A failed status command must not become a positive OpenCode sign-in result.
const missingCli = new SignInManager({ cwd: here, providers: {
  opencode: { bin: join(here, 'definitely-missing-auth-cli.exe') },
} })
assertEqual((await missingCli.status('opencode')).signedIn, false, 'a missing OpenCode CLI cannot report signed in')
const failedProbe = new SignInManager({ cwd: here, providers: {
  opencode: { bin: process.execPath, statusArgs: ['-e', "console.log('OpenCode stored');console.error('status probe failed');process.exit(1)"] },
} })
assertEqual((await failedProbe.status('opencode')).signedIn, false, 'a failed OpenCode status probe cannot report signed in')
const emptyProbe = new SignInManager({cwd:here,providers:{opencode:{bin:process.execPath,statusArgs:['-e','process.exit(0)']}}})
assertEqual((await emptyProbe.status('opencode')).signedIn,false,'empty successful output is not proof of authentication')
assert(emptyProbe.routeFor('opencode').loginArgs.includes('--standalone'), 'OpenCode login uses a private CLI instance to print device instructions')

const flag = join(tmpdir(), `dsh-llm-cli-stub-flag-${process.pid}`)
process.env.STUB_FLAG = flag
rmSync(flag, { force: true })

const parsed = parseDeviceInfo(
  'To sign in, open this URL in your browser:\n  https://accounts.x.ai/oauth2/device?user_code=BRT7-Y2BB\nConfirm this code in your browser:\n  BRT7-Y2BB',
)
assertEqual(parsed.url, 'https://accounts.x.ai/oauth2/device?user_code=BRT7-Y2BB', 'device URL is parsed')
assertEqual(parsed.code, 'BRT7-Y2BB', 'device code is parsed')
assertEqual(parseDeviceInfo('\x1b[94mAB12-CDE34\x1b[0m').code,'AB12-CDE34','longer ANSI-colored Codex device codes are preserved')
const splitFile=join(tmpdir(),`dsh-login-split-${process.pid}.mjs`)
writeFileSync(splitFile,"console.log('Open https://example.test/device');setTimeout(()=>console.log('AB12-CDE34'),750);setTimeout(()=>{},10000)")
const split=new SignInManager({cwd:here,providers:{codex:{bin:process.execPath,loginArgs:[splitFile]}}})
try {
  const [instruction, retry] = await Promise.all([split.start('codex'), split.start('codex')])
  assertEqual(instruction.code,'AB12-CDE34','the code is collected even when it follows the URL in a later write')
  assertEqual(retry.code, instruction.code, 'an overlapping request waits for the same device code')
  assertEqual(retry.url, instruction.url, 'an overlapping request gets the same device URL')
  assertEqual(retry.resumed, true, 'an overlapping request reuses the pending login')
} finally {
  const entry = split.pending.get('codex')
  split.cancel('codex')
  if (entry) await entry.done
  rmSync(splitFile, { force: true })
}
const rejectedFile=join(tmpdir(),`dsh-login-rejected-${process.pid}.mjs`)
writeFileSync(rejectedFile,"console.log('Open https://example.test/device?user_code=FAIL-1234');process.exit(3)")
const rejected=new SignInManager({cwd:here,providers:{codex:{bin:process.execPath,loginArgs:[rejectedFile]}}})
let rejectedError
try{await rejected.start('codex')}catch(error){rejectedError=error.message}
assertMatch(rejectedError??'',/sign-in.*failed|exited/,'a failed login is not accepted just because its output contained a URL')
rmSync(rejectedFile,{force:true})

const manager = new SignInManager({
  cwd: here,
  providers: {
    grok: { bin: process.execPath, loginArgs: [stub, 'login', flag], statusArgs: [stub, 'models', flag] },
  },
})

assertEqual((await manager.status('grok')).signedIn, false, 'starts signed out')
const started = await manager.start('grok')
assertMatch(started.code ?? started.url ?? '', /TEST-1234/, 'start returns the device code')
assertEqual((await manager.settle('grok', 500)).pending, true, 'settle reports pending before approval')
const settled = await manager.settle('grok', 15000)
assertEqual(settled.pending, false, 'settle completes after approval')
assertEqual((await manager.status('grok')).signedIn, true, 'ends signed in')

// Auto sign-in: a route whose CLI is signed out must surface the device code
// through the turn's error instead of just failing.
rmSync(flag, { force: true })
const { adapter: captured } = mount({
  cwd: here,
  providers: {
    // OpenCode is explicitly optional, so use a route that requires sign-in.
    grok: {
      bin: process.execPath,
      statusArgs: [stub, 'models'],
      loginArgs: [stub, 'login'],
      signedIn: (out) => /logged in/i.test(out) && !/not authenticated/i.test(out),
      buildArgs: () => [stub, 'fail'],
    },
    opencode: false,
  },
})

let autoError
try {
  for await (const _chunk of captured.stream({
    provider: 'grok',
    model: 'stub',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    /* no chunks expected */
  }
} catch (error) {
  autoError = error.message
}
assert(/sign in|https?:\/\//i.test(autoError ?? ''), `a signed-out turn offers a sign-in path (got: ${autoError})`)

// A sign-in nobody comes back to must not leave the CLI waiting forever. The
// device code expires anyway, so the manager closes its own window.
const ttl = new SignInManager({
  cwd: here,
  signInTtlMs: 300,
  providers: { grok: { bin: process.execPath, loginArgs: [stub, 'login'], statusArgs: [stub, 'models'] } },
})
rmSync(flag, { force: true })
const waiting = await ttl.start('grok')
assert(waiting.code ?? waiting.url, 'the device instruction is returned')
assertEqual(ttl.pending.size, 1, 'the sign-in waits for a human')
await new Promise((resolve) => setTimeout(resolve, 700))
assertEqual(ttl.pending.size, 0, 'the waiting sign-in is closed after its TTL')
const restarted = await ttl.start('grok')
assert(!restarted.resumed, 'a closed sign-in can be started again')
await new Promise((resolve) => setTimeout(resolve, 700))
assertEqual(ttl.pending.size, 0, 'the restarted sign-in is closed the same way')
rmSync(flag, { force: true })

// Completion/cancellation must release a session even when nobody calls settle.
const unattended = new SignInManager({
  cwd: here,
  signInTtlMs: 10000,
  providers: { grok: { bin: process.execPath, loginArgs: [stub, 'login'], statusArgs: [stub, 'models'] } },
})
await unattended.start('grok')
const finished = unattended.pending.get('grok')
await finished.done
await new Promise((resolve) => setTimeout(resolve, 0))
assertEqual(unattended.pending.size, 0, 'a completed sign-in releases its pending entry without polling')
rmSync(flag, { force: true })
await unattended.start('grok')
const cancelled = unattended.pending.get('grok')
assertEqual(unattended.cancel('grok'), true, 'cancel closes a waiting sign-in')
await cancelled.done
assertEqual(unattended.pending.size, 0, 'cancel releases its pending entry')
const aborted = new AbortController()
aborted.abort()
let abortError
try { await unattended.start('grok', aborted.signal) } catch (error) { abortError = error.message }
assertMatch(abortError ?? '', /aborted/, 'a pre-aborted sign-in does not spawn')

rmSync(flag, { force: true })
console.log('ok  signin.test')
