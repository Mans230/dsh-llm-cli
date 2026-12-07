/**
 * WP30: standalone read wiring.
 *
 * The standalone page is the same `UsageExplorer` as the hosted dashboard, but
 * it owns its page state and must use the shared accounts hook instead of the
 * host-only link actions. This suite pins four things:
 *
 * - importing/booting the page (the server-rendered summary) issues no account
 *   request and embeds no account route, token or device instruction;
 * - mounting the component starts exactly one owner GET through `useAccounts`
 *   and hands its read state to the explorer;
 * - owner rows render under each CLI, while empty and failed reads keep honest
 *   standalone states;
 * - the existing `linksManagedOnHost` disclaimer stays about links only.
 *
 * A second real React 18 renderer proves the same consumer contract does not
 * depend on React 19 APIs.
 */
import { readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as React19 from 'react'
import * as jsx19 from 'react/jsx-runtime'
import { mount } from './_harness.mjs'
import { assert, assertEqual } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const requireFromTest = createRequire(import.meta.url)
const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'dashboard', 'optional-props.json'), 'utf8'),
)
const localInventory = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'public', 'inventory-local.json'), 'utf8'),
)
const emptyInventory = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'public', 'inventory-empty.json'), 'utf8'),
)
const usage = fixture.usage
const SECRET_TOKEN = fixture.accounts.actionToken
const LINK_COPY =
  'Provider links are managed in Host management on the CLI host; this standalone view shows usage and route status only.'
const count = (html, needle) => html.split(needle).length - 1

function evaluateCommonJs(code, requireImpl) {
  const module = { exports: {} }
  new Function('module', 'exports', 'require', code)(module, module.exports, requireImpl)
  return module.exports
}

const require19 = (id) => {
  if (id === 'react') return React19
  if (id === 'react/jsx-runtime') return jsx19
  if (id === 'react-dom') return requireFromTest('react-dom')
  if (id === 'react-dom/server') return requireFromTest('react-dom/server')
  throw new Error(`unexpected require: ${id}`)
}

const BUILD_OPTIONS = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  target: ['node20'],
  define: { 'process.env.NODE_ENV': '"production"' },
  write: false,
}

const entry = {
  contents: [
    "import * as React from 'react'",
    "import { renderToStaticMarkup } from 'react-dom/server'",
    "import { UsageExplorer } from './src/dashboard'",
    'export { React, renderToStaticMarkup, UsageExplorer }',
  ].join('\n'),
  resolveDir: root,
  loader: 'js',
}

// ---------------------------------------------------------------------------
// 1. Standalone source boundary.
// ---------------------------------------------------------------------------
const source = readFileSync(join(root, 'src', 'standalone.tsx'), 'utf8')
assert(
  /import\s*\{[^}]*\buseAccounts\b[^}]*\}\s*from\s*['"]\.\/accounts-ui['"]/.test(source),
  'standalone imports the shared useAccounts hook',
)
assertEqual((source.match(/\buseAccounts\s*\(/g) ?? []).length, 1, 'standalone calls the shared hook exactly once')
assert(/\baccounts\s*=\s*\{\s*accounts\s*\}/.test(source), 'the hook result is passed to the explorer as `accounts`')
assert(!/\bproviderAction\s*\(/.test(source.match(/<UsageExplorer[\s\S]*?\/>/)?.[0] ?? ''), 'account reads do not reuse the setup action channel')
for (const banned of ['localStorage', 'sessionStorage', 'document.cookie', 'x-llm-cli-accounts']) {
  assert(!source.includes(banned), `standalone never handles ${banned} itself`)
}
assert(!/accounts\.json/.test(source), 'the account route stays in the shared hook')
assert(!/accounts\s*\.\s*actionToken|accountToken/.test(source), 'standalone reads no account action token')
assertEqual(
  (source.match(/method\s*:\s*['"]POST['"]/g) ?? []).length,
  1,
  'the page has one POST, the existing setup action channel, and none for accounts',
)

// ---------------------------------------------------------------------------
// 2. Summary/boot HTML: no account request, route, token or device content.
// ---------------------------------------------------------------------------
const summaryMount = mount({
  providers: {
    grok: { bin: process.execPath, statusArgs: ['-e', 'process.exit(0)'], models: ['grok-4.7'] },
    opencode: false,
    codex: false,
  },
})
const htmlRoute = summaryMount.webRoutes.find((route) => route.path === '/llm-cli/usage')
assert(htmlRoute, 'the standalone usage route is registered')
const pageResponse = {
  status: null,
  body: '',
  headers: {},
  writeHead(status, headers) { this.status = status; this.headers = headers ?? {} },
  setHeader(name, value) { this.headers[name] = value },
  end(body) { this.body = String(body ?? '') },
}
await htmlRoute.handler(
  { url: '/llm-cli/usage?refresh=off', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
  pageResponse,
)
const bootHtml = pageResponse.body
assert(bootHtml.includes('CLI provider usage'), 'the server-rendered summary still renders')
assert(!bootHtml.includes('/llm-cli/accounts'), 'the summary embeds no account request')
assert(!bootHtml.includes('x-llm-cli-accounts'), 'the summary embeds no account action header')
assert(!bootHtml.includes(SECRET_TOKEN), 'the summary embeds no account token')
const bootPayload = bootHtml.match(/<script id="du-payload" type="application\/json">([\s\S]*?)<\/script>/)?.[1]
assert(bootPayload, 'the boot payload is embedded as data')
const bootData = JSON.parse(bootPayload)
assert(!('accounts' in bootData), 'the boot payload carries no account inventory')
assert(!('operations' in bootData), 'the boot payload carries no account operations or device codes')
rmSync(summaryMount.root, { recursive: true, force: true })

// ---------------------------------------------------------------------------
// 3. Mount the real standalone component against a deterministic hook runtime.
//
// The page is bundled with tiny React/JSX/renderer stubs so this suite can run
// its effects without a DOM or a scheduler. The shared `useAccounts` module is
// the real source; only the page's sibling `./dashboard` is a capture stub.
// ---------------------------------------------------------------------------
const reactStub = `
const runtime = () => globalThis.__wp30Runtime
export const useState = (...args) => runtime().useState(...args)
export const useEffect = (...args) => runtime().useEffect(...args)
export const useRef = (...args) => runtime().useRef(...args)
export const useCallback = (...args) => runtime().useCallback(...args)
export const useMemo = (...args) => runtime().useMemo(...args)
export const useId = () => 'wp30-id'
`
const jsxStub = `
export const Fragment = Symbol.for('wp30.fragment')
export function jsx(type, props) { return { type, props } }
export const jsxs = jsx
`
const dashboardStub = `
globalThis.__wp30Explorer = globalThis.__wp30Explorer || function UsageExplorer() {}
export const UsageExplorer = globalThis.__wp30Explorer
`

globalThis.document = {
  getElementById(id) {
    if (id === 'du-payload') return { textContent: JSON.stringify(usage) }
    return null
  },
  documentElement: { classList: { add() {} } },
  querySelector() { return null },
}
globalThis.location = { search: '', href: 'http://127.0.0.1/llm-cli/usage' }

const standaloneBundle = await build({
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  jsx: 'automatic',
  write: false,
  entryPoints: [join(root, 'src', 'standalone.tsx')],
  plugins: [
    {
      name: 'wp30-standalone-stubs',
      setup(builder) {
        builder.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'wp30-stub' }))
        builder.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx', namespace: 'wp30-stub' }))
        builder.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'dom', namespace: 'wp30-stub' }))
        builder.onResolve({ filter: /^\.\/dashboard$/ }, () => ({ path: 'dashboard', namespace: 'wp30-stub' }))
        builder.onLoad({ filter: /^react$/, namespace: 'wp30-stub' }, () => ({ contents: reactStub, loader: 'js' }))
        builder.onLoad({ filter: /^jsx$/, namespace: 'wp30-stub' }, () => ({ contents: jsxStub, loader: 'js' }))
        builder.onLoad({ filter: /^dom$/, namespace: 'wp30-stub' }, () => ({
          contents: 'export function createRoot() { throw new Error("mount not expected in this suite") }',
          loader: 'js',
        }))
        builder.onLoad({ filter: /^dashboard$/, namespace: 'wp30-stub' }, () => ({ contents: dashboardStub, loader: 'js' }))
      },
    },
  ],
})
const standaloneModule = await import(
  `data:text/javascript;base64,${Buffer.from(standaloneBundle.outputFiles[0].text).toString('base64')}`
)
assertEqual(typeof standaloneModule.Standalone, 'function', 'the page exposes a testable component')
assertEqual(typeof globalThis.__wp30Explorer, 'function', 'the explorer capture stub loaded')
assertEqual(standaloneModule.Standalone.name, 'Standalone', 'the exported component is the page body')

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
    useEffect(effect) { this.effects.push(effect) },
    useCallback(callback) { return callback },
    useMemo(factory) { return factory() },
    beginRender() { slot = 0; this.effects = [] },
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

function createFetch(accountsResponse) {
  const calls = []
  async function fetchImpl(url, init = {}) {
    calls.push({ url: String(url), init })
    if (String(url).startsWith('/llm-cli/setup.json')) return response(403, { error: 'owner only' })
    if (String(url).startsWith('/llm-cli/accounts.json')) return accountsResponse
    if (String(url).startsWith('/llm-cli/usage.json')) return response(200, usage)
    throw new Error(`unexpected fetch ${url}`)
  }
  return { calls, fetchImpl }
}

function findExplorer(node) {
  if (!node || typeof node !== 'object') return null
  if (node.type === globalThis.__wp30Explorer) return node
  const children = node.props?.children
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findExplorer(child)
      if (found) return found
    }
  } else {
    return findExplorer(children)
  }
  return null
}

async function renderStandalone(accountsResponse) {
  const runtime = createRuntime()
  globalThis.__wp30Runtime = runtime
  const { calls, fetchImpl } = createFetch(accountsResponse)
  globalThis.fetch = fetchImpl

  runtime.beginRender()
  standaloneModule.Standalone()
  const effects = runtime.effects.splice(0)
  assert(calls.length === 0, 'rendering the page body alone issues no request')
  const cleanup = runEffects(effects)
  await flush()
  await flush()

  runtime.beginRender()
  const tree = standaloneModule.Standalone()
  return { calls, cleanup, explorer: findExplorer(tree) }
}

// Owner read: one GET, passed straight through to the explorer.
const ready = await renderStandalone(response(200, localInventory))
assert(ready.explorer, 'the standalone body renders the shared explorer')
assertEqual(ready.explorer.props.accounts.status, 'ready', 'the hook read state reaches the explorer')
assertEqual(ready.explorer.props.accounts.data.revision, localInventory.revision, 'the owner inventory reaches the explorer')
assertEqual(ready.explorer.props.accounts.data.providers.length, 5, 'all provider groups reach the explorer')
assertEqual(ready.explorer.props.linksManagedOnHost, true, 'the standalone link disclaimer stays enabled')
assert(ready.explorer.props.accountsPlacement === undefined, 'standalone uses the default readiness placement')
const accountCalls = ready.calls.filter((call) => call.url.startsWith('/llm-cli/accounts.json'))
assertEqual(accountCalls.length, 1, 'mounting issues exactly one account request')
assertEqual(accountCalls[0].url, '/llm-cli/accounts.json', 'the hook uses the canonical owner route')
assertEqual(accountCalls[0].init.method, 'GET', 'the account request is a GET')
assertEqual(accountCalls[0].init.cache, 'no-store', 'the account request is not cached')
assertEqual(accountCalls[0].init.credentials, 'same-origin', 'the owner cookie is sent')
assert(!('x-llm-cli-accounts' in (accountCalls[0].init.headers ?? {})), 'reads never send the action token')
assertEqual(ready.calls.filter((call) => call.url.startsWith('/llm-cli/accounts.json') && call.init.method === 'POST').length, 0, 'the page never posts an account action')
ready.cleanup()

// Empty read: no false rows, and the explorer is told the inventory is empty.
const empty = await renderStandalone(response(200, emptyInventory))
assertEqual(empty.explorer.props.accounts.status, 'ready', 'an empty read is a ready state')
assertEqual(empty.explorer.props.accounts.data.providers.length, 0, 'an empty inventory stays empty')
empty.cleanup()

// Failed read: the error is local to the account channel; the page still renders.
const failed = await renderStandalone(response(503, {
  ok: false,
  code: 'UNAVAILABLE',
  error: { code: 'UNAVAILABLE', message: 'the accounts inventory is unavailable' },
}))
assertEqual(failed.explorer.props.accounts.status, 'error', 'a failed account read becomes an error state')
assertEqual(failed.explorer.props.accounts.data, null, 'a failed read never invents rows')
assertEqual(failed.explorer.props.accounts.error.code, 'UNAVAILABLE', 'the public error code reaches the explorer')
failed.cleanup()

// ---------------------------------------------------------------------------
// 4. Real React 19 and React 18 renders of the standalone consumer contract.
// ---------------------------------------------------------------------------
const hosted19 = await build({
  ...BUILD_OPTIONS,
  stdin: entry,
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server'],
})
const ui19 = evaluateCommonJs(hosted19.outputFiles[0].text, require19)
const render19 = (props) =>
  ui19.renderToStaticMarkup(ui19.React.createElement(ui19.UsageExplorer, props))
const standaloneAccounts = (state) => ({
  status: state.status,
  data: state.data,
  error: state.error ?? null,
  forbidden: state.status === 'forbidden',
})
const linkedUsage = {
  ...usage,
  routes: usage.routes.map((route, index) =>
    index === 0 ? { ...route, links: [{ id: 'fixture-link', label: 'Fixture link' }] } : route),
}

const ownerHtml = render19({ data: usage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: localInventory }), linksManagedOnHost: true })
assertEqual(count(ownerHtml, 'data-slot="accounts"'), 5, 'React 19 renders one account list under each CLI')
assertEqual(count(ownerHtml, 'data-slot="account-row"'), 5, 'React 19 renders every owner account')
assert(ownerHtml.includes('Work (fixture)'), 'React 19 renders the signed-in owner row')
assert(ownerHtml.includes('Install on host to manage Grok accounts.'), 'React 19 keeps the absent-CLI guidance')
assert(!ownerHtml.includes(SECRET_TOKEN), 'React 19 never renders an account token')
assert(!ownerHtml.includes('codex:fixture-work'), 'React 19 never renders an opaque account id')

const emptyHtml = render19({ data: usage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: emptyInventory }) })
assert(emptyHtml.includes('No accounts linked yet.'), 'React 19 shows the standalone empty state')
assertEqual(count(emptyHtml, 'data-slot="account-row"'), 0, 'the empty state has no rows')

const errorHtml = render19({
  data: usage,
  days: 7,
  accounts: standaloneAccounts({
    status: 'error',
    data: null,
    error: { code: 'TIMEOUT', message: 'the accounts inventory did not finish in time' },
  }),
})
assert(errorHtml.includes('Account status unavailable.'), 'React 19 shows the standalone error state')
assert(!errorHtml.includes('No accounts linked yet.'), 'a failed read is not shown as empty')

const linksHtml = render19({ data: linkedUsage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: localInventory }), linksManagedOnHost: true })
assert(linksHtml.includes(LINK_COPY), 'the link disclaimer remains link-only copy')
const linksOffHtml = render19({ data: linkedUsage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: localInventory }) })
assert(!linksOffHtml.includes(LINK_COPY), 'the link disclaimer is opt-in, not an account banner')
const noLinksHtml = render19({ data: usage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: localInventory }), linksManagedOnHost: true })
assert(!noLinksHtml.includes(LINK_COPY), 'the link disclaimer only appears when a link exists')

// React 18: the same component, fixtures and copy, without React 19 internals.
const react18 = requireFromTest.resolve('react18')
const react18Jsx = requireFromTest.resolve('react18/jsx-runtime')
const reactDom18 = requireFromTest.resolve('react-dom18')
const reactDom18Server = requireFromTest.resolve('react-dom18/server')
const bundled18 = await build({
  ...BUILD_OPTIONS,
  stdin: entry,
  plugins: [
    {
      name: 'wp30-react18-runtime',
      setup(builder) {
        builder.onResolve({ filter: /^react$/ }, () => ({ path: react18 }))
        builder.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: react18Jsx }))
        builder.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDom18 }))
        builder.onResolve({ filter: /^react-dom\/server$/ }, () => ({ path: reactDom18Server }))
      },
    },
  ],
})
const ui18 = evaluateCommonJs(bundled18.outputFiles[0].text, (id) => {
  if (id === 'react' || id.startsWith('react-dom')) {
    throw new Error(`the React 18 bundle reached for ${id}`)
  }
  return requireFromTest(id)
})
assertEqual(ui18.React.version.split('.')[0], '18', 'the second renderer is React 18')
const render18 = (props) =>
  ui18.renderToStaticMarkup(ui18.React.createElement(ui18.UsageExplorer, props))

const owner18 = render18({ data: usage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: localInventory }), linksManagedOnHost: true })
assertEqual(count(owner18, 'data-slot="accounts"'), 5, 'React 18 renders one account list under each CLI')
assertEqual(count(owner18, 'data-slot="account-row"'), 5, 'React 18 renders every owner account')
assert(owner18.includes('Work (fixture)') && owner18.includes('Install on host to manage Grok accounts.'), 'React 18 keeps owner and absent-CLI copy')
assert(!owner18.includes(SECRET_TOKEN), 'React 18 never renders an account token')

const empty18 = render18({ data: usage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: emptyInventory }) })
assert(empty18.includes('No accounts linked yet.'), 'React 18 shows the standalone empty state')
const error18 = render18({
  data: usage,
  days: 7,
  accounts: standaloneAccounts({
    status: 'error',
    data: null,
    error: { code: 'UNAVAILABLE', message: 'the accounts inventory is unavailable' },
  }),
})
assert(error18.includes('Account status unavailable.'), 'React 18 shows the standalone error state')
const links18 = render18({ data: linkedUsage, days: 7, accounts: standaloneAccounts({ status: 'ready', data: localInventory }), linksManagedOnHost: true })
assert(links18.includes(LINK_COPY), 'React 18 keeps the link-only disclaimer')

console.log('ok  accounts-standalone.test')
