/**
 * Codex runtime regressions:
 * - an app-server completed item must fill a mid-stream gap once;
 * - a nonfatal item warning must not fail an otherwise complete turn.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { drain, mount, textOf, turn } from './_harness.mjs'
import { assert, assertEqual } from './_assert.mjs'

const codex = mount({
  providers: { grok: false, opencode: false, codex: { bin: process.execPath, appServer: true } },
})
const stub = join(codex.root, 'rpc.mjs')
writeFileSync(stub, `
import { createInterface } from 'node:readline'
const send = (p) => console.log(JSON.stringify(p))
for await (const line of createInterface({ input: process.stdin })) {
  const p = JSON.parse(line)
  if (p.method === 'initialize') send({ id: p.id, result: {} })
  if (p.method === 'account/rateLimits/read') send({ id: p.id, result: { rateLimits: { primary: null, secondary: null } } })
  if (p.method === 'thread/start') send({ id: p.id, result: { thread: { id: 'thread' } } })
  if (p.method === 'turn/start') {
    send({ id: p.id, result: { turn: { id: 'turn' } } })
    send({ method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'FIRST' } })
    send({ method: 'item/completed', params: { item: { id: 'a', type: 'agentMessage', text: 'FIRST SECOND' } } })
    send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } })
  }
}
`)
codex.adapter.config.providers.codex.appServerArgs = [stub]
const chunks = []
for await (const chunk of codex.adapter.stream(turn('codex', 'm'))) chunks.push(chunk)
assertEqual(textOf({ chunks }), 'FIRST SECOND', 'a completed item fills the missing suffix')
assertEqual(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''),
  'FIRST SECOND', 'the suffix is emitted exactly once')
assertEqual(chunks.at(-1)?.reason.kind, 'stop', 'the turn still completes')

const exec = mount({
  providers: { grok: false, opencode: false, codex: { bin: process.execPath, appServer: false } },
})
const execStub = join(exec.root, 'exec.mjs')
writeFileSync(execStub, `
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'error', message: 'Model metadata not found. Defaulting to fallback metadata.' } }))
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ANSWER' } }))
`)
exec.adapter.config.providers.codex.buildArgs = () => [execStub]
const warning = await drain(exec.adapter, turn('codex', 'm'))
assertEqual(warning.error, null, 'a nonfatal item warning does not fail the turn')
assertEqual(textOf(warning), 'ANSWER', 'the answer survives the warning')

console.log('ok  codex-runtime.test')
