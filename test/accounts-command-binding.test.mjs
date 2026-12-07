/**
 * Host resolver + provider persistence for a command-first session.
 *
 * The adapter's per-command account resolver and the provider bridge must agree
 * on the durable four-field identity: the first command persists it, the second
 * command resumes it, and a later registry selection never retargets the bound
 * session. A pre-accounts ref is refused instead of consuming another store.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mount } from './_harness.mjs'
import { createAccountRegistry } from '../src/accounts/registry.js'
import { createHermesBridge, HERMES_PROVIDER } from '../src/command-bridge/providers/hermes.js'

const ROOT = mkdtempSync(join(tmpdir(), 'dsh-command-binding-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

function jsonl(frames) {
  return `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
}

function resultFrame(sessionId = 'local-team', text = 'Hermes Agent test') {
  return {
    type: 'result',
    session_id: sessionId,
    exit_code: 0,
    text,
    tokens: { input: 0, output: 0, total: 0 },
  }
}

function fakeHeadless() {
  const calls = []
  return {
    calls,
    async run(spec) {
      calls.push(spec)
      return {
        code: 0,
        stdout: jsonl([
          { type: 'system', subtype: 'init', model: '', session_id: '' },
          resultFrame(),
        ]),
        stderr: '',
      }
    },
  }
}

function agentFor(dshSessionId) {
  return { id: `agent-${dshSessionId}`, session: { id: dshSessionId, header: { cwd: ROOT } } }
}

function countArg(args, flag) {
  return args.filter((arg) => arg === flag).length
}

async function setup() {
  const hostRoot = mkdtempSync(join(ROOT, 'host-'))
  const accountsFile = join(hostRoot, 'accounts.json')
  mkdirSync(join(hostRoot, 'profiles'), { recursive: true })
  const registry = createAccountRegistry({
    file: accountsFile,
    profileRoot: hostRoot,
    accountsRoots: [hostRoot],
  })
  await registry.upsert({
    id: 'hermes:team',
    provider: 'hermes',
    label: 'Team',
    authType: 'oauth',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'abcdef', profile: 'team' },
  })
  await registry.upsert({
    id: 'hermes:personal',
    provider: 'hermes',
    label: 'Personal',
    authType: 'oauth',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '123456', profile: 'personal' },
  })
  await registry.select('hermes', 'hermes:team')
  const mounted = mount({
    accountsFile,
    accountsRoots: [hostRoot],
    sessionMapFile: join(hostRoot, 'sessions.json'),
    providers: {
      hermes: { bin: 'hermes', profile: 'default' },
    },
  }, {})
  return { registry, mounted, hostRoot }
}

test('the host resolver and Hermes persist one identity across commands', async () => {
  const { registry, mounted } = await setup()
  try {
    const route = mounted.adapter.config.providers.hermes
    const headless = fakeHeadless()
    const bridge = createHermesBridge({
      sessions: mounted.adapter.cliSessions,
      headless,
      env: {},
      resolveLaunch: (request) => mounted.adapter.resolveCommandLaunch(HERMES_PROVIDER, route, request),
    })
    const agent = agentFor('dsh-command-first')

    await bridge.runCommand({
      provider: HERMES_PROVIDER,
      command: { name: 'version' },
      rawInput: '',
      agent,
    })
    const first = mounted.adapter.cliSessions.get('dsh-command-first', HERMES_PROVIDER)
    assert.equal(first.accountBinding?.accountId, 'hermes:team',
      'the first command persists the selected account')
    assert.equal(first.accountBinding?.proof, 'profile', 'the proof comes from the trusted row')

    await bridge.runCommand({
      provider: HERMES_PROVIDER,
      command: { name: 'version' },
      rawInput: '',
      agent,
    })
    const second = mounted.adapter.cliSessions.get('dsh-command-first', HERMES_PROVIDER)
    assert.deepEqual(second.accountBinding, first.accountBinding,
      'the second command keeps the same identity')
    assert.equal(second.cliSessionId, first.cliSessionId,
      'the second command resumes the same CLI session')

    // The turn path and the command path now agree on the sticky binding.
    const turn = await mounted.adapter.prepareAccountTurn(HERMES_PROVIDER, route, {
      sessionId: 'dsh-command-first',
    })
    assert.equal(turn.binding.accountId, 'hermes:team', 'turns resolve the command-created binding')
    await turn.release()

    // Selection change must not retarget the bound session.
    await registry.select('hermes', 'hermes:personal')
    await bridge.runCommand({
      provider: HERMES_PROVIDER,
      command: { name: 'version' },
      rawInput: '',
      agent,
    })
    const third = mounted.adapter.cliSessions.get('dsh-command-first', HERMES_PROVIDER)
    assert.equal(third.accountBinding.accountId, 'hermes:team',
      'a registry selection change never retargets the bound command session')
    const last = headless.calls.at(-1)
    assert.equal(countArg(last.args, '-p'), 1, 'exactly one profile flag is emitted')
    assert.equal(last.args[1], 'team', 'the bound profile still wins over the new selection')
  } finally {
    await mounted.adapter.accounts?.dispose?.()
  }
})

test('a pre-accounts ref is refused instead of being consumed by a managed command', async () => {
  const { mounted } = await setup()
  try {
    const route = mounted.adapter.config.providers.hermes
    const headless = fakeHeadless()
    const bridge = createHermesBridge({
      sessions: mounted.adapter.cliSessions,
      headless,
      env: {},
      resolveLaunch: (request) => mounted.adapter.resolveCommandLaunch(HERMES_PROVIDER, route, request),
    })
    // A pre-accounts ref: a usable CLI id and no durable identity.
    await mounted.adapter.cliSessions.set({
      dshSessionId: 'dsh-legacy-ref',
      provider: HERMES_PROVIDER,
      cliSessionId: 'local-old',
      profile: 'default',
      cwd: ROOT,
      replayThroughSeq: -1,
      updatedAt: 1,
    })

    await assert.rejects(
      () => bridge.runCommand({
        provider: HERMES_PROVIDER,
        command: { name: 'version' },
        rawInput: '',
        agent: agentFor('dsh-legacy-ref'),
      }),
      /start a new conversation/i,
    )
    assert.equal(headless.calls.length, 0, 'no process resumes the pre-accounts ref')
    const kept = mounted.adapter.cliSessions.get('dsh-legacy-ref', HERMES_PROVIDER)
    assert.equal(kept.cliSessionId, 'local-old', 'the old conversation id is preserved')
    assert.equal(kept.accountBinding, undefined, 'the old ref is never rebound')
  } finally {
    await mounted.adapter.accounts?.dispose?.()
  }
})
