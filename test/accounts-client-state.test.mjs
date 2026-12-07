/**
 * WP26: shared accounts client hook.
 *
 * `src/accounts-ui/use-accounts.ts` is plain browser TypeScript. The suite
 * bundles it with esbuild against a tiny hook runtime so each test can drive
 * mount/unmount, StrictMode's double effect, polling ticks and late responses
 * deterministically. No React scheduler, DOM or fake network library is used.
 *
 * Covered contract:
 * - owner inventory channel only; caller-supplied action token;
 * - abort on unmount and no state commit after an abort;
 * - a 403 keeps last-good inventory/usage and never leaks into setup/auth;
 * - a superseded (late) response is ignored;
 * - automatic polling never overlaps an in-flight request;
 * - StrictMode's setup/cleanup/setup coalesces to exactly one request;
 * - the mutation action is a read-only NOT_SUPPORTED stub.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { assert, assertEqual } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const sourceFile = join(here, '..', 'src', 'accounts-ui', 'use-accounts.ts')
const source = readFileSync(sourceFile, 'utf8')
const inventory = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'public', 'inventory-local.json'), 'utf8'),
)

// ---------------------------------------------------------------------------
// Static browser boundary. The hook must never reach server/Node modules,
// storage, the setup token or ambient process state.
// ---------------------------------------------------------------------------
assert(!/from\s+['"]node:/.test(source), 'use-accounts.ts imports no node: built-in')
assert(!/from\s+['"][^'"]*accounts\/(?!ui)/.test(source), 'use-accounts.ts imports no server account module')
assert(!/\brequire\s*\(/.test(source), 'use-accounts.ts never uses require()')
assert(!/\blocalStorage\b|\bsessionStorage\b|\bdocument\s*\.\s*cookie\b/.test(source), 'the hook never uses browser storage or cookies')
assert(!/x-llm-cli-setup|actionToken\s*=\s*[^'"]*setup/.test(source), 'the hook never reads the setup action token')
assert(!/\bprocess\s*\./.test(source), 'use-accounts.ts never reads process state')
assert(!/method\s*:\s*['"]POST['"]/.test(source), 'the read channel never posts')

// ---------------------------------------------------------------------------
// Bundle the hook against a minimal React hook runtime.
// ---------------------------------------------------------------------------
const reactStub = `
const runtime = () => globalThis.__accountsHookRuntime
export const useState = (...args) => runtime().useState(...args)
export const useEffect = (...args) => runtime().useEffect(...args)
export const useRef = (...args) => runtime().useRef(...args)
export const useCallback = (...args) => runtime().useCallback(...args)
export const useMemo = (...args) => runtime().useMemo(...args)
`

const bundled = await build({
  entryPoints: [sourceFile],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  write: false,
  plugins: [{
    name: 'accounts-hook-react-stub',
    setup(builder) {
      builder.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'accounts-hook-stub' }))
      builder.onLoad({ filter: /.*/, namespace: 'accounts-hook-stub' }, () => ({ contents: reactStub, loader: 'js' }))
    },
  }],
})
const code = bundled.outputFiles[0].text
const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

// ---------------------------------------------------------------------------
// Deterministic harness.
// ---------------------------------------------------------------------------
function createRuntime() {
  const states = new Map()
  const refs = new Map()
  let slot = 0
  return {
    effects: [],
    useState(initial) {
      const key = slot++
      if (!states.has(key)) {
        states.set(key, { value: typeof initial === 'function' ? initial() : initial })
      }
      const cell = states.get(key)
      return [cell.value, (next) => {
        cell.value = typeof next === 'function' ? next(cell.value) : next
      }]
    },
    useRef(initial) {
      const key = slot++
      if (!refs.has(key)) refs.set(key, { current: initial })
      return refs.get(key)
    },
    useEffect(fn) {
      this.effects.push(fn)
    },
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
    beginRender() {
      slot = 0
      this.effects = []
    },
    readState(index) {
      return states.get(index)?.value
    },
  }
}

function createRig(options) {
  const runtime = createRuntime()
  globalThis.__accountsHookRuntime = runtime
  return {
    runtime,
    render() {
      runtime.beginRender()
      const result = mod.useAccounts(options)
      return { result, effects: runtime.effects.splice(0) }
    },
  }
}

function runEffects(effects) {
  const cleanups = []
  for (const effect of effects) {
    const cleanup = effect()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  return () => {
    for (let index = cleanups.length - 1; index >= 0; index -= 1) cleanups[index]()
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  }
}

function createFetch() {
  const calls = []
  function fetchImpl(url, init) {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    calls.push({
      url,
      init,
      resolve: (status, body) => resolve(response(status, body)),
      reject,
    })
    return promise
  }
  return { fetchImpl, calls }
}

function createTimers() {
  let nextId = 1
  const intervals = new Map()
  return {
    setIntervalImpl(callback, ms) {
      const id = nextId++
      intervals.set(id, { callback, ms })
      return id
    },
    clearIntervalImpl(id) {
      intervals.delete(id)
    },
    tick() {
      for (const interval of [...intervals.values()]) interval.callback()
    },
    active() {
      return intervals.size
    },
  }
}

// ---------------------------------------------------------------------------
// URL builder: allowlisted provider only, force is exactly 1, no token.
// ---------------------------------------------------------------------------
assertEqual(mod.ACCOUNTS_INVENTORY_PATH, '/llm-cli/accounts.json', 'the hook targets the canonical owner GET')
assertEqual(mod.accountsInventoryUrl(), '/llm-cli/accounts.json', 'no query by default')
assertEqual(mod.accountsInventoryUrl('codex', true), '/llm-cli/accounts.json?provider=codex&force=1', 'provider and force are the only params')
assertEqual(mod.accountsInventoryUrl('not-a-provider', false), '/llm-cli/accounts.json', 'unknown providers are ignored')

// ---------------------------------------------------------------------------
// 1. Owner inventory channel, caller token, success commit.
// ---------------------------------------------------------------------------
{
  const fetch = createFetch()
  const rig = createRig({ fetchImpl: fetch.fetchImpl, actionToken: 'caller-token', pollMs: 0, now: () => 1234 })
  const first = rig.render()
  assertEqual(first.result.status, 'idle', 'the hook starts idle before the effect runs')
  const cleanup = runEffects(first.effects)

  assertEqual(fetch.calls.length, 0, 'the first request is deferred one microtask')
  await flush()
  assertEqual(fetch.calls.length, 1, 'exactly one owner inventory request starts')
  assertEqual(fetch.calls[0].url, '/llm-cli/accounts.json', 'the read uses the canonical route')
  assertEqual(fetch.calls[0].init.method, 'GET', 'the read is a GET')
  assertEqual(fetch.calls[0].init.headers.accept, 'application/json', 'the read accepts JSON')
  assertEqual(fetch.calls[0].init.cache, 'no-store', 'the read bypasses HTTP caching')
  assertEqual(fetch.calls[0].init.credentials, 'same-origin', 'the read stays same-origin')
  assert(!('x-llm-cli-accounts' in fetch.calls[0].init.headers), 'the read does not send the action token')
  assert(!fetch.calls[0].url.includes('caller-token'), 'the token never enters the URL')

  fetch.calls[0].resolve(200, inventory)
  await flush()
  const ready = rig.render().result
  assertEqual(ready.status, 'ready', 'a valid inventory becomes ready')
  assert(ready.data === inventory, 'the hook retains the projected inventory object')
  assertEqual(ready.revision, inventory.revision, 'the revision comes from the payload')
  assertEqual(ready.updatedAt, 1234, 'updatedAt is the local receipt time')
  assertEqual(ready.actionToken, 'caller-token', 'the action token is exactly the caller-supplied value')
  assertEqual(ready.canManage, true, 'canManage is derived from the payload')
  assertEqual(ready.canEnterSecrets, true, 'canEnterSecrets is derived from the payload')
  assertEqual(ready.polling, false, 'pollMs:0 disables polling')
  assert(!Object.hasOwn(ready, 'usage'), 'the accounts result carries no usage channel')
  assert(!Object.hasOwn(ready, 'setup'), 'the accounts result carries no setup auth channel')
  cleanup()
}

// The owner read works even when the caller has no accounts action token: the
// read channel is authorized by the host, not by setup/action state.
{
  const fetch = createFetch()
  const rig = createRig({ fetchImpl: fetch.fetchImpl, actionToken: '', pollMs: 0 })
  const { effects } = rig.render()
  const cleanup = runEffects(effects)
  await flush()
  assertEqual(fetch.calls.length, 1, 'a missing action token does not block the owner read')
  fetch.calls[0].resolve(200, inventory)
  await flush()
  assertEqual(rig.render().result.status, 'ready', 'the owner read succeeds independently of action auth')
  cleanup()
}

// ---------------------------------------------------------------------------
// 2. Unmount aborts the physical request and discards its response.
// ---------------------------------------------------------------------------
{
  const fetch = createFetch()
  const rig = createRig({ fetchImpl: fetch.fetchImpl, pollMs: 0 })
  const { effects } = rig.render()
  const cleanup = runEffects(effects)
  await flush()
  assertEqual(fetch.calls.length, 1, 'the request started')
  const signal = fetch.calls[0].init.signal
  assertEqual(signal.aborted, false, 'the signal is live while mounted')

  cleanup()
  assertEqual(signal.aborted, true, 'unmount aborts the in-flight request')

  fetch.calls[0].resolve(200, inventory)
  await flush()
  const after = rig.render().result
  assertEqual(after.data, null, 'an aborted response never commits data')
  assertEqual(after.status, 'loading', 'the state stays at the last pre-response value')
}

// ---------------------------------------------------------------------------
// 3. A 403 keeps last-good usage/quota and stays out of setup/auth.
// ---------------------------------------------------------------------------
{
  const fetch = createFetch()
  const timers = createTimers()
  const rig = createRig({
    fetchImpl: fetch.fetchImpl,
    pollMs: 5000,
    setIntervalImpl: timers.setIntervalImpl,
    clearIntervalImpl: timers.clearIntervalImpl,
  })
  const { effects } = rig.render()
  const cleanup = runEffects(effects)
  await flush()
  fetch.calls[0].resolve(200, inventory)
  await flush()
  const ready = rig.render().result
  assertEqual(ready.status, 'ready', 'the first read succeeded')

  const quotaBefore = ready.data.providers.flatMap((provider) => provider.accounts)
    .find((account) => account.quota)?.quota
  assert(quotaBefore, 'the fixture carries a usage/quota row to preserve')

  // An unrelated usage snapshot owned by the caller must not be touched.
  const usage = { routes: [{ id: 'codex', usedPercent: 42 }] }
  const usageJson = JSON.stringify(usage)

  ready.refresh()
  await flush()
  assertEqual(fetch.calls.length, 2, 'refresh issues a new read')
  fetch.calls[1].resolve(403, {
    ok: false,
    status: 'error',
    code: 'FORBIDDEN',
    error: { code: 'FORBIDDEN', message: 'owner access required' },
  })
  await flush()

  const after = rig.render().result
  assertEqual(after.status, 'forbidden', 'a 403 is an accounts-local forbidden status')
  assertEqual(after.forbidden, true, 'the forbidden flag is set')
  assertEqual(after.error.code, 'FORBIDDEN', 'the safe error code is preserved')
  assert(after.data === inventory, 'the last-good inventory object is retained')
  assertEqual(
    after.data.providers.flatMap((provider) => provider.accounts).find((account) => account.quota)?.quota,
    quotaBefore,
    'the 403 leaves usage/quota rows visible',
  )
  assertEqual(JSON.stringify(usage), usageJson, 'the caller usage snapshot is untouched')
  assertEqual(after.canManage, false, 'a forbidden reader cannot manage accounts')
  assertEqual(after.canEnterSecrets, false, 'a forbidden reader cannot enter secrets')
  assertEqual(after.polling, false, 'the forbidden channel reports polling as paused')
  assert(!Object.hasOwn(after, 'usage'), 'the hook never exposes a usage field to clear')
  assert(!Object.hasOwn(after, 'setup'), 'the hook never exposes a setup/auth field')

  // Automatic polling pauses while forbidden; a manual retry is the way back.
  timers.tick()
  await flush()
  assertEqual(fetch.calls.length, 2, 'a forbidden channel is not polled automatically')

  rig.render().result.refresh()
  await flush()
  assertEqual(fetch.calls.length, 3, 'a manual refresh rechecks a forbidden channel')
  fetch.calls[2].resolve(200, inventory)
  await flush()
  assertEqual(rig.render().result.status, 'ready', 'a successful manual retry recovers')
  assertEqual(rig.render().result.polling, true, 'polling resumes after recovery')
  timers.tick()
  await flush()
  assertEqual(fetch.calls.length, 4, 'polling resumes after recovery')
  cleanup()
}

// A 403 on the very first read is also non-destructive and does not throw.
{
  const fetch = createFetch()
  const rig = createRig({ fetchImpl: fetch.fetchImpl, pollMs: 0 })
  const { effects } = rig.render()
  const cleanup = runEffects(effects)
  await flush()
  fetch.calls[0].resolve(403, { code: 'FORBIDDEN' })
  await flush()
  const after = rig.render().result
  assertEqual(after.status, 'forbidden', 'a first-read 403 is forbidden, not a thrown error')
  assertEqual(after.data, null, 'no data is invented for a refused first read')
  cleanup()
}

// ---------------------------------------------------------------------------
// 4. A superseded late response is ignored.
// ---------------------------------------------------------------------------
{
  const fetch = createFetch()
  const rig = createRig({ fetchImpl: fetch.fetchImpl, pollMs: 0 })
  const { effects } = rig.render()
  const cleanup = runEffects(effects)
  await flush()
  assertEqual(fetch.calls.length, 1, 'the initial read is in flight')
  const firstSignal = fetch.calls[0].init.signal

  const newer = { ...inventory, revision: 'newer-revision' }
  rig.render().result.refresh()
  assertEqual(firstSignal.aborted, true, 'a forced refresh aborts the older request first')
  assertEqual(fetch.calls.length, 2, 'exactly one replacement request starts')
  assertEqual(fetch.calls[1].url, '/llm-cli/accounts.json?force=1', 'the replacement is a forced read')

  // The old transport ignores abort and answers late; it must not commit.
  fetch.calls[0].resolve(200, inventory)
  await flush()
  assertEqual(rig.render().result.data, null, 'the late response is ignored')

  fetch.calls[1].resolve(200, newer)
  await flush()
  const after = rig.render().result
  assertEqual(after.status, 'ready', 'the newer response commits')
  assertEqual(after.revision, 'newer-revision', 'the newer revision wins')
  assertEqual(after.data, newer, 'the newer inventory object is retained')
  cleanup()
}

// ---------------------------------------------------------------------------
// 5. Automatic polling never overlaps an in-flight request.
// ---------------------------------------------------------------------------
{
  const fetch = createFetch()
  const timers = createTimers()
  const rig = createRig({
    fetchImpl: fetch.fetchImpl,
    pollMs: 5000,
    setIntervalImpl: timers.setIntervalImpl,
    clearIntervalImpl: timers.clearIntervalImpl,
  })
  const { effects } = rig.render()
  const cleanup = runEffects(effects)
  await flush()
  assertEqual(fetch.calls.length, 1, 'the initial read started')
  assertEqual(timers.active(), 1, 'one polling interval is installed')

  timers.tick()
  await flush()
  assertEqual(fetch.calls.length, 1, 'a poll tick while reading is skipped')

  fetch.calls[0].resolve(200, inventory)
  await flush()
  assertEqual(rig.render().result.status, 'ready', 'the initial read settled')

  timers.tick()
  await flush()
  assertEqual(fetch.calls.length, 2, 'the next tick starts one poll')
  assertEqual(fetch.calls[1].url, '/llm-cli/accounts.json', 'polling is not a forced read')

  cleanup()
  assertEqual(timers.active(), 0, 'unmount clears the polling interval')
}

// ---------------------------------------------------------------------------
// 6. StrictMode's double mount coalesces into one request.
// ---------------------------------------------------------------------------
{
  const fetch = createFetch()
  const timers = createTimers()
  const rig = createRig({
    fetchImpl: fetch.fetchImpl,
    pollMs: 5000,
    setIntervalImpl: timers.setIntervalImpl,
    clearIntervalImpl: timers.clearIntervalImpl,
  })

  const first = rig.render()
  const cleanupFirst = runEffects(first.effects)
  cleanupFirst()
  const second = rig.render()
  const cleanupSecond = runEffects(second.effects)

  await flush()
  assertEqual(fetch.calls.length, 1, 'StrictMode double mount starts exactly one request')
  assertEqual(timers.active(), 1, 'StrictMode leaves exactly one polling interval')

  fetch.calls[0].resolve(200, inventory)
  await flush()
  assertEqual(rig.render().result.status, 'ready', 'the coalesced request still commits')
  cleanupSecond()
}

// ---------------------------------------------------------------------------
// 7. The mutation channel is a read-only stub.
// ---------------------------------------------------------------------------
{
  const fetch = createFetch()
  const rig = createRig({ fetchImpl: fetch.fetchImpl, actionToken: 'caller-token', pollMs: 0 })
  const { effects } = rig.render()
  const cleanup = runEffects(effects)
  await flush()
  fetch.calls[0].resolve(200, inventory)
  await flush()
  const before = fetch.calls.length

  const outcome = await rig.render().result.action({
    action: 'remove',
    provider: 'codex',
    accountId: 'codex:opaque',
    requestId: '11111111-1111-4111-8111-111111111111',
    confirmation: { accountId: 'codex:opaque', label: 'Work', acknowledgeEffects: true },
  })
  assertEqual(outcome, {
    ok: false,
    code: 'NOT_SUPPORTED',
    message: 'account changes are not available in this release',
  }, 'the action stub returns the frozen NOT_SUPPORTED answer')
  assertEqual(fetch.calls.length, before, 'the action stub never touches the network')
  assertEqual(rig.render().result.actionToken, 'caller-token', 'the token is only carried for the caller')
  assert(!('operation' in outcome), 'the stub invents no operation record')
  cleanup()
  assertEqual(rig.render().result.status, 'ready', 'the read state is unaffected by the action stub')
}

console.log('accounts client state PASS')
