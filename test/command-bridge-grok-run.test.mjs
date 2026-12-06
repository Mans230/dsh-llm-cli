/**
 * Grok command execution.
 *
 * A fake ACP transport and a fake PTY runner exercise the fail-closed allowlist
 * and the three execution paths. Nothing here launches the real `grok` CLI or a
 * real terminal; the committed fixture and a synthetic advertised set stand in
 * for a live session.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GROK_ACP_ARGS,
  GROK_PROMPT_CAPABILITIES,
  advertisedCommands,
  agentCwd,
  createGrokBridge,
  createGrokCatalogState,
  createGrokPtyRunner,
  docsOnlyCommand,
  dshSessionIdFromAgent,
  mergeDocsOnlyCatalog,
  parseCatalog,
} from '../src/command-bridge/providers/grok.js'
import { createCommandHandler } from '../src/command-bridge/handler.js'
import { createSessionMap } from '../src/command-bridge/session-map.js'

const fixture = JSON.parse(
  readFileSync(new URL('./probes/fixtures/grok-commands.json', import.meta.url), 'utf8'),
)

const SESSION_INFO = {
  name: 'session-info',
  description: 'Show session details',
  aliases: ['status', 'info'],
}

const SESSION_INFO_NO_ALIASES = {
  name: 'session-info',
  description: 'Show session details (live ACP shape)',
}

const CONTEXT = { name: 'context', description: 'Show context usage' }

function tempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'grok-run-'))
}

function agentFor(cwd, sessionId = 'dsh-1') {
  return { id: 'agent-1', sessionId, session: { header: { cwd } } }
}

function sessionMapFor(cwd) {
  const dir = tempWorkspace()
  const file = join(dir, 'sessions.json')
  let clock = 100
  const sessions = createSessionMap({ file, now: () => clock })
  sessions.set({
    dshSessionId: 'dsh-1',
    provider: 'grok',
    cliSessionId: 'cli-9',
    cwd,
    replayThroughSeq: -1,
    updatedAt: 1,
  })
  return {
    sessions,
    file,
    setNow(value) {
      clock = value
    },
  }
}

function readRefs(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).sessions
  } catch {
    return []
  }
}

/**
 * A scripted ACP peer. It answers initialize and session/new|load, advertises a
 * command set, and answers session/prompt with one user echo, one agent chunk
 * and the terminal result. `promptGate` holds the prompt response open.
 */
function fakeAcp(options = {}) {
  const {
    sessionId = 'cli-session-1',
    commands = [SESSION_INFO, CONTEXT],
    loadError,
    silentPrompt = false,
    promptGate,
    promptChunks,
    totalTokens = 0,
    hostTurn = true,
    stopReason = 'end_turn',
    permissionRequest = false,
  } = options

  const children = []
  const spawnCalls = []
  const killed = []
  let permissionSent = false

  function emit(child, message) {
    child.stdout.emit('data', `${JSON.stringify(message)}\n`)
  }

  function advertise(child) {
    emit(child, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: commands,
        },
      },
    })
  }

  async function handle(child, message) {
    if (message.method === 'initialize') {
      emit(child, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })
      if (permissionRequest && !permissionSent) {
        permissionSent = true
        emit(child, {
          jsonrpc: '2.0',
          id: 99,
          method: 'session/request_permission',
          params: { sessionId, toolCall: {} },
        })
      }
      return
    }
    if (message.method === 'session/new') {
      emit(child, { jsonrpc: '2.0', id: message.id, result: { sessionId } })
      advertise(child)
      return
    }
    if (message.method === 'session/load') {
      if (loadError !== undefined) {
        emit(child, { jsonrpc: '2.0', id: message.id, error: loadError })
        return
      }
      emit(child, {
        jsonrpc: '2.0',
        id: message.id,
        result: { sessionId: message.params.sessionId ?? sessionId },
      })
      advertise(child)
      return
    }
    if (message.method === 'session/prompt') {
      if (silentPrompt) return
      if (promptGate !== undefined) await promptGate
      const chunks = promptChunks ?? [
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: message.params.prompt[0].text },
          _meta: { hostTurn: true },
        },
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Session ID: cli-session-1' },
          _meta: { hostTurn },
        },
      ]
      for (const update of chunks) {
        emit(child, {
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId, update },
        })
      }
      emit(child, {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          stopReason,
          _meta: { sessionId, totalTokens, modelId: 'grok-4.7' },
        },
      })
    }
  }

  function spawn(bin, args, spawnOptions) {
    const child = new EventEmitter()
    const written = []
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdout.setEncoding = () => {}
    child.stderr.setEncoding = () => {}
    child.stdin = {
      write(line) {
        const message = JSON.parse(line)
        written.push(message)
        Promise.resolve().then(() => handle(child, message))
        return true
      },
      end() {},
      destroy() {},
    }
    child.pid = 5000 + children.length
    child.exitCode = null
    child.kill = () => {}
    children.push({ child, written })
    spawnCalls.push({ bin, args, options: spawnOptions })
    return child
  }

  return {
    spawn,
    killTree: (child) => killed.push(child),
    children,
    spawnCalls,
    killed,
    written(index = -1) {
      const target = index < 0 ? children.at(index) : children[index]
      return target?.written ?? []
    },
    allWritten() {
      return children.flatMap((entry) => entry.written)
    },
  }
}

function fakePty(result = {}) {
  const calls = []
  return {
    calls,
    async run(agent, spec) {
      calls.push({ agent, spec })
      return { text: 'exported to clipboard', needsInput: false, status: 'completed', ...result }
    },
  }
}

const READY_FOOTER = 'ctrl+o transcript'

function fakeTerminals(options = {}) {
  const {
    launchWait = 'stdin_read',
    commandWait = 'session_exit',
    launchViewport = READY_FOOTER,
    commandViewport = 'export done',
    launchNever = false,
    readViewports = undefined,
    enforceSingleSend = false,
  } = options
  const calls = []
  let sends = 0
  let reads = 0
  let active = false
  let footerSeen = /ctrl\+o transcript|\bminimal\b/i.test(launchViewport)
  let earlyCommand = false

  const terminals = {
    async spawn(agent, request, signal) {
      calls.push({ op: 'spawn', agent, request, signal })
      return { sessionId: 'pty-1', motd: '' }
    },
    startSend(agent, sessionId, request) {
      if (enforceSingleSend && active) {
        calls.push({ op: 'send-rejected', agent, sessionId, request })
        throw new Error('PTY session already has an active send (SEND_ACTIVE)')
      }
      active = true
      calls.push({ op: 'send', agent, sessionId, request })
      sends += 1
      const launch = sends === 1
      if (!launch && !footerSeen) earlyCommand = true

      const result = {
        viewport: launch ? launchViewport : commandViewport,
        waitReason: launch ? launchWait : commandWait,
        sessionStatus: { kind: 'exited', exitCode: 0, signal: null },
        truncated: false,
      }
      const done = launch && launchNever
        ? new Promise(() => {})
        : new Promise((resolve) => {
            queueMicrotask(() => {
              active = false
              resolve(result)
            })
          })

      return {
        done,
        readOutput: () => ({ delta: '', truncated: false }),
        cancel: () => {
          active = false
          return true
        },
      }
    },
    read(agent, sessionId, request) {
      calls.push({ op: 'read', agent, sessionId, request })
      const text = Array.isArray(readViewports)
        ? readViewports[Math.min(reads, readViewports.length - 1)]
        : (sends <= 1 ? launchViewport : commandViewport)
      reads += 1
      if (typeof text === 'string' && /ctrl\+o transcript|\bminimal\b/i.test(text)) {
        footerSeen = true
      }
      return { text, totalLines: 10, lineBegin: 0, lineEnd: 10, truncated: false }
    },
    async kill(agent, sessionId, reason) {
      calls.push({ op: 'kill', agent, sessionId, reason })
      active = false
      return true
    },
  }

  return {
    terminals,
    calls,
    get earlyCommand() {
      return earlyCommand
    },
    get footerSeen() {
      return footerSeen
    },
  }
}

function bridgeFor(acp, extras = {}) {
  return createGrokBridge({
    spawn: acp.spawn,
    killTree: acp.killTree,
    bin: 'fake-grok',
    handshakeTimeoutMs: 500,
    commandTimeoutMs: 500,
    env: {},
    ...extras,
  })
}

test('exposes the Grok ACP entry point and no image capability', () => {
  assert.deepEqual(GROK_ACP_ARGS, ['agent', '--no-leader', 'stdio'])
  assert.equal(GROK_PROMPT_CAPABILITIES.image, false)
  assert.equal(GROK_PROMPT_CAPABILITIES.audio, false)
})

test('the docs-only allowlist matches all 52 authoritative entries', () => {
  const docsOnly = fixture.commands.filter((command) => command.availability === 'docs-only')
  assert.equal(docsOnly.length, 52)
  assert.equal(
    docsOnly.filter((command) => command.execution === 'pty').length,
    21,
    '21 pager-only commands',
  )
  assert.equal(
    docsOnly.filter((command) => command.execution === 'interactive').length,
    31,
    '31 pickers, editors and browsers',
  )

  for (const command of docsOnly) {
    const entry = docsOnlyCommand(command.name)
    assert.ok(entry, `${command.name} is on the docs-only allowlist`)
    assert.equal(entry.execution, command.execution, `${command.name} execution`)
    assert.equal(entry.classification, command.classification, `${command.name} classification`)
    for (const alias of command.aliases ?? []) {
      assert.equal(docsOnlyCommand(alias)?.name, command.name, `${alias} resolves to ${command.name}`)
    }
  }

  for (const name of ['help', 'voice', 'find', 'jump', 'timeline', 'expand']) {
    assert.equal(docsOnlyCommand(name), undefined, `${name} stays fail-closed`)
  }
})

test('reads the DSH session id and native cwd from the agent', () => {
  const cwd = tempWorkspace()
  const agent = agentFor(cwd)
  assert.equal(dshSessionIdFromAgent(agent), 'dsh-1')
  assert.equal(agentCwd(agent), cwd)
  assert.equal(dshSessionIdFromAgent({ session: { header: { id: 'dsh-2' } } }), 'dsh-2')
  assert.equal(dshSessionIdFromAgent({ id: 'agent-only' }), 'agent-only')
})

test('ensureSession creates and persists the Grok session mapping', async () => {
  const cwd = tempWorkspace()
  const dir = tempWorkspace()
  const file = join(dir, 'sessions.json')
  const sessions = createSessionMap({ file, now: () => 777 })
  const acp = fakeAcp({ sessionId: 'cli-new' })
  const bridge = bridgeFor(acp, { sessions })

  const ref = await bridge.ensureSession({
    provider: 'grok',
    agent: agentFor(cwd),
    signal: undefined,
  })

  assert.equal(ref.dshSessionId, 'dsh-1')
  assert.equal(ref.provider, 'grok')
  assert.equal(ref.cliSessionId, 'cli-new')
  assert.equal(ref.cwd, cwd)
  assert.equal(acp.spawnCalls.length, 1)
  assert.equal(acp.spawnCalls[0].bin, 'fake-grok')
  assert.deepEqual(acp.spawnCalls[0].args, [...GROK_ACP_ARGS])
  assert.equal(acp.written(0)[1].method, 'session/new')
  assert.equal(acp.written(0)[1].params.cwd, cwd)
  assert.equal(acp.allWritten().some((message) => message.method === 'session/prompt'), false)

  const [stored] = readRefs(file)
  assert.equal(stored.cliSessionId, 'cli-new')
  assert.equal(stored.cwd, cwd)
  assert.equal(stored.provider, 'grok')
  assert.equal(acp.killed.length, 1)
})

test('an advertised command sends the canonical prompt and captures a host turn', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
    signal: undefined,
  })

  const messages = acp.allWritten()
  const load = messages.find((message) => message.method === 'session/load')
  const prompt = messages.find((message) => message.method === 'session/prompt')

  assert.equal(load.params.sessionId, 'cli-9')
  assert.equal(load.params.cwd, cwd, 'the native cwd is used for session/load')
  assert.equal(prompt.params.sessionId, 'cli-9')
  assert.deepEqual(prompt.params.prompt, [{ type: 'text', text: '/session-info' }])
  assert.equal(result.text, 'Session ID: cli-session-1', 'only the agent chunk is returned')
  assert.equal(result.status, 'completed')
  assert.equal(result.needsInput, false)
  assert.equal(result.modelTurn, false)
  assert.equal(acp.killed.length, 1)
})

test('an alias resolves to the canonical advertised name', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions })

  await bridge.runCommand({
    provider: 'grok',
    command: { ...SESSION_INFO, name: 'status' },
    rawInput: '',
    agent: agentFor(cwd),
  })

  const prompt = acp.allWritten().find((message) => message.method === 'session/prompt')
  assert.equal(prompt.params.prompt[0].text, '/session-info', 'the alias never reaches ACP')
})

test('case-sensitive names are rejected before any prompt', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'grok',
      command: { ...SESSION_INFO, name: 'Session-Info' },
      rawInput: '',
      agent: agentFor(cwd),
    }),
    /not advertised|refusing/i,
  )
  assert.equal(acp.allWritten().some((message) => message.method === 'session/prompt'), false)
  assert.equal(acp.killed.length, 1)
})

test('an unadvertised name is rejected with no prompt', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp({ commands: [SESSION_INFO] })
  const bridge = bridgeFor(acp, { sessions })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'grok',
      command: { name: 'help', description: 'Paged help' },
      rawInput: '',
      agent: agentFor(cwd),
    }),
    /not advertised|refusing/i,
  )

  assert.equal(acp.allWritten().some((message) => message.method === 'session/prompt'), false)
  assert.equal(acp.killed.length, 1)
})

test('command arguments are reduced to one sanitized prompt line', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions })

  await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '--flag\n/help\r\n/model',
    agent: agentFor(cwd),
  })

  const prompt = acp.allWritten().find((message) => message.method === 'session/prompt')
  assert.equal(prompt.params.prompt.length, 1)
  assert.equal(prompt.params.prompt[0].type, 'text')
  assert.equal(prompt.params.prompt[0].text, '/session-info --flag /help /model')
  assert.equal(/[\r\n\u0000-\u001f\u007f-\u009f]/.test(prompt.params.prompt[0].text), false)
})

test('a docs-only command uses the PTY path, never ACP', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp()
  const pty = fakePty()
  const bridge = bridgeFor(acp, { sessions, pty })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: { name: 'export', description: 'Export the conversation' },
    rawInput: '',
    agent: agentFor(cwd),
  })

  assert.equal(acp.spawnCalls.length, 0, 'no ACP process for a pager-only command')
  assert.equal(acp.allWritten().length, 0)
  assert.equal(pty.calls.length, 1)
  assert.equal(pty.calls[0].spec.cwd, cwd)
  assert.match(pty.calls[0].spec.launch, /--resume cli-9 --no-alt-screen --minimal/)
  assert.equal(pty.calls[0].spec.text, '/export')
  assert.equal(result.text, 'exported to clipboard')
  assert.equal(result.status, 'completed')
})

test('always-approve and feedback return the interactive result, not a prompt', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)

  for (const [name, rawInput] of [['always-approve', 'off'], ['feedback', 'great session']]) {
    const acp = fakeAcp()
    const pty = fakePty()
    const bridge = bridgeFor(acp, { sessions, pty })

    const result = await bridge.runCommand({
      provider: 'grok',
      command: { name, description: name },
      rawInput,
      agent: agentFor(cwd),
    })

    assert.equal(result.needsInput, true, `${name} needs the user`)
    assert.match(result.text, /Open in CLI/i)
    assert.equal(acp.spawnCalls.length, 0, `${name} is not sent over ACP`)
    assert.equal(pty.calls.length, 0, `${name} is not driven blind through a PTY`)
  }
})

test('a docs-only picker returns the interactive result', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp()
  const pty = fakePty()
  const bridge = bridgeFor(acp, { sessions, pty })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: { name: 'settings', description: 'Settings modal' },
    rawInput: '',
    agent: agentFor(cwd),
  })

  assert.equal(result.needsInput, true)
  assert.match(result.text, /Open in CLI/i)
  assert.equal(acp.spawnCalls.length, 0)
  assert.equal(pty.calls.length, 0)
})

test('session/load uses the native cwd and persists the refreshed mapping', async () => {
  const cwd = tempWorkspace()
  const { sessions, file, setNow } = sessionMapFor(cwd)
  setNow(555)
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions, now: () => 555 })

  await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
  })

  const load = acp.allWritten().find((message) => message.method === 'session/load')
  assert.equal(load.params.cwd, cwd)
  assert.equal(load.params.sessionId, 'cli-9')
  assert.deepEqual(load.params.mcpServers, [])

  const [stored] = readRefs(file)
  assert.equal(stored.cliSessionId, 'cli-9')
  assert.equal(stored.cwd, cwd)
  assert.equal(stored.updatedAt, 555, 'a successful load refreshes the mapping')
})

test('a wrong cwd fails clearly and sends no prompt', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp({
    loadError: { code: -32603, message: 'Path not found / FS_NOT_FOUND' },
  })
  const bridge = bridgeFor(acp, { sessions })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'grok',
      command: SESSION_INFO,
      rawInput: '',
      agent: agentFor(cwd),
    }),
    /FS_NOT_FOUND|native cwd|Path not found/i,
  )

  assert.equal(acp.allWritten().some((message) => message.method === 'session/prompt'), false)
  assert.equal(acp.killed.length, 1)
})

test('a timeout closes the transport instead of hanging', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp({ silentPrompt: true })
  const bridge = bridgeFor(acp, { sessions, commandTimeoutMs: 30 })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
  })

  assert.equal(result.status, 'timeout')
  assert.equal(result.text, '')
  assert.equal(acp.killed.length, 1, 'the ACP process tree is killed in finally')
})

test('a model turn is bounded and reported rather than hanging', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp({
    hostTurn: false,
    totalTokens: 1234,
    promptChunks: [{
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'a model reply' },
    }],
  })
  const bridge = bridgeFor(acp, { sessions })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.modelTurn, true)
  assert.match(result.text, /model turn/i)
  assert.match(result.text, /a model reply/)
})

test('the default PTY runner launches the resumed TUI then types the command', async () => {
  const cwd = tempWorkspace()
  const { terminals, calls } = fakeTerminals()
  const runner = createGrokPtyRunner({ terminals, timeoutMs: 500 })
  const agent = agentFor(cwd)

  const result = await runner.run(agent, {
    type: 'bash',
    cwd,
    launch: 'grok --resume cli-9 --no-alt-screen --minimal',
    text: '/export',
  })

  assert.equal(calls[0].op, 'spawn')
  assert.deepEqual(calls[0].request, { type: 'bash', cwd })
  const sends = calls.filter((call) => call.op === 'send')
  assert.equal(sends.length, 2, 'launch and command are separate sends')
  assert.match(sends[0].request.text, /--resume cli-9 --no-alt-screen --minimal/)
  assert.equal(sends[1].request.text, '/export')
  assert.equal(result.text, 'export done')
  assert.equal(result.status, 'completed')
  assert.equal(result.needsInput, false)
  assert.equal(calls.at(-1).op, 'kill')
  assert.equal(calls.at(-1).reason, 'command done')
})

test('the PTY runner reports an input prompt and still closes the session', async () => {
  const cwd = tempWorkspace()
  const { terminals, calls } = fakeTerminals({ commandWait: 'stdin_read' })
  const runner = createGrokPtyRunner({ terminals, timeoutMs: 500 })

  const result = await runner.run(agentFor(cwd), {
    type: 'bash',
    cwd,
    launch: 'grok --resume cli-9 --no-alt-screen --minimal',
    text: '/export',
  })

  assert.equal(result.needsInput, true)
  assert.equal(calls.at(-1).op, 'kill')
})

test('the PTY runner times out and kills the session', async () => {
  const cwd = tempWorkspace()
  const { terminals, calls } = fakeTerminals({ launchNever: true })
  const runner = createGrokPtyRunner({ terminals, timeoutMs: 20 })

  const result = await runner.run(agentFor(cwd), {
    type: 'bash',
    cwd,
    launch: 'grok --resume cli-9 --no-alt-screen --minimal',
    text: '/export',
  })

  assert.equal(result.status, 'timeout')
  assert.equal(calls.at(-1).op, 'kill')
  assert.equal(calls.at(-1).reason, 'command timeout')
})

test('the bridge plugs into the C7 command handler', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions })
  const handler = createCommandHandler({ providers: { grok: bridge } })

  const result = await handler.run({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
    signal: undefined,
  })

  assert.deepEqual(result, { kind: 'success', text: 'Session ID: cli-session-1' })
  assert.equal(acp.spawnCalls.length, 1, 'the handler ensures the session, then runs one ACP load')
})

test('documented aliases resolve when the live advertisement has no alias arrays', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)

  const state = createGrokCatalogState([SESSION_INFO_NO_ALIASES])
  assert.equal(state.resolve('status')?.name, 'session-info')
  assert.equal(state.resolve('info')?.name, 'session-info')

  for (const alias of ['status', 'info']) {
    const acp = fakeAcp({ commands: [SESSION_INFO_NO_ALIASES] })
    const bridge = bridgeFor(acp, { sessions })

    await bridge.runCommand({
      provider: 'grok',
      command: { name: alias },
      rawInput: '',
      agent: agentFor(cwd),
    })

    const prompt = acp.allWritten().find((message) => message.method === 'session/prompt')
    assert.equal(prompt.params.prompt[0].text, '/session-info', `${alias} canonicalizes`)
  }
})

test('a documented alias is rejected when its canonical command is not advertised', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp({ commands: [CONTEXT] })
  const bridge = bridgeFor(acp, { sessions })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'grok',
      command: { name: 'status' },
      rawInput: '',
      agent: agentFor(cwd),
    }),
    /not advertised|refusing/i,
  )
  assert.equal(acp.allWritten().some((message) => message.method === 'session/prompt'), false)
})

test('gated docs-only commands report unavailable instead of falling through to PTY', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)

  for (const name of ['memory', 'flush', 'dream']) {
    const acp = fakeAcp({ commands: [SESSION_INFO] })
    const pty = fakePty()
    const bridge = bridgeFor(acp, { sessions, pty })

    await assert.rejects(
      () => bridge.runCommand({
        provider: 'grok',
        command: { name },
        rawInput: '',
        agent: agentFor(cwd),
      }),
      /not available in this session/i,
    )

    assert.equal(acp.allWritten().some((message) => message.method === 'session/prompt'), false)
    assert.equal(pty.calls.length, 0, `${name} is not typed into a PTY`)
    assert.equal(acp.killed.length, 1)
  }
})

test('the PTY runner waits for the minimal footer before typing', async () => {
  const cwd = tempWorkspace()
  const fake = fakeTerminals({
    launchViewport: 'Signing in... starting your session',
    readViewports: [
      'Signing in...',
      'Loading session...',
      'minimal . ctrl+o transcript',
    ],
    enforceSingleSend: true,
  })
  const runner = createGrokPtyRunner({
    terminals: fake.terminals,
    timeoutMs: 1_000,
    pollMs: 1,
    stableMs: 10_000,
  })

  const result = await runner.run(agentFor(cwd), {
    type: 'bash',
    cwd,
    launch: 'grok --resume cli-9 --no-alt-screen --minimal',
    text: '/export',
  })

  assert.equal(fake.earlyCommand, false, 'no command before the footer')
  assert.equal(fake.footerSeen, true)
  assert.equal(fake.calls.filter((call) => call.op === 'send').length, 2)
  assert.equal(result.text, 'export done')
})

test('sequential PTY sends are accepted after the launch send settles', async () => {
  const cwd = tempWorkspace()
  const fake = fakeTerminals({
    launchWait: 'stdin_read',
    launchViewport: READY_FOOTER,
    enforceSingleSend: true,
  })
  const runner = createGrokPtyRunner({ terminals: fake.terminals, timeoutMs: 1_000 })

  const result = await runner.run(agentFor(cwd), {
    type: 'bash',
    cwd,
    launch: 'grok --resume cli-9 --no-alt-screen --minimal',
    text: '/export',
  })

  const sends = fake.calls.filter((call) => call.op === 'send')
  assert.equal(sends.length, 2)
  assert.equal(
    fake.calls.some((call) => call.op === 'send-rejected'),
    false,
    'the launch send is released before the command send starts',
  )
  assert.equal(result.status, 'completed')
})

test('a docs-only PTY command fails before creating a session without a PTY runner', async () => {
  const cwd = tempWorkspace()
  const dir = tempWorkspace()
  const file = join(dir, 'sessions.json')
  const sessions = createSessionMap({ file })
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'grok',
      command: { name: 'export' },
      rawInput: '',
      agent: agentFor(cwd),
    }),
    /PTY runner|not configured/i,
  )

  assert.equal(acp.spawnCalls.length, 0, 'no session is created for an unrunnable PTY command')
  assert.deepEqual(readRefs(file), [])
})

test('a mapping save failure is a warning, not a replacement for command output', async () => {
  const cwd = tempWorkspace()
  const ref = {
    dshSessionId: 'dsh-1',
    provider: 'grok',
    cliSessionId: 'cli-9',
    cwd,
    replayThroughSeq: -1,
    updatedAt: 1,
  }
  let saves = 0
  const sessions = {
    get() {
      return ref
    },
    set() {
      saves += 1
      throw new Error('disk full')
    },
  }
  const acp = fakeAcp()
  const bridge = bridgeFor(acp, { sessions })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
  })

  assert.equal(result.text, 'Session ID: cli-session-1')
  assert.match(result.warning, /disk full/)
  assert.equal(saves, 1)
})

test('the streaming output accumulator stays bounded', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const chunks = []
  for (let index = 0; index < 30; index += 1) {
    chunks.push({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'a'.repeat(1_000) },
      _meta: { hostTurn: true },
    })
  }
  chunks.push({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'TAIL' },
    _meta: { hostTurn: true },
  })
  const acp = fakeAcp({ promptChunks: chunks })
  const bridge = bridgeFor(acp, { sessions })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
  })

  assert.ok(result.text.length <= 12_000, 'the result stays capped')
  assert.ok(result.text.endsWith('TAIL'), 'the newest streamed text is kept')
})

test('loadCatalog exposes the docs-only menu while the ACP allowlist stays separate', async () => {
  const advertised = fixture.commands.filter((command) => command.availability === 'acp')
  const merged = mergeDocsOnlyCatalog({
    provider: 'grok',
    commands: advertised,
    fetchedAt: 1,
  })

  assert.equal(merged.commands.length, 103)
  const docs = merged.commands.filter((command) => command.availability === 'docs-only')
  assert.equal(docs.length, 52)
  assert.equal(docs.filter((command) => command.execution === 'pty').length, 21)
  assert.equal(docs.filter((command) => command.execution === 'interactive').length, 31)
  assert.ok(docs.every((command) => command.sourceMarker === 'docs-only'))
  assert.ok(docs.every((command) => command.origin === 'docs-only'))
  assert.ok(docs.every((command) => command.docsOnly === true))
  assert.equal(advertisedCommands(merged.commands).length, 51)

  const liveShaped = mergeDocsOnlyCatalog({
    provider: 'grok',
    commands: [{ ...SESSION_INFO_NO_ALIASES, availability: 'acp', execution: 'protocol' }],
    fetchedAt: 1,
  })
  const liveSessionInfo = liveShaped.commands.find((command) => command.name === 'session-info')
  assert.deepEqual(
    [...liveSessionInfo.aliases].sort(),
    ['info', 'status'],
    'documented ACP aliases are exposed even when the live frame has none',
  )

  const reparsed = parseCatalog(merged)
  assert.equal(reparsed.commands.filter((command) => command.availability === 'docs-only').length, 52)
  assert.ok(
    reparsed.commands
      .filter((command) => command.availability === 'docs-only')
      .every((command) => command.sourceMarker === 'docs-only' && command.docsOnly === true),
    'the docs-only marker survives a catalog round trip',
  )

  const collision = mergeDocsOnlyCatalog({
    provider: 'grok',
    commands: [{ name: 'settings', availability: 'acp', execution: 'protocol', description: 'live' }],
    fetchedAt: 1,
  })
  const settings = collision.commands.filter((command) => command.name === 'settings')
  assert.equal(settings.length, 1, 'the ACP entry wins a name collision')
  assert.equal(settings[0].availability, 'acp')

  const bridge = createGrokBridge({
    loadCatalog: async () => ({
      provider: 'grok',
      commands: [{ ...SESSION_INFO_NO_ALIASES, availability: 'acp', execution: 'protocol' }],
      fetchedAt: 1,
    }),
    sessions: { get() {}, set() {} },
  })
  const catalog = await bridge.loadCatalog('grok')
  assert.equal(catalog.commands.length, 53)
  assert.equal(catalog.commands.filter((command) => command.availability === 'acp').length, 1)
  assert.equal(catalog.commands.filter((command) => command.availability === 'docs-only').length, 52)
})

test('ensureSession prefers the agent native cwd over a normalized input cwd', async () => {
  const native = 'C:\\Native\\Work'
  const normalized = 'C:/normalized/work'
  const dir = tempWorkspace()
  const file = join(dir, 'sessions.json')
  const sessions = createSessionMap({ file })
  const acp = fakeAcp({ sessionId: 'cli-native' })
  const bridge = bridgeFor(acp, { sessions })
  const agent = {
    id: 'agent-1',
    sessionId: 'dsh-1',
    session: { header: { cwd: native } },
  }

  const ref = await bridge.ensureSession({
    provider: 'grok',
    agent,
    signal: undefined,
    cwd: normalized,
  })

  assert.equal(ref.cwd, native)
  const create = acp.written(0).find((message) => message.method === 'session/new')
  assert.equal(create.params.cwd, native)
  const [stored] = readRefs(file)
  assert.equal(stored.cwd, native)
})

test('answers session/request_permission during a command load', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  const acp = fakeAcp({ permissionRequest: true })
  const bridge = bridgeFor(acp, { sessions })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
  })

  const response = acp.allWritten().find((message) => message.id === 99 && message.result)
  assert.deepEqual(response.result, { outcome: { outcome: 'cancelled' } })
  assert.equal(result.status, 'completed')
})

test('a docs-only command on a fresh session creates the mapping and then uses PTY', async () => {
  const cwd = tempWorkspace()
  const dir = tempWorkspace()
  const file = join(dir, 'sessions.json')
  const sessions = createSessionMap({ file })
  const acp = fakeAcp({ sessionId: 'cli-fresh' })
  const pty = fakePty()
  const bridge = bridgeFor(acp, { sessions, pty })

  const result = await bridge.runCommand({
    provider: 'grok',
    command: { name: 'export' },
    rawInput: '',
    agent: agentFor(cwd),
  })

  assert.equal(acp.spawnCalls.length, 1)
  assert.equal(acp.written(0).some((message) => message.method === 'session/new'), true)
  assert.equal(acp.allWritten().some((message) => message.method === 'session/prompt'), false)
  assert.equal(pty.calls.length, 1)
  assert.equal(result.text, 'exported to clipboard')

  const [stored] = readRefs(file)
  assert.equal(stored.cliSessionId, 'cli-fresh')
  assert.equal(stored.cwd, cwd)
})

test('two commands for one session serialize', async () => {
  const cwd = tempWorkspace()
  const { sessions } = sessionMapFor(cwd)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const acp = fakeAcp({ promptGate: gate })
  const bridge = bridgeFor(acp, { sessions })

  const first = bridge.runCommand({
    provider: 'grok',
    command: SESSION_INFO,
    rawInput: '',
    agent: agentFor(cwd),
  })
  const second = bridge.runCommand({
    provider: 'grok',
    command: CONTEXT,
    rawInput: '',
    agent: agentFor(cwd),
  })

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(acp.spawnCalls.length, 1, 'the second command waits for the first')

  release()
  const [one, two] = await Promise.all([first, second])

  assert.equal(one.status, 'completed')
  assert.equal(two.status, 'completed')
  assert.equal(acp.spawnCalls.length, 2, 'the second command runs after the first finishes')
})
