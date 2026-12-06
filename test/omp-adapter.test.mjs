/**
 * omp adapter defect regressions. Each case drives the built-in omp route
 * through a local stub and never touches an account or the network.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { mount, drain, textOf } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-omp-adapter-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

/** A launcher that resolves to `node <stub>` and forwards the omp argv. */
function wrapperFor(stubName) {
  if (process.platform !== 'win32') {
    const file = join(root, `${stubName.replace(/\.mjs$/, '')}.sh`)
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${join(root, stubName)}" "$@"\n`, 'utf8')
    chmodSync(file, 0o755)
    return file
  }
  const file = join(root, `${stubName.replace(/\.mjs$/, '')}.cmd`)
  writeFileSync(
    file,
    `@echo off\r\n"${process.execPath}" "%~dp0${stubName}" %*\r\n`,
    'utf8',
  )
  return file
}

function mountDefaultOmp(stubName, services = {}, extra = {}) {
  const stub = join(root, stubName)
  return mount({
    providers: {
      grok: false,
      codex: false,
      opencode: false,
      hermes: false,
      omp: {
        bin: wrapperFor(stubName),
        modelInfoArgs: [stub, 'models'],
        statusArgs: [stub, 'models'],
        quotaArgs: [stub, 'usage'],
        ...extra,
      },
    },
  }, services)
}

const imageTurn = (marker, attachmentId = 'image-1') => ({
  provider: 'omp',
  model: 'nous/deepseek/x',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: marker },
      { type: 'image', attachment: { attachmentId } },
    ],
  }],
})

test('image turn sends the prompt on argv and leaves stdin unused', async () => {
  const probe = join(root, 'argv-probe.json')
  const stub = join(root, 'argv-stub.mjs')
  writeFileSync(
    stub,
    `import { writeFileSync } from 'node:fs'
const probe = ${JSON.stringify(probe)}
let input = ''
let done = false
const finish = () => {
  if (done) return
  done = true
  writeFileSync(probe, JSON.stringify({ argv: process.argv.slice(2), stdin: input }))
  console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'IMAGE-OK' } }))
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1 } } }))
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', finish)
process.stdin.on('close', finish)
setTimeout(finish, 500)
`,
    'utf8',
  )
  const attachments = {
    async readImage() {
      return { ref: { mediaType: 'image/png' }, data: new Uint8Array([1, 2, 3]) }
    },
  }
  const { adapter } = mountDefaultOmp('argv-stub.mjs', { attachments })
  const marker = 'FULL-PROMPT-MARKER'
  const result = await drain(adapter, imageTurn(marker))
  assertEqual(result.error, null, 'the image turn completes')
  assertEqual(textOf(result), 'IMAGE-OK', 'the stub answer is streamed')
  const record = JSON.parse(readFileSync(probe, 'utf8'))
  assert(record.argv.some((arg) => arg.includes(marker)), 'the full prompt is an argv element')
  assert(record.argv.some((arg) => arg.startsWith('@') && arg.endsWith('.png')), 'the image stays an @file argv element')
  assertEqual(record.stdin, '', 'the prompt is not also piped on stdin')
})

test('the omp route rejects images above 5 MiB and accepts 4.9 MiB', async () => {
  const stub = join(root, 'limit-stub.mjs')
  writeFileSync(
    stub,
    `let done = false
const finish = () => {
  if (done) return
  done = true
  console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'LIMIT-OK' } }))
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1 } } }))
}
process.stdin.resume()
process.stdin.on('end', finish)
setTimeout(finish, 200)
`,
    'utf8',
  )
  const image = (bytes) => ({
    async readImage() {
      return { ref: { mediaType: 'image/png' }, data: new Uint8Array(bytes) }
    },
  })
  const over = mountDefaultOmp('limit-stub.mjs', { attachments: image(6 * 1024 * 1024) })
  const rejected = await drain(over.adapter, imageTurn('too big'))
  assertMatch(rejected.error ?? '', /up to 5 MiB/, 'omp rejects a 6 MiB attachment at the route boundary')

  const under = mountDefaultOmp('limit-stub.mjs', { attachments: image(4.9 * 1024 * 1024) })
  const accepted = await drain(under.adapter, imageTurn('just under the cap'))
  assertEqual(accepted.error, null, 'a 4.9 MiB attachment is accepted')
  assertEqual(textOf(accepted), 'LIMIT-OK', 'the accepted attachment reaches the model')
})

test('fatal omp stderr reports the error line without source frames', async () => {
  const stub = join(root, 'fatal-stub.mjs')
  writeFileSync(
    stub,
    `const command = process.argv[2]
if (command === 'models') {
  console.log(JSON.stringify({ models: [{ selector: 'nous/deepseek/x' }] }))
  process.exit(0)
}
process.stderr.write('error: No API key found for provider "openai-codex". Run omp login openai-codex-device.\\n    at resolveKey (/home/user/omp/auth.ts:42:11)\\n    at async main (/home/user/omp/main.ts:10:3)\\n')
process.exit(1)
`,
    'utf8',
  )
  const { adapter } = mountDefaultOmp('fatal-stub.mjs')
  const result = await drain(adapter, {
    provider: 'omp',
    model: 'nous/deepseek/x',
    messages: [{ role: 'user', content: 'hello' }],
  })
  assertMatch(result.error ?? '', /No API key found for provider "openai-codex"/, 'the fatal error line is surfaced')
  assert(!/auth\.ts|main\.ts|:\d+:\d+/.test(result.error ?? ''), 'the source-code frame dump is dropped')
})

test('quota reports use accountId before the report index', async () => {
  const stub = join(root, 'quota-stub.mjs')
  writeFileSync(
    stub,
    `const command = process.argv[2]
if (command === 'usage') {
  console.log(JSON.stringify({ reports: [{
    provider: 'openai-codex',
    metadata: { accountId: 'acct-live-7', planType: 'team', email: 'do-not-leak@example.test' },
    limits: [{ id: 'primary', label: '5 hours', window: { durationMs: 18000000 }, amount: { usedFraction: 0.5 } }],
  }] }))
} else {
  console.log(JSON.stringify({ models: [{ selector: 'nous/deepseek/x' }] }))
}
`,
    'utf8',
  )
  const { adapter } = mount({
    providers: {
      grok: false,
      codex: false,
      opencode: false,
      hermes: false,
      omp: {
        bin: process.execPath,
        modelInfoArgs: [stub, 'models'],
        quotaArgs: [stub, 'usage'],
      },
    },
  })
  const usage = await adapter.cliUsage(0)
  assertEqual(usage.omp.quotas[0].account, 'acct-live-7', 'the live accountId identifies the account')
  assert(!JSON.stringify(usage.omp.quotas).includes('do-not-leak'), 'account emails never enter the payload')
})

after(() => rmSync(root, { recursive: true, force: true }))
