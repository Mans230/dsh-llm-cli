/**
 * WP29: hosted dashboard account wiring.
 *
 * `src/host-client.js` is the unbundled hosted template. It must use the
 * bundled shared seam (`AccountList`/`useAccounts`) and never import the
 * TypeScript sources itself, keep the owner inventory channel separate from
 * usage/setup state, and render read-only account rows beneath each CLI card.
 *
 * The suite evaluates the real template against a minimal hook runtime, a
 * stubbed explorer and the real shared account list/row components, so the
 * host's own placement and state decisions are exercised without a DOM:
 *   - an owner inventory renders one list per CLI card with its rows;
 *   - the 0.8.8 view is read-only: no action slot or button is supplied;
 *   - a 403 refresh keeps usage and last-good rows, marking them read-only;
 *   - collapsing a card unmounts its rows without running a command;
 *   - an absent/empty/failed account channel leaves usage intact;
 *   - the per-plugin action token never reaches rendered markup or storage;
 *   - the summary view performs no account request.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { assert, assertEqual } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const hostSource = readFileSync(join(root, 'src', 'host-client.js'), 'utf8')
const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'dashboard', 'optional-props.json'), 'utf8'),
)
const emptyInventory = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'public', 'inventory-empty.json'), 'utf8'),
)
const IDS = ['codex', 'grok', 'opencode', 'omp', 'hermes']
const NOW = 1_765_017_600_000
const SECRET_TOKEN = fixture.accounts.actionToken

// ---------------------------------------------------------------------------
// 1. Template boundary: bundle seam only, no source imports, no token storage.
// ---------------------------------------------------------------------------
const imports = [...hostSource.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
assertEqual(imports, [], 'the host template imports no module directly')
assertEqual(
  [...hostSource.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]),
  ['react'],
  'the host template only requires the host-provided React runtime',
)
for (const banned of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie']) {
  assert(!hostSource.includes(banned), `the host template never touches ${banned}`)
}
assert(!hostSource.includes('x-llm-cli-accounts'), 'the host never handles the accounts action header')
assert(!hostSource.includes("accounts-ui/"), 'no direct accounts-ui source path appears in the template')
assert(/useAccounts\(\{\s*enabled:/.test(hostSource), 'the page reads accounts only through the bundled hook')
assert(/accountsPlacement:\s*'external'/.test(hostSource), 'hosted cards own placement; the explorer renders no duplicate list')
assert(hostSource.includes('AccountList'), 'the page renders the bundled shared account list')

// ---------------------------------------------------------------------------
// 2. Fixtures and transport. Each scenario gets a fresh page/hook state.
// ---------------------------------------------------------------------------
const setup = {
  remote: false,
  actionToken: 'setup-action-fixture',
  providers: IDS.map((id) => ({ id, installed: true, links: [] })),
}
const usage = {
  windowDays: 7,
  generatedAt: NOW,
  ledgerFile: 'test-ledger',
  limitsNotice: 'fixture limits',
  routes: IDS.map((id) => ({
    id,
    displayName: fixture.usage.routes.find((route) => route.id === id)?.displayName ?? id,
    signedIn: true,
    signInOptional: false,
    links: [],
    usage: { turns: 1, costTurns: 0, costUsd: 0, inputTokens: 10, outputTokens: 5 },
    models: [{ id: `${id}-fixture`, contextWindow: 128000 }],
  })),
  recent: [],
  cliUsage: {},
  plans: {},
}
const ownerInventory = JSON.parse(JSON.stringify(fixture.accounts))

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    async json() { return body },
  }
}

const transport = {
  requests: [],
  intervals: [],
  accounts: () => response(ownerInventory),
}

globalThis.fetch = async (url) => {
  transport.requests.push(String(url))
  if (String(url).startsWith('/llm-cli/setup.json')) return response(setup)
  if (String(url).startsWith('/llm-cli/usage.json')) return response(usage)
  if (String(url).startsWith('/llm-cli/accounts.json')) return transport.accounts()
  throw new Error(`unexpected fetch: ${url}`)
}
globalThis.setInterval = (fn, ms) => {
  const handle = { fn, ms }
  transport.intervals.push(handle)
  return handle
}
globalThis.clearInterval = (handle) => {
  const index = transport.intervals.indexOf(handle)
  if (index >= 0) transport.intervals.splice(index, 1)
}
globalThis.queueMicrotask = (callback) => callback()

// ---------------------------------------------------------------------------
// 3. Minimal React runtime and harness.
// ---------------------------------------------------------------------------
function sameDeps(left, right) {
  if (!left || !right || left.length !== right.length) return false
  return left.every((value, index) => Object.is(value, right[index]))
}

function createRuntime() {
  const state = new Map()
  const refs = new Map()
  const effects = new Map()
  const pending = []
  let order = 0
  let dirty = false
  let id = 0
  return {
    get dirty() { return dirty },
    resetDirty() { dirty = false },
    beginRender() { order = 0; pending.length = 0 },
    commitEffects() {
      for (const item of pending) {
        const previous = effects.get(item.slot)
        if (previous && sameDeps(previous.deps, item.deps)) continue
        if (previous?.cleanup) previous.cleanup()
        const cleanup = item.fn()
        effects.set(item.slot, {
          deps: item.deps,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        })
      }
    },
    useState(initial) {
      const slot = order++
      if (!state.has(slot)) {
        state.set(slot, typeof initial === 'function' ? initial() : initial)
      }
      return [state.get(slot), (next) => {
        state.set(slot, typeof next === 'function' ? next(state.get(slot)) : next)
        dirty = true
      }]
    },
    useRef(initial) {
      const slot = order++
      if (!refs.has(slot)) refs.set(slot, { current: initial })
      return refs.get(slot)
    },
    useEffect(fn, deps) {
      pending.push({ slot: order++, fn, deps })
    },
    useCallback(fn) {
      order += 1
      return fn
    },
    useMemo(fn) {
      order += 1
      return fn()
    },
    useId() {
      return `hosted-${id++}`
    },
  }
}

function evaluateCommonJs(code, requireImpl) {
  const module = { exports: {} }
  new Function('module', 'exports', 'require', code)(module, module.exports, requireImpl)
  return module.exports
}

function createReact(runtime) {
  const React = {
    createElement(type, props, ...children) {
      const next = props ? { ...props } : {}
      if (children.length === 1) next.children = children[0]
      else if (children.length > 1) next.children = children
      return { type, props: next }
    },
    Fragment: Symbol('Fragment'),
    useState: (...args) => runtime.useState(...args),
    useRef: (...args) => runtime.useRef(...args),
    useEffect: (...args) => runtime.useEffect(...args),
    useCallback: (...args) => runtime.useCallback(...args),
    useMemo: (...args) => runtime.useMemo(...args),
    useId: (...args) => runtime.useId(...args),
  }
  const jsxRuntime = {
    jsx: (type, props) => React.createElement(type, props),
    jsxs: (type, props) => React.createElement(type, props),
  }
  const require = (specifier) => {
    if (specifier === 'react') return React
    if (specifier === 'react/jsx-runtime' || specifier === 'react/jsx-dev-runtime') return jsxRuntime
    throw new Error(`the host template required an unexpected module: ${specifier}`)
  }
  return { React, require }
}

// The seam bundle is the only thing the template may rely on. The explorer is
// replaced by a small marker so this suite stays about hosted placement; the
// account list/row modules are the real shared implementations.
const seamBundle = await build({
  bundle: true,
  format: 'cjs',
  platform: 'neutral',
  target: 'es2022',
  write: false,
  stdin: {
    contents: [
      "import * as React from 'react'",
      "import { useAccounts } from './src/accounts-ui/use-accounts'",
      "import { AccountList } from './src/accounts-ui/account-list'",
      'function UsageExplorer(props) {',
      "  return React.createElement('section', {",
      "    'data-slot': 'usage-explorer',",
      "    'data-accounts-placement': props.accountsPlacement,",
      "    'data-accounts-forbidden': props.accounts && props.accounts.forbidden ? 'true' : 'false',",
      "    'data-usage-routes': (props.data && props.data.routes ? props.data.routes : []).length,",
      "  }, 'usage explorer')",
      '}',
      'export { useAccounts, AccountList, UsageExplorer }',
    ].join('\n'),
    resolveDir: root,
    loader: 'js',
  },
  external: ['react', 'react/jsx-runtime'],
})

// The template is evaluated exactly as the build embeds it: the bundle seam
// becomes the destructured factory exports, the styles become a constant.
const injected = hostSource
  .replace('/* DASHBOARD_BUNDLE */', 'const { UsageExplorer, AccountList, useAccounts } = __bundle;')
  .replace('/* DASHBOARD_STYLES */', 'const dashboardStyles = "";')

async function flush() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve()
}

function createHarness(accountsReply = () => response(ownerInventory)) {
  transport.requests.length = 0
  transport.intervals.length = 0
  transport.accounts = accountsReply
  const runtime = createRuntime()
  const { React, require } = createReact(runtime)
  const seam = evaluateCommonJs(seamBundle.outputFiles[0].text, require)
  assertEqual(typeof seam.useAccounts, 'function', 'the bundle exposes the accounts hook')
  assertEqual(typeof seam.AccountList, 'function', 'the bundle exposes the shared account list')

  let loaderConfig
  const windowStub = {
    __ModuleLoader__: { load(config) { loaderConfig = config } },
    location: { protocol: 'https:' },
    confirm: () => true,
  }
  new Function('window', '__bundle', 'require', injected)(windowStub, seam, require)
  assert(loaderConfig && typeof loaderConfig.factory === 'function', 'the template registers a module factory')
  const page = loaderConfig.factory(require).LlmCliPage
  assertEqual(typeof page, 'function', 'the factory exports the hosted page')

  const harness = {
    React,
    seam,
    get requests() { return transport.requests },
    get intervals() { return transport.intervals },
    async render(props) {
      let tree
      for (let attempt = 0; attempt < 60; attempt += 1) {
        runtime.resetDirty()
        runtime.beginRender()
        tree = page(props)
        runtime.commitEffects()
        await flush()
        if (!runtime.dirty) return tree
      }
      throw new Error('hosted page did not settle')
    },
  }
  return harness
}

// ---------------------------------------------------------------------------
// 4. Tree helpers.
// ---------------------------------------------------------------------------
function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  if (typeof node.type === 'function') walk(node.type(node.props), visit)
  else walk(node.props?.children, visit)
}

function findAll(tree, predicate) {
  const found = []
  walk(tree, (node) => { if (predicate(node)) found.push(node) })
  return found
}

function toHtml(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(toHtml).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') return toHtml(node.type(node.props))
  if (typeof node.type !== 'string') return toHtml(node.props?.children)
  const attributes = []
  for (const [key, value] of Object.entries(node.props ?? {})) {
    if (key === 'children' || key === 'key' || key === 'ref') continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      if (key === 'className' || key === 'id' || key === 'role' || key === 'href' || key === 'type' || key === 'value' || /^(data|aria)-/.test(key)) {
        attributes.push(` ${key}="${String(value)}"`)
      }
    }
  }
  return `<${node.type}${attributes.join('')}>${toHtml(node.props?.children)}</${node.type}>`
}

function accountLists(harness, tree) {
  return findAll(tree, (node) => node.type === harness.seam.AccountList)
}

function explorerOf(harness, tree) {
  return findAll(tree, (node) => node.type === harness.seam.UsageExplorer)[0]
}

function providerCard(tree, provider) {
  return findAll(tree, (node) =>
    node.type === 'div' &&
    typeof node.props?.className === 'string' &&
    node.props.className.includes('du-provider-card') &&
    node.props['data-provider'] === provider)[0]
}

function cardHeader(card) {
  const header = findAll(card, (node) =>
    node.type === 'button' && node.props?.className === 'du-provider-card-head')[0]
  assert(header, 'the provider card has a header toggle')
  return header
}

// ---------------------------------------------------------------------------
// 5. Owner view: one read-only list with rows beneath each CLI card.
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  const tree = await harness.render({})
  assert(harness.requests.includes('/llm-cli/accounts.json'), 'the page reads the canonical owner inventory route')
  const lists = accountLists(harness, tree)
  assertEqual(lists.length, IDS.length, 'every hosted CLI card carries exactly one shared account list')
  for (const list of lists) {
    assertEqual(list.props.showProviderHeader, false, 'the hosted card already names the CLI')
    assertEqual(list.props.actionSlot, undefined, '0.8.8 supplies no account action controls')
    assertEqual(list.props.inventory.canManage, true, 'a local owner keeps the owner inventory')
  }

  const codexList = lists.find((list) => list.props.providers[0] === 'codex')
  assert(codexList, 'the Codex card renders its account list')
  const html = toHtml(tree)
  assert(html.includes('Dashboard Work'), 'the Codex owner row is in the rendered page')
  assert(html.includes('Dashboard Review'), 'the OpenCode owner row is in the rendered page')
  assert(html.includes('Read-only'), 'owner rows state that this release is read-only')
  assert(!html.includes(SECRET_TOKEN), 'the per-plugin action token never reaches rendered markup')
  for (const list of lists) {
    assert(!toHtml(list).includes('<button'), 'the account list never invents a mutation button')
  }
  const explorer = explorerOf(harness, tree)
  assert(explorer, 'the usage explorer still renders beside the accounts channel')
  assertEqual(explorer.props.accountsPlacement, 'external', 'hosted placement prevents a duplicate account list')
  assertEqual(explorer.props.data.routes.length, IDS.length, 'usage routes are unchanged by the accounts read')
}

// ---------------------------------------------------------------------------
// 6. Card collapse: rows unmount, no command or action runs.
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  const tree = await harness.render({})
  const header = cardHeader(providerCard(tree, 'codex'))
  assertEqual(header.props['aria-expanded'], true, 'the card starts expanded')
  header.props.onClick()
  const collapsed = await harness.render({})
  assertEqual(accountLists(harness, collapsed).some((list) => list.props.providers[0] === 'codex'), false,
    'collapsing the card unmounts its account rows')
  assert(!toHtml(collapsed).includes('Dashboard Work'), 'a collapsed card hides its rows')
  assert(toHtml(collapsed).includes('Dashboard Review'), 'other expanded cards keep their rows')
  assertEqual(harness.requests.filter((url) => url.startsWith('/llm-cli/setup')).length, 1,
    'collapsing a card never posts a setup action')

  // Re-expanding restores the rows without another account read.
  cardHeader(providerCard(collapsed, 'codex')).props.onClick()
  const expanded = await harness.render({})
  assert(toHtml(expanded).includes('Dashboard Work'), 're-expanding restores the same rows')
  assertEqual(harness.requests.filter((url) => url.startsWith('/llm-cli/accounts')).length, 1,
    'collapse/expand never refetches the inventory')
}

// ---------------------------------------------------------------------------
// 7. A 403 refresh keeps usage and last-good rows, read-only.
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  const tree = await harness.render({})
  assert(toHtml(tree).includes('Dashboard Work'), 'the owner inventory loaded before the 403')
  transport.accounts = () => response({ ok: false, status: 'error', code: 'FORBIDDEN' }, 403)
  const poll = harness.intervals.find((handle) => handle.ms === 5000)
  assert(poll, 'the accounts channel registers its 5s refresh interval')
  poll.fn()
  const forbidden = await harness.render({})

  const explorer = explorerOf(harness, forbidden)
  assert(explorer, 'a refused accounts read never removes the usage explorer')
  assertEqual(explorer.props.data.routes.length, IDS.length, 'usage data stays loaded after a 403')
  assertEqual(explorer.props.accounts.forbidden, true, 'the host relays the forbidden channel state')
  assert(providerCard(forbidden, 'codex'), 'management cards stay visible after a 403')
  const lists = accountLists(harness, forbidden)
  assert(lists.length > 0, 'last-good account rows survive a 403')
  assertEqual(lists.every((list) => list.props.inventory.canManage === false), true,
    'a refused reader is projected read-only')
  const html = toHtml(forbidden)
  assert(html.includes('Read-only view'), 'the shared list shows its read-only banner')
  assert(html.includes('Dashboard Work'), 'last-good owner rows are not blanked on a 403')
  assert(html.includes('Owner access is required to read accounts.'), 'the refused channel has fixed copy')
  assert(!html.includes(SECRET_TOKEN), 'a refused read still never renders the action token')
  assertEqual(explorer.props.accountsPlacement, 'external', 'a refused channel keeps hosted placement')
}

// ---------------------------------------------------------------------------
// 8. An empty inventory keeps a single honest empty state.
// ---------------------------------------------------------------------------
{
  const harness = createHarness(() => response(emptyInventory))
  const tree = await harness.render({})
  assertEqual(accountLists(harness, tree).length, 0, 'an empty inventory invents no provider lists')
  assert(toHtml(tree).includes('No accounts linked yet.'), 'an empty inventory keeps one honest empty state')
  assert(explorerOf(harness, tree), 'usage renders with an empty inventory')
}

// ---------------------------------------------------------------------------
// 9. A failed accounts read is account-local and leaves usage intact.
// ---------------------------------------------------------------------------
{
  const harness = createHarness(() => response({ ok: false, status: 'error', code: 'UNAVAILABLE' }, 503))
  const tree = await harness.render({})
  assertEqual(accountLists(harness, tree).length, 0, 'a failed accounts read renders no rows')
  assert(toHtml(tree).includes('Account status unavailable.'), 'a failed read has fixed account-local copy')
  assert(explorerOf(harness, tree), 'a failed accounts read never hides usage')
  assertEqual(transport.requests.some((url) => url.startsWith('/llm-cli/usage.json')), true, 'usage is still fetched independently')
}

// ---------------------------------------------------------------------------
// 10. The summary view performs no account request or rendering.
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  const summary = await harness.render({ view: 'summary' })
  assertEqual(harness.requests.filter((url) => url.startsWith('/llm-cli/accounts')).length, 0,
    'the summary view starts no account probe')
  assertEqual(accountLists(harness, summary).length, 0, 'the summary view renders no account lists')
  assert(toHtml(summary).includes('Model routes served'), 'the summary copy is unchanged')
}

console.log('ok  accounts-host-client.test')
