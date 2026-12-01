/**
 * Subagent test: each enabled CLI route registers as a Harness subagent
 * provider, the model-facing `cli_subagent` tool returns the child's final
 * text, and a host-provided provider with the same name is not replaced.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount, subagentRegistry } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const cli = (root, body) => {
  const file = join(root, 'subagent-cli.mjs')
  writeFileSync(file, body, 'utf8')
  return file
}

const m = mount({ providers: {
  grok: false,
  codex: false,
  opencode: { bin: process.execPath, buildArgs: (_model, prompt) => [cli(m.root, `console.log(JSON.stringify({type:'text',part:{text:process.cwd()+'|'+process.argv[2]}}))`), prompt] },
} })
assertEqual(m.subagents.list(), ['opencode'], 'an enabled route registers its subagent provider')
const tool = m.tools.find((entry) => entry.name === 'cli_subagent')
assert(tool, 'the model-facing delegation tool is registered')

const parent = { session: { header: { cwd: m.root } } }
const exec = { agent: parent, signal: new AbortController().signal }
const answer = await tool.execute({ provider: 'opencode', task: 'raw task text' }, exec)
assertEqual(answer, `${m.root}|raw task text`, 'the child runs in the parent workspace with the raw task')

const provider = m.subagents.getProvider('opencode')
assertEqual(provider.inheritsParentContext, false, 'a CLI child starts without the parent conversation')
assertEqual(provider.capabilities.outputSchema, false, 'the provider advertises no in-process capabilities')
const run = await provider.start({ prompt: [{ type: 'text', text: 'direct task' }], parent, signal: exec.signal })
assertEqual(run.localAgent, undefined, 'an out-of-process CLI run has no local agent')
const direct = await run.result
assertEqual(direct.stopReason, 'completed', 'the direct run reports completion')
assertEqual(direct.output[0].text, `${m.root}|direct task`, 'the direct run returns the CLI text')
await run.dispose()

let failed
try {
  await provider.start({ prompt: [{ type: 'image', attachment: 'x' }], parent, signal: exec.signal })
} catch (error) {
  failed = error.message
}
assertMatch(failed, /text tasks only/, 'non-text tasks are rejected before a CLI starts')

const aborted = new AbortController()
aborted.abort(new Error('stop'))
let abortedMessage
try {
  await provider.start({ prompt: [{ type: 'text', text: 'nope' }], parent, signal: aborted.signal })
} catch (error) {
  abortedMessage = error.message
}
assertMatch(abortedMessage, /aborted before it started/, 'a pre-start cancellation rejects without launching')

let unknown
try {
  await tool.execute({ provider: 'missing', task: 'x' }, exec)
} catch (error) {
  unknown = error.message
}
assertMatch(unknown, /no CLI subagent provider "missing"/, 'unknown providers fail loudly')

let emptyTask
try {
  await tool.execute({ provider: 'opencode', task: '   ' }, exec)
} catch (error) {
  emptyTask = error.message
}
assertMatch(emptyTask, /task is required/, 'an empty task is refused')

const hostRegistry = subagentRegistry()
const hostCodex = {
  name: 'codex',
  capabilities: {},
  inheritsParentContext: false,
  async start() {
    return {
      id: 'host-codex-run',
      localAgent: undefined,
      result: Promise.resolve({ output: [{ type: 'text', text: 'HOST_CODEX' }], stopReason: 'completed' }),
      async dispose() {},
    }
  },
}
hostRegistry.registerProvider(hostCodex)
const collision = mount(
  { providers: { opencode: false, grok: false, codex: { bin: process.execPath } } },
  { subagents: hostRegistry },
)
assertEqual(collision.subagents.getProvider('codex'), hostCodex, 'a host provider keeps its name')
const collisionTool = collision.tools.find((entry) => entry.name === 'cli_subagent')
assertEqual(
  await collisionTool.execute({ provider: 'codex', task: 'x' }, exec),
  'HOST_CODEX',
  'the delegation tool uses the host provider when one already exists',
)

const codexOnly = mount({ providers: { opencode: false, grok: false, codex: { bin: process.execPath } } })
assertEqual(codexOnly.subagents.list(), [], 'the plugin leaves the codex provider name to the host bundle')

const disabled = mount({ subagents: false, providers: { opencode: { bin: process.execPath }, grok: false, codex: false } })
assert(!disabled.tools.some((entry) => entry.name === 'cli_subagent'), 'subagents:false registers no delegation tool')
assertEqual(disabled.subagents.list(), [], 'subagents:false registers no provider')

const large = mount({ providers: { grok: false, codex: false, opencode: { bin: process.execPath, buildArgs: (_model, _prompt, file) => [cli(large.root, `console.log(JSON.stringify({type:'text',part:{text:process.argv[2]}}))`), file] } } })
const largeTool = large.tools.find((entry) => entry.name === 'cli_subagent')
const largeAnswer = await largeTool.execute({ provider: 'opencode', task: 'x'.repeat(25000) }, exec)
assert(largeAnswer.includes('prompt.txt'), 'a task past the argument limit reaches the CLI through a file')

console.log('ok  subagent.test')
