/**
 * Command handler contract: one fake provider bridge per scenario. The handler
 * sanitizes composer input, gates destructive commands, ensures the shared CLI
 * session before running, maps every `CommandRunResult` to a DSH
 * `CommandResult`, and never lets an error escape.
 */
import { assert, assertEqual } from './_assert.mjs'
import { createCommandHandler } from '../src/command-bridge/handler.js'

const agent = { id: 'agent-1' }
const signal = new AbortController().signal

function command(name, extra = {}) {
  return { name, description: `${name} command`, source: 'builtin', execution: 'pty', ...extra }
}

function fakeProvider(options = {}) {
  const {
    result = { text: 'ok', status: 'completed' },
    ensureError,
    runError,
    preflight,
    preflightError,
  } = options
  const calls = []
  const provider = {
    calls,
    async loadCatalog() {
      throw new Error('loadCatalog is not part of the handler contract')
    },
    async ensureSession(input) {
      calls.push({ op: 'ensureSession', input })
      if (ensureError !== undefined) throw ensureError
      return {
        dshSessionId: 'dsh-1',
        provider: input.provider,
        cliSessionId: 'cli-1',
        replayThroughSeq: 0,
        updatedAt: 0,
      }
    },
    async runCommand(input) {
      calls.push({ op: 'runCommand', input })
      if (runError !== undefined) throw runError
      return result
    },
  }
  if (preflight !== undefined || preflightError !== undefined) {
    provider.preflightCommand = async (input) => {
      calls.push({ op: 'preflightCommand', input })
      if (preflightError !== undefined) throw preflightError
      if (preflight !== undefined) await preflight(input)
    }
  }
  return provider
}

// Success path: sanitize, ensure the session, run the command, return its text.
{
  const provider = fakeProvider({ result: { text: 'help output', status: 'completed' } })
  const confirmCalls = []
  const handler = createCommandHandler({
    providers: { omp: provider },
    sessions: {},
    confirm: async (text) => {
      confirmCalls.push(text)
      return false
    },
  })
  const cmd = command('help')

  const result = await handler.run({
    provider: 'omp',
    command: cmd,
    rawInput: '  --all  ',
    agent,
    signal,
  })

  assertEqual(result, { kind: 'success', text: 'help output' }, 'success returns the command text')
  assertEqual(
    provider.calls.map((call) => call.op),
    ['ensureSession', 'runCommand'],
    'ensureSession runs before runCommand',
  )
  assertEqual(provider.calls[0].input, { provider: 'omp', agent, signal }, 'ensureSession gets provider, agent and signal')
  assertEqual(provider.calls[1].input.command, cmd, 'runCommand gets the command descriptor')
  assertEqual(provider.calls[1].input.rawInput, '--all', 'runCommand gets sanitized input')
  assertEqual(provider.calls[1].input.provider, 'omp', 'runCommand gets the provider')
  assertEqual(provider.calls[1].input.agent, agent, 'runCommand gets the agent')
  assertEqual(provider.calls[1].input.signal, signal, 'runCommand gets the signal')
  assertEqual(confirmCalls.length, 0, 'read-only commands are not confirmed')
}

// Newline injection cannot reach the provider.
{
  const provider = fakeProvider({ result: { text: 'done' } })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  await handler.run({
    provider: 'omp',
    command: command('help'),
    rawInput: '--flag\nclear\r\nrm -rf /',
    agent,
    signal,
  })

  const sent = provider.calls[1].input.rawInput
  assertEqual(sent, '--flag clear rm -rf /', 'control characters become spaces before runCommand')
  assertEqual(/[\r\n\u0000-\u001f\u007f-\u009f]/.test(sent), false, 'no control characters reach the PTY')
}

// A refused destructive command never reaches the provider.
{
  const provider = fakeProvider()
  const prompts = []
  const handler = createCommandHandler({
    providers: { omp: provider },
    confirm: async (text) => {
      prompts.push(text)
      return false
    },
  })

  const result = await handler.run({
    provider: 'omp',
    command: command('clear'),
    rawInput: '--all',
    agent,
    signal,
  })

  assertEqual(result, { kind: 'error', text: 'Command cancelled.' }, 'refusal returns the cancellation result')
  assertEqual(provider.calls.length, 0, 'refused command does not ensure a session or run')
  assertEqual(prompts.length, 1, 'destructive command asks for confirmation once')
  assert(prompts[0].includes('/clear'), 'confirmation names the destructive command')
  assertEqual(prompts[0].includes('--all'), false, 'confirmation never echoes arguments')
}

// An approved destructive command runs normally.
{
  const provider = fakeProvider({ result: { text: 'cleared' } })
  let asked = 0
  const handler = createCommandHandler({
    providers: { omp: provider },
    confirm: async () => {
      asked += 1
      return true
    },
  })

  const result = await handler.run({
    provider: 'omp',
    command: command('clear'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result, { kind: 'success', text: 'cleared' }, 'approved destructive command succeeds')
  assertEqual(asked, 1, 'approval was requested')
  assertEqual(provider.calls.map((call) => call.op), ['ensureSession', 'runCommand'], 'approved command runs')
}

// A provider that needs more input still returns a success result with a notice.
{
  const provider = fakeProvider({ result: { text: 'Enter API key:', needsInput: true } })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'omp',
    command: command('login'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result.kind, 'success', 'needsInput is not an error')
  assert(result.text.includes('Enter API key:'), 'needsInput keeps the visible prompt')
  assert(
    result.text.includes('This command needs input. Open the CLI to continue.'),
    'needsInput explains how to continue',
  )
}

// A prompt with no visible text still explains how to continue.
{
  const provider = fakeProvider({ result: { text: '', needsInput: true } })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({ provider: 'omp', command: command('login'), rawInput: '', agent, signal })

  assertEqual(
    result,
    { kind: 'success', text: 'This command needs input. Open the CLI to continue.' },
    'empty needsInput text is only the notice',
  )
}

// Timeout maps to an error naming the command.
{
  const provider = fakeProvider({ result: { text: '', status: 'timeout' } })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'omp',
    command: command('review'),
    rawInput: '--all',
    agent,
    signal,
  })

  assertEqual(result.kind, 'error', 'timeout is an error')
  assert(result.text.includes('review'), 'timeout error names the command')
  assert(result.text.toLowerCase().includes('timed out'), 'timeout error says it timed out')
}

// Cancellation maps to an error naming the command.
{
  const provider = fakeProvider({ result: { text: '', status: 'cancelled' } })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'omp',
    command: command('review'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result.kind, 'error', 'cancelled is an error')
  assert(result.text.includes('review'), 'cancelled error names the command')
  assert(result.text.toLowerCase().includes('cancelled'), 'cancelled error says it was cancelled')
}

// A thrown provider error becomes an error result, never an exception.
{
  const provider = fakeProvider({ runError: new Error('pty exploded') })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'omp',
    command: command('help'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result.kind, 'error', 'a thrown error is an error result')
  assert(result.text.includes('pty exploded'), 'the error message is preserved')
}

// A failed ensureSession is also contained.
{
  const provider = fakeProvider({ ensureError: new Error('no CLI session') })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'omp',
    command: command('help'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result.kind, 'error', 'ensureSession failure is an error result')
  assert(result.text.includes('no CLI session'), 'ensureSession failure keeps its message')
  assertEqual(provider.calls.map((call) => call.op), ['ensureSession'], 'runCommand does not run after a failed ensure')
}

// An unknown provider is a clear error, before any command or prompt work.
{
  let confirmed = false
  const handler = createCommandHandler({
    providers: {},
    confirm: async () => {
      confirmed = true
      return true
    },
  })

  const result = await handler.run({
    provider: 'missing',
    command: command('clear'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result.kind, 'error', 'unknown provider is an error')
  assert(result.text.includes('missing'), 'unknown provider error names the provider')
  assert(result.text.toLowerCase().includes('unknown'), 'unknown provider error is clear')
  assertEqual(confirmed, false, 'unknown provider is rejected before confirmation')
}

// Long output is bounded to 12000 characters, keeping the newest text.
{
  const provider = fakeProvider({ result: { text: `BEGIN${'x'.repeat(13000)}END` } })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'omp',
    command: command('help'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result.kind, 'success', 'long output still succeeds')
  assertEqual(result.text.length, 12000, 'output is capped at 12000 characters')
  assert(result.text.endsWith('END'), 'the newest output is kept')
  assertEqual(result.text.includes('BEGIN'), false, 'the oldest output is dropped')
}

// needsInput output is bounded too; the notice survives truncation.
{
  const provider = fakeProvider({ result: { text: 'x'.repeat(13000), needsInput: true } })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({ provider: 'omp', command: command('login'), rawInput: '', agent, signal })

  assert(result.text.length <= 12000, 'needsInput output is capped at 12000 characters')
  assert(
    result.text.endsWith('This command needs input. Open the CLI to continue.'),
    'the needs-input notice is never truncated away',
  )
}

// A provider preflight runs after approval and before the session is touched.
{
  const provider = fakeProvider({
    result: { text: 'help output' },
    preflight(input) {
      assertEqual(input.rawInput, '--all', 'preflight sees the sanitized input')
      assertEqual(input.command.name, 'clear', 'preflight sees the command descriptor')
    },
  })
  let approved = 0
  const handler = createCommandHandler({
    providers: { omp: provider },
    confirm: async () => {
      approved += 1
      return true
    },
  })

  const result = await handler.run({
    provider: 'omp',
    command: command('clear'),
    rawInput: '  --all  ',
    agent,
    signal,
  })

  assertEqual(result, { kind: 'success', text: 'help output' }, 'preflight does not change the result')
  assertEqual(approved, 1, 'approval happens before preflight')
  assertEqual(
    provider.calls.map((call) => call.op),
    ['preflightCommand', 'ensureSession', 'runCommand'],
    'preflight runs before ensureSession and runCommand',
  )
  assertEqual(
    provider.calls[0].input.rawInput,
    provider.calls[2].input.rawInput,
    'preflight and runCommand share the sanitized input',
  )
}

// A preflight refusal is side-effect free: no session is ensured or written.
{
  const provider = fakeProvider({
    preflightError: new Error('needs a TUI-aware PTY runner'),
  })
  const handler = createCommandHandler({ providers: { omp: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'omp',
    command: command('help'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result.kind, 'error', 'preflight refusal is an error result')
  assert(result.text.includes('TUI-aware PTY runner'), 'the actionable reason is preserved')
  assertEqual(
    provider.calls.map((call) => call.op),
    ['preflightCommand'],
    'refusal never ensures a session or runs the command',
  )
}

// A refused destructive command never reaches preflight either.
{
  const provider = fakeProvider({ preflight() {} })
  const handler = createCommandHandler({
    providers: { omp: provider },
    confirm: async () => false,
  })

  const result = await handler.run({
    provider: 'omp',
    command: command('clear'),
    rawInput: '',
    agent,
    signal,
  })

  assertEqual(result, { kind: 'error', text: 'Command cancelled.' }, 'refusal is unchanged')
  assertEqual(provider.calls.length, 0, 'preflight is not called without approval')
}

console.log('command-bridge handler PASS')
