/**
 * WP28: dashboard read placement.
 *
 * The explorer keeps its existing readiness section and usage view unchanged
 * when no account props are supplied. When the caller supplies the shared
 * accounts inventory (or the `useAccounts` read result), owner accounts render
 * as one compact list under each CLI header. A second, action-bearing list is
 * never invented: `accountsPlacement="external"` leaves all account rendering
 * to the caller.
 *
 * Evidence:
 *   - `src/accounts-ui/index.ts` is an additive barrel exporting the frozen
 *     AccountRow/AccountList/useAccounts seam and public types;
 *   - the optional-props fixture renders through real React 19 and React 18
 *     server renderers;
 *   - loading/forbidden/error states and last-good rows stay honest;
 *   - a fixture action token is never stored or rendered.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as React19 from 'react'
import * as jsx19 from 'react/jsx-runtime'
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
const accounts = fixture.accounts
const SECRET_TOKEN = accounts.actionToken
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
// 1. Additive accounts seam.
// ---------------------------------------------------------------------------
const indexSource = readFileSync(join(root, 'src', 'accounts-ui', 'index.ts'), 'utf8')
const imports = [...indexSource.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
for (const specifier of imports) {
  assert(
    new Set(['./account-row', './account-list', './use-accounts', './types']).has(specifier),
    `the accounts seam re-exports only browser-safe siblings (saw ${specifier})`,
  )
}
assert(!/from\s+['"]node:/.test(indexSource), 'the accounts seam imports no Node module')
assert(!/\b(?:localStorage|sessionStorage|document\.cookie|actionToken)\b/.test(indexSource), 'the seam stores no token or browser state')

const indexBundle = await build({
  ...BUILD_OPTIONS,
  stdin: {
    contents: "export * from './src/accounts-ui/index.ts'",
    resolveDir: root,
    loader: 'js',
  },
  external: ['react', 'react/jsx-runtime'],
})
const seam = evaluateCommonJs(indexBundle.outputFiles[0].text, require19)
for (const name of [
  'AccountRow',
  'AccountList',
  'useAccounts',
  'PROVIDER_LABELS',
  'ACCOUNT_STATUS_COPY',
  'isAccountReadOnly',
  'accountsInventoryUrl',
  'ACCOUNTS_INVENTORY_PATH',
  'ACCOUNTS_POLL_MS',
  'PROVIDER_IDS',
  'ACCOUNT_STATUSES',
]) {
  assert(name in seam, `the accounts seam exports ${name}`)
}
assertEqual(seam.ACCOUNTS_INVENTORY_PATH, '/llm-cli/accounts.json', 'the seam exposes the canonical read route')
assertEqual(typeof seam.AccountList, 'function', 'AccountList is a component')
assertEqual(typeof seam.useAccounts, 'function', 'useAccounts is a hook')

// ---------------------------------------------------------------------------
// 2. Dashboard source boundary: no probes, no storage, no token handling.
// ---------------------------------------------------------------------------
const dashboardSource = readFileSync(join(root, 'src', 'dashboard.tsx'), 'utf8')
for (const banned of [
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'document.cookie',
  'actionToken',
  '/llm-cli/accounts',
]) {
  assert(!dashboardSource.includes(banned), `the dashboard placement never handles ${banned}`)
}
assert(!/\buseAccounts\s*\(/.test(dashboardSource), 'the explorer never starts an account probe itself')
assert(!/\bfetch\s*\(/.test(dashboardSource), 'the explorer keeps all account reads in the shared hook')

// ---------------------------------------------------------------------------
// 3. React 19 static render.
// ---------------------------------------------------------------------------
const hosted19 = await build({
  ...BUILD_OPTIONS,
  stdin: entry,
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server'],
})
const ui19 = evaluateCommonJs(hosted19.outputFiles[0].text, require19)
const render19 = (props) =>
  ui19.renderToStaticMarkup(ui19.React.createElement(ui19.UsageExplorer, props))

// Existing usage view: absent account props add no account UI at all.
const absent = render19({ data: usage, days: 7 })
assert(absent.includes('aria-label="Provider status"'), 'the readiness region keeps its name')
assert(absent.includes('Recorded tokens'), 'the usage summary still renders')
assertEqual(count(absent, 'data-slot="accounts"'), 0, 'absent accounts render no account list')
assert(!absent.includes('No accounts linked yet'), 'absent accounts invent no empty state')
assert(!absent.includes('data-accounts-placement'), 'absent accounts add no placement marker')

// Readiness placement: one compact list under each CLI, sharing the row/list.
const readiness = render19({ data: usage, days: 7, accounts })
assert(readiness.includes('data-accounts-placement="readiness"'), 'the default placement is readiness')
assertEqual(count(readiness, 'data-slot="accounts"'), 5, 'each CLI carries exactly one account list')
assertEqual(count(readiness, 'data-slot="account-row"'), 2, 'only real accounts become rows')
assert(readiness.includes('Dashboard Work'), 'a codex account renders under its CLI')
assert(readiness.includes('Dashboard Review'), 'an OpenCode account renders under its CLI')
assert(readiness.includes('Install on host to manage Grok accounts.'), 'a missing CLI keeps the install guidance')
assert(readiness.includes('No accounts linked'), 'an installed empty provider keeps its empty state')
assert(
  readiness.indexOf('Dashboard Work') > readiness.indexOf('aria-label="Provider status"') &&
    readiness.indexOf('Dashboard Work') < readiness.indexOf('du-filterbar'),
  'account rows render inside the readiness region, not as a second global list',
)
assert(!readiness.includes(SECRET_TOKEN), 'the fixture action token never reaches the DOM')
assert(!readiness.includes('codex:dashboard-work'), 'opaque ids never become row labels')

// External placement: hosted management owns the lists, so the explorer adds none.
const external = render19({ data: usage, days: 7, accounts, accountsPlacement: 'external' })
assert(external.includes('data-accounts-placement="external"'), 'external placement is explicit')
assertEqual(count(external, 'data-slot="accounts"'), 0, 'external placement renders no duplicate account list')
assert(!external.includes('Dashboard Work'), 'external placement renders no account rows')
assert(external.includes('aria-label="Provider status"'), 'external placement keeps the readiness section')

// Caller action slots remain the single extension point for the mutation wave.
const withActions = render19({
  data: usage,
  days: 7,
  accounts,
  accountActions: (account) =>
    React19.createElement('button', { 'data-test': 'dashboard-account-action' }, `Manage ${account.label}`),
  onAccountAction: () => { throw new Error('read-only placement must not invoke an action') },
})
assertEqual(count(withActions, 'data-test="dashboard-account-action"'), 2, 'caller actions stay inside account rows')
assert(withActions.includes('Manage Dashboard Work'), 'the action slot receives the row context')
assertEqual(count(readiness, 'data-test="dashboard-account-action"'), 0, 'no controls appear without a caller slot')

// Hook result shape: loading, forbidden and error stay honest without hiding usage.
const loading = render19({
  data: usage,
  days: 7,
  accounts: { status: 'loading', data: null, error: null },
})
assert(loading.includes('Loading accounts'), 'a pending read shows one loading state')
assertEqual(count(loading, 'data-slot="accounts"'), 0, 'loading does not invent empty lists')
assert(loading.includes('Recorded tokens'), 'a pending account read never hides usage')

const forbidden = render19({
  data: usage,
  days: 7,
  accounts: { status: 'forbidden', data: localInventory, error: { code: 'FORBIDDEN', message: 'owner access is required' }, forbidden: true },
})
assertEqual(count(forbidden, 'data-slot="account-row"'), 5, 'a refused reader keeps last-good rows')
assert(forbidden.includes('Read-only view'), 'a refused reader gets the read-only account banner')
assert(forbidden.includes('Recorded tokens'), 'a refused accounts channel never hides usage')

const failed = render19({
  data: usage,
  days: 7,
  accounts: { status: 'error', data: null, error: { code: 'TIMEOUT', message: 'the accounts inventory did not finish in time' } },
})
assert(failed.includes('Account status unavailable'), 'a failed read is labelled honestly')
assert(!failed.includes('No accounts linked yet'), 'a failed read is not shown as an empty inventory')
assert(failed.includes('Recorded tokens'), 'a failed account read never hides usage')

const empty = render19({ data: usage, days: 7, accounts: emptyInventory })
assert(empty.includes('No accounts linked yet'), 'an empty inventory keeps a useful empty state')
assertEqual(count(empty, 'data-slot="accounts"'), 0, 'an empty inventory has no provider groups')

// ---------------------------------------------------------------------------
// 4. Real React 18 server render of the same optional props.
// ---------------------------------------------------------------------------
const react18 = requireFromTest.resolve('react18')
const react18Jsx = requireFromTest.resolve('react18/jsx-runtime')
const reactDom18 = requireFromTest.resolve('react-dom18')
const reactDom18Server = requireFromTest.resolve('react-dom18/server')
const bundled18 = await build({
  ...BUILD_OPTIONS,
  stdin: entry,
  plugins: [
    {
      name: 'wp28-react18-runtime',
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

const absent18 = render18({ data: usage, days: 7 })
assert(absent18.includes('aria-label="Provider status"'), 'React 18 keeps the readiness region')
assertEqual(count(absent18, 'data-slot="accounts"'), 0, 'React 18 absent accounts add no list')

const readiness18 = render18({ data: usage, days: 7, accounts })
assertEqual(count(readiness18, 'data-slot="accounts"'), 5, 'React 18 renders one list per CLI')
assertEqual(count(readiness18, 'data-slot="account-row"'), 2, 'React 18 renders the real account rows')
assert(readiness18.includes('Dashboard Work') && readiness18.includes('Install on host to manage Grok accounts.'), 'React 18 keeps row and absent-CLI copy')
assert(!readiness18.includes(SECRET_TOKEN), 'React 18 never renders the fixture token')

const external18 = render18({ data: usage, days: 7, accounts, accountsPlacement: 'external' })
assertEqual(count(external18, 'data-slot="accounts"'), 0, 'React 18 external placement avoids duplicate lists')

console.log('ok  accounts-dashboard.test')
