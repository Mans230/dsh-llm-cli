/**
 * Hermes provider through C7's real command handler.
 *
 * The handler owns `withSessionLock` around ensureSession + runCommand. H3 must
 * not acquire that same lock or the non-reentrant promise chain deadlocks. It
 * also must not let a model-turn result disappear: C7 maps the provider's
 * `modelTurn` / `spendsTokens` flags to a bounded text notice because DSH's
 * CommandResult has only `text`.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createCommandHandler } from '../src/command-bridge/handler.js'
import { classifyCommand, needsConfirmation } from '../src/command-bridge/safety.js'
import {
  HERMES_PROVIDER,
  createHermesBridge,
} from '../src/command-bridge/providers/hermes.js'

const AGENT = {
  session: {
    id: 'dsh-handler-1',
    header: { cwd: 'C:\\work\\project' },
  },
}

function memorySessions() {
  const entries = new Map()
  return {
    get(dshSessionId, provider) {
      const ref = entries.get(JSON.stringify([dshSessionId, provider]))
      return ref ? { ...ref } : undefined
    },
    set(ref) {
      entries.set(JSON.stringify([ref.dshSessionId, ref.provider]), { ...ref })
    },
  }
}

function jsonl(frames) {
  return `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
}

function fakeHeadless(frames) {
  const calls = []
  return {
    calls,
    async run(spec) {
      calls.push(spec)
      return { code: 0, stdout: jsonl(frames), stderr: '' }
    },
  }
}

function handlerFor(bridge) {
  return createCommandHandler({ providers: { [HERMES_PROVIDER]: bridge } })
}

/** A deadlock would never settle; fail the test instead of hanging the suite. */
function withDeadline(promise, label, ms = 4_000) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle (deadlock?)`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function testHandlerDoesNotDeadlockOnTheSessionLock() {
  const headless = fakeHeadless([
    { type: 'system', subtype: 'init', model: '', session_id: '' },
    { type: 'result', session_id: 'local-handler', exit_code: 0, text: 'Hermes Agent v0.23.6' },
  ])
  const bridge = createHermesBridge({ sessions: memorySessions(), headless })
  const handler = handlerFor(bridge)

  const result = await withDeadline(handler.run({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  }), 'C7 handler + Hermes bridge')

  assertEqual(result.kind, 'success', 'the command succeeds through C7')
  assertEqual(result.text, 'Hermes Agent v0.23.6', 'the command output crosses C7 unchanged')
  assertEqual(headless.calls.length, 1, 'ensureSession is lazy: one process for the first command')
}

async function testHandlerSurfacesTheModelTurnSignal() {
  const headless = fakeHeadless([
    { type: 'system', subtype: 'init', model: 'loopback', session_id: '' },
    { type: 'text', text: 'Plan: ' },
    { type: 'text', text: 'make it so' },
    {
      type: 'result',
      session_id: 'local-plan',
      exit_code: 0,
      text: 'Plan: make it so',
      tokens: { input: 10, output: 20, total: 30 },
    },
  ])
  const bridge = createHermesBridge({ sessions: memorySessions(), headless })
  const handler = handlerFor(bridge)

  const result = await withDeadline(handler.run({
    provider: HERMES_PROVIDER,
    command: { name: 'plan' },
    rawInput: 'make it so',
    agent: AGENT,
  }), 'C7 handler model turn')

  assertEqual(result.kind, 'success', 'a model turn is a successful command')
  assertMatch(result.text, /Plan: make it so/, 'the model reply is returned')
  assertMatch(result.text, /model turn \(30 tokens\)/, 'the model-call signal is surfaced')
  assertMatch(result.text, /not CLI command output/, 'the reply is not labelled as host command output')
}

async function testHandlerSurfacesSummarizationCost() {
  const headless = fakeHeadless([
    {
      type: 'result',
      session_id: 'local-compress',
      exit_code: 0,
      text: 'Compressed summary',
      tokens: { input: 5, output: 7, total: 12 },
    },
  ])
  const bridge = createHermesBridge({ sessions: memorySessions(), headless })
  const handler = handlerFor(bridge)

  const result = await withDeadline(handler.run({
    provider: HERMES_PROVIDER,
    command: { name: 'compress' },
    rawInput: '',
    agent: AGENT,
  }), 'C7 handler summarization')

  assertEqual(result.kind, 'success', 'compress succeeds')
  assertMatch(result.text, /Compressed summary/, 'the summary is returned')
  assertMatch(result.text, /summarization call \(12 tokens\)/, 'the paid summarization call is surfaced')
  assert(!/model turn/.test(result.text), 'compress is not misreported as a conversation turn')
}

async function testCompressRequiresConsent() {
  assertEqual(classifyCommand('compress'), 'destructive', 'compress rewrites context and is destructive')
  assertEqual(classifyCommand('/compact'), 'destructive', 'the compact alias is destructive too')
  assertEqual(needsConfirmation('compress'), true, 'compress needs confirmation')
  assertEqual(needsConfirmation('compact'), true, 'compact needs confirmation')

  const headless = fakeHeadless([
    {
      type: 'result',
      session_id: 'local-compress',
      exit_code: 0,
      text: 'Compressed summary',
      tokens: { input: 5, output: 7, total: 12 },
    },
  ])
  const bridge = createHermesBridge({ sessions: memorySessions(), headless })
  const prompts = []
  const handler = createCommandHandler({
    providers: { [HERMES_PROVIDER]: bridge },
    confirm: async (message) => {
      prompts.push(message)
      return false
    },
  })

  const result = await withDeadline(handler.run({
    provider: HERMES_PROVIDER,
    command: { name: 'compress' },
    rawInput: '',
    agent: AGENT,
  }), 'C7 compress consent')

  assertEqual(result, { kind: 'error', text: 'Command cancelled.' }, 'a refused rewrite is cancelled')
  assertEqual(prompts.length, 1, 'the rewrite asked for confirmation')
  assertMatch(prompts[0], /compress/, 'the prompt names the rewrite')
  assertEqual(headless.calls.length, 0, 'a refused rewrite never reaches Hermes')
}

const tests = [
  ['C7 handler does not deadlock on the Hermes session', testHandlerDoesNotDeadlockOnTheSessionLock],
  ['C7 handler surfaces a model-turn result', testHandlerSurfacesTheModelTurnSignal],
  ['C7 handler surfaces a summarization cost', testHandlerSurfacesSummarizationCost],
  ['compress requires consent before a context rewrite', testCompressRequiresConsent],
]

let failed = 0
for (const [name, run] of tests) {
  try {
    await run()
    console.log(`ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok  ${name}`)
    console.error(`  ${error?.stack || error}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${tests.length} Hermes handler tests failed`)
  process.exit(1)
}
console.log('\ncommand-bridge hermes handler PASS')
