/**
 * Codex thread model pinning across X3 and X3b.
 *
 * A Codex thread pins its model at `thread/start`; X3b's `plan()` starts a new
 * thread when a selected model differs from the ref (including a legacy ref
 * with no model). X3 creates the thread for a pre-turn command, so it must:
 *
 * - pass the selected model into `ensureThread`;
 * - merge the seam's write (model, watermark) instead of replacing it;
 * - leave an existing legacy ref without a model alone so the turn path resets
 *   it deliberately.
 *
 * The test imports a byte-identical snapshot of X3b's codex-session module from
 * `codex-session` commit `560a706`, so `plan()` is the real turn decision.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createCodexSessions } from './support/x3b/providers/codex-session.js'
import {
  CODEX_PROVIDER,
  DEFAULT_FIXTURE_PATH,
  createCodexBridge,
  createCodexCatalogState,
} from '../src/command-bridge/providers/codex.js'

const CWD = 'C:\\work\\codex'
const MODEL = 'gpt-6.1-sol'

function catalogState() {
  return createCodexCatalogState(JSON.parse(readFileSync(DEFAULT_FIXTURE_PATH, 'utf8')))
}

function agentFor(id, extra = {}) {
  return { session: { id, header: { cwd: CWD } }, ...extra }
}

function fakePty() {
  const calls = []
  return {
    tui: true,
    calls,
    async run(agent, spec) {
      calls.push({ agent, spec })
      return { text: 'Session: command-thread', needsInput: false, status: 'completed' }
    },
  }
}

function withTempSessions(fn) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-x3-model-'))
  try {
    return fn(join(directory, 'sessions.json'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

async function testCommandThreadIsReusedByTheNextTurn() {
  await withTempSessions(async (file) => {
    const starts = []
    const x3b = createCodexSessions({
      file,
      now: () => 100,
      startThread: async ({ model, cwd }) => {
        starts.push({ model, cwd })
        return { threadId: 'thread-command', cwd, model }
      },
    })
    const pty = fakePty()
    const bridge = createCodexBridge({
      catalog: catalogState(),
      sessions: x3b.map,
      ensureThread: x3b.ensureThread,
      pty,
      terminalType: 'xterm-256color',
      bin: 'codex',
      model: MODEL,
    })

    const result = await bridge.runCommand({
      provider: CODEX_PROVIDER,
      command: { name: 'status' },
      rawInput: '',
      agent: agentFor('dsh-model-command'),
    })
    assertMatch(result.text, /command-thread/, 'the command ran on the new thread')

    assertEqual(starts.length, 1, 'the command created one thread')
    assertEqual(starts[0].model, MODEL, 'the selected model is passed into ensureThread')
    assertEqual(starts[0].cwd, CWD, 'the native cwd is passed into ensureThread')

    const ref = x3b.map.get('dsh-model-command', CODEX_PROVIDER)
    assert(ref, 'the command persisted the mapping')
    assertEqual(ref.cliSessionId, 'thread-command', 'the command thread id is persisted')
    assertEqual(ref.model, MODEL, 'the seam model is preserved in the mapping')
    assertEqual(ref.replayThroughSeq, 0, 'a command-created thread is resumable, not a reset')

    const plan = x3b.plan(
      'dsh-model-command',
      [{ role: 'user', content: 'hello' }],
      CWD,
      MODEL,
    )
    assertEqual(plan.newThread, false, 'the next model-bearing turn reuses the command thread')
    assertEqual(plan.reset, undefined, 'the next turn is not treated as a reset')
    assertEqual(plan.resumeId, 'thread-command', 'the turn resumes the command thread')
    assertEqual(plan.replayThroughSeq, 0, 'the turn keeps the command thread watermark')
    assertEqual(plan.messages.length, 1, 'the first turn replays the full transcript')
  })
}

async function testAgentSelectionPinsTheCommandThread() {
  await withTempSessions(async (file) => {
    const starts = []
    const x3b = createCodexSessions({
      file,
      now: () => 100,
      startThread: async ({ model, cwd }) => {
        starts.push({ model, cwd })
        return { threadId: 'thread-agent-model', cwd, model }
      },
    })
    const bridge = createCodexBridge({
      catalog: catalogState(),
      sessions: x3b.map,
      ensureThread: x3b.ensureThread,
      pty: fakePty(),
      terminalType: 'xterm-256color',
      bin: 'codex',
    })
    const agent = agentFor('dsh-agent-model', {
      model: { current: () => ({ model: MODEL }) },
    })

    await bridge.runCommand({
      provider: CODEX_PROVIDER,
      command: { name: 'status' },
      rawInput: '',
      agent,
    })

    assertEqual(starts[0].model, MODEL, 'the agent session selection pins the thread')
    const ref = x3b.map.get('dsh-agent-model', CODEX_PROVIDER)
    assertEqual(ref.model, MODEL, 'the selected model is persisted')
  })
}

async function testLegacyRefWithoutModelResetsOnTheTurnPath() {
  await withTempSessions(async (file) => {
    const x3b = createCodexSessions({
      file,
      now: () => 100,
      startThread: async () => ({ threadId: 'unused' }),
    })
    x3b.map.set({
      dshSessionId: 'dsh-legacy',
      provider: CODEX_PROVIDER,
      cliSessionId: 'thread-legacy',
      cwd: CWD,
      replayThroughSeq: 2,
      updatedAt: 1,
    })
    const bridge = createCodexBridge({
      catalog: catalogState(),
      sessions: x3b.map,
      ensureThread: x3b.ensureThread,
      pty: fakePty(),
      terminalType: 'xterm-256color',
      bin: 'codex',
      model: MODEL,
    })

    const ref = await bridge.ensureSession({
      provider: CODEX_PROVIDER,
      agent: agentFor('dsh-legacy'),
      create: true,
    })
    assertEqual(ref.cliSessionId, 'thread-legacy', 'the legacy thread is reused by a command')
    assertEqual(ref.model, undefined, 'X3 does not backfill a model onto a legacy ref')
    assertEqual(
      x3b.map.get('dsh-legacy', CODEX_PROVIDER).model,
      undefined,
      'the legacy mapping stays unpinned',
    )

    const messages = [
      { role: 'user', content: 'one' },
      { role: 'user', content: 'two' },
    ]
    const plan = x3b.plan('dsh-legacy', messages, CWD, MODEL)
    assertEqual(plan.newThread, true, 'a legacy unpinned ref deliberately resets')
    assertEqual(plan.reset, true, 'the reset is explicit')
    assertEqual(plan.modelChanged, true, 'the reset is attributed to the missing model')
    assertEqual(plan.resumeId, undefined, 'the legacy thread is not resumed under a new model')
  })
}

async function testSeamModelWinsOverTheRequestedModel() {
  await withTempSessions(async (file) => {
    const sessions = (() => {
      const entries = new Map()
      const keyOf = (id, provider) => JSON.stringify([id, provider])
      return {
        get(id, provider) {
          const ref = entries.get(keyOf(id, provider))
          return ref ? { ...ref } : undefined
        },
        set(ref) {
          entries.set(keyOf(ref.dshSessionId, ref.provider), { ...ref })
        },
      }
    })()
    const bridge = createCodexBridge({
      catalog: catalogState(),
      sessions,
      ensureThread: async ({ cwd }) => ({
        threadId: 'thread-seam-model',
        cwd,
        model: 'gpt-6.1-pinned',
      }),
      pty: fakePty(),
      terminalType: 'xterm-256color',
      bin: 'codex',
      model: MODEL,
    })

    await bridge.runCommand({
      provider: CODEX_PROVIDER,
      command: { name: 'status' },
      rawInput: '',
      agent: agentFor('dsh-seam-model'),
    })

    const ref = sessions.get('dsh-seam-model', CODEX_PROVIDER)
    assertEqual(ref.model, 'gpt-6.1-pinned', 'the model returned by the seam wins')
    assertEqual(ref.replayThroughSeq, 0, 'the command thread is resumable')
  })
}

const tests = [
  ['a command thread is reused by the next model-bearing turn', testCommandThreadIsReusedByTheNextTurn],
  ['the agent selection pins a command thread', testAgentSelectionPinsTheCommandThread],
  ['a legacy ref without model resets on the turn path', testLegacyRefWithoutModelResetsOnTheTurnPath],
  ['the seam model wins over the requested model', testSeamModelWinsOverTheRequestedModel],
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
  console.error(`\n${failed}/${tests.length} Codex model-pinning tests failed`)
  process.exit(1)
}
console.log('\ncommand-bridge codex model PASS')
