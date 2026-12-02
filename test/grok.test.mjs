/**
 * Grok route regressions: the terminal stop reason, missing/partial cost, and
 * non-OAuth account detection. Every fixture is local.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SignInManager, readGrokCliUsage } from '../index.js'
import { drain, mount, turn } from './_harness.mjs'
import { assertEqual } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-grok-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

// `end.stopReason` was dropped, so truncation finished as a clean stop.
const cli = join(root, 'grok.mjs')
writeFileSync(cli, [
  `console.log(JSON.stringify({type:'text',data:'partial'}))`,
  `console.log(JSON.stringify({type:'end',stopReason:'max_tokens',usage:{input_tokens:10,output_tokens:2}}))`,
].join('\n'))
const { adapter } = mount({
  providers: { opencode: false, codex: false, grok: { bin: process.execPath, buildArgs: () => [cli] } },
})
const result = await drain(adapter, turn('grok', 'grok-4.7'))
assertEqual(result.error, null, 'a max-token turn still completes')
assertEqual(result.chunks.at(-1)?.reason.kind, 'max-tokens', 'the stop reason reaches the finish chunk')

function session(id, costUsdTicks, extra = {}) {
  const dir = join(root, 'sessions', 'workspace', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'usage.json'), JSON.stringify({
    session: { endedAt: '2026-10-17T12:00:00Z', inputTokens: 10, outputTokens: 2, costUsdTicks, ...extra },
    turns: [],
  }))
}

session('free', undefined)
const costless = readGrokCliUsage(join(root, 'sessions'))
assertEqual(costless.available, true, 'the session is counted')
assertEqual(costless.capabilities.cost, false, 'a missing cost is not a reported zero')

rmSync(join(root, 'sessions'), { recursive: true, force: true })
session('priced', 1234)
const priced = readGrokCliUsage(join(root, 'sessions'))
assertEqual(priced.capabilities.cost, true, 'a reported cost is available')
assertEqual(priced.costUsd, 1234 / 1e10, 'ticks are converted to USD')

// API-key accounts are usable even without an OAuth login.
const status = new SignInManager({
  cwd: root,
  providers: { grok: { bin: process.execPath, statusArgs: ['-e', "console.log('You are using XAI_API_KEY.')"] } },
})
assertEqual((await status.status('grok')).signedIn, true, 'API-key auth counts as signed in')

rmSync(root, { recursive: true, force: true })
console.log('ok  grok.test')
