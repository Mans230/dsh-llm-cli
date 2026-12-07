/**
 * WP27: bundle export seam contract.
 *
 * The hosted dashboard bundle is consumed by the shell's React runtime, so it
 * must:
 *   - export `UsageExplorer` plus the shared accounts seam
 *     (`AccountList`, `useAccounts`);
 *   - keep `react`/`react-dom` external so the same bundle runs on React 18 and
 *     React 19 without embedding a second React copy;
 *   - produce generated `client.js` that parses and registers the plugin module
 *     under either runtime;
 *   - leave `dist/standalone.js` self-contained (React bundled, no external
 *     `require`) because standalone has no shell runtime to borrow.
 *
 * Everything is built in memory: this suite must not rewrite the tracked
 * `client.js`/`dist/*` artifacts (WP57 owns final generation).
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import * as React19 from 'react'
import * as jsx19 from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  HOSTED_EXTERNALS,
  buildHostedBundle,
  buildStandaloneBundle,
  renderClientSource,
} from '../scripts/build.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const requireFromTest = createRequire(import.meta.url)
const inventory = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'public', 'inventory-local.json'), 'utf8'),
)

/** Evaluate a CommonJS bundle against an explicit `require` implementation. */
function evaluateCommonJs(code, requireImpl) {
  const module = { exports: {} }
  // A fresh function scope keeps each runtime evaluation isolated.
  new Function('module', 'exports', 'require', code)(module, module.exports, requireImpl)
  return module.exports
}

function require19(id) {
  if (id === 'react') return React19
  if (id === 'react/jsx-runtime') return jsx19
  if (id === 'react-dom') return requireFromTest('react-dom')
  throw new Error(`unexpected hosted require: ${id}`)
}

// ---------------------------------------------------------------------------
// 1. Hosted build: React stays external, and the seam is exported.
// ---------------------------------------------------------------------------
assertEqual(HOSTED_EXTERNALS, ['react', 'react-dom'], 'the hosted build keeps React external')

const hosted = await buildHostedBundle()
assert(hosted.length > 10_000, 'the hosted bundle is a real bundle')
assertMatch(hosted, /require\(["']react["']\)/, 'the hosted bundle requires the shell React')
assert(
  !/react\.production|react\.development|react-dom\/client/.test(hosted),
  'the hosted bundle embeds no React or renderer implementation',
)
const REACT_INTERNALS = [
  '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE',
  '__CLIENT_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED',
  '__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED',
  '__DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE',
]
assert(
  REACT_INTERNALS.every((marker) => !hosted.includes(marker)),
  'the hosted bundle embeds no React internals',
)

const hosted19 = evaluateCommonJs(hosted, require19)
assertEqual(typeof hosted19.UsageExplorer, 'function', 'UsageExplorer is exported from the bundle')
assertEqual(typeof hosted19.AccountList, 'function', 'AccountList is exported from the bundle')
assertEqual(typeof hosted19.useAccounts, 'function', 'useAccounts is exported from the bundle')

// React 19 can render the exported list against the frozen public inventory.
const markup = renderToStaticMarkup(React19.createElement(hosted19.AccountList, { inventory }))
assertMatch(markup, /du-accounts/, 'the exported AccountList renders through React 19')
assert(markup.includes('du-account-row'), 'the exported list renders real account rows')

// ---------------------------------------------------------------------------
// 2. React 18 external runtime. Build a self-contained React 18 + JSX runtime
// (the npm alias layout shares one bare `react` specifier) and evaluate the
// same hosted bundle against it. Nothing from React 19 may leak in.
// ---------------------------------------------------------------------------
const react18Entry = requireFromTest.resolve('react18')
const react18Jsx = requireFromTest.resolve('react18/jsx-runtime')
const react18Bundle = await build({
  stdin: {
    contents: "import * as React from 'react18'\nimport * as jsx from 'react18/jsx-runtime'\nexport { React, jsx }",
    resolveDir: root,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: ['node20'],
  write: false,
  plugins: [
    {
      name: 'wp27-single-react18-copy',
      setup(builder) {
        builder.onResolve({ filter: /^react$/ }, () => ({ path: react18Entry }))
        builder.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: react18Jsx }))
      },
    },
  ],
})
const runtime18 = evaluateCommonJs(react18Bundle.outputFiles[0].text, (id) => {
  throw new Error(`React 18 runtime bundle reached for ${id}`)
})
assertEqual(runtime18.React.version.split('.')[0], '18', 'the test runtime is React 18')

// Recharts imports `react-dom` at module scope, but the account list never
// renders a chart. A property stub is enough for the React 18 load check and
// keeps the test from mixing a React 19 renderer with the React 18 runtime.
const rendererStub18 = new Proxy({}, { get: () => () => undefined })
const hosted18 = evaluateCommonJs(hosted, (id) => {
  if (id === 'react') return runtime18.React
  if (id === 'react/jsx-runtime') return runtime18.jsx
  if (id === 'react-dom') return rendererStub18
  throw new Error(`unexpected hosted require: ${id}`)
})
assertEqual(typeof hosted18.UsageExplorer, 'function', 'UsageExplorer loads under React 18')
assertEqual(typeof hosted18.AccountList, 'function', 'AccountList loads under React 18')
assertEqual(typeof hosted18.useAccounts, 'function', 'useAccounts loads under React 18')
const element18 = runtime18.React.createElement(hosted18.AccountList, { inventory })
assertEqual(element18.type, hosted18.AccountList, 'React 18 accepts the exported list component')

// ---------------------------------------------------------------------------
// 3. Generated client source: binds all three exports into the host factory
// scope, parses, and registers the plugin under both runtimes.
// ---------------------------------------------------------------------------
const clientSource = renderClientSource({ hosted, styles: '' })
assertMatch(
  clientSource,
  /const \{ UsageExplorer, AccountList, useAccounts \} = \(\(\)=>\{/,
  'generated client binds the full dashboard seam',
)
assert(!clientSource.includes('/* DASHBOARD_STYLES */'), 'unreplaced style placeholder never ships')
assert(clientSource.includes('const dashboardStyles = "";'), 'styles are injected into the generated client')
new Function(clientSource) // parse-only: must be valid JavaScript

function loadClient(reactRequire) {
  const previous = globalThis.window
  const previousLoaded = globalThis.__wp27Loaded
  globalThis.window = {
    __ModuleLoader__: { load: (value) => { globalThis.__wp27Loaded = value } },
  }
  try {
    new Function(clientSource)()
    const loaded = globalThis.__wp27Loaded
    assert(typeof loaded?.factory === 'function', 'client.js registers a module factory')
    const exports = loaded.factory(reactRequire)
    return { loaded, exports }
  } finally {
    globalThis.window = previous
    globalThis.__wp27Loaded = previousLoaded
  }
}

const client19 = loadClient(require19)
assert(typeof client19.exports.apply === 'function', 'the generated client applies under React 19')
const client18 = loadClient((id) => {
  if (id === 'react') return runtime18.React
  if (id === 'react/jsx-runtime') return runtime18.jsx
  if (id === 'react-dom') return rendererStub18
  throw new Error(`unexpected client require: ${id}`)
})
assert(typeof client18.exports.apply === 'function', 'the generated client applies under React 18')

// ---------------------------------------------------------------------------
// 4. Standalone: self-contained React, no external require, still the explorer.
// ---------------------------------------------------------------------------
const standalone = await buildStandaloneBundle()
assert(standalone.length > 100_000, 'the standalone bundle is a real bundle')
new Function(standalone) // parse-only: must be valid JavaScript
assert(
  !/require\(["']react(?:-dom)?(?:\/jsx-runtime)?["']\)/.test(standalone),
  'standalone leaves no external React require',
)
assert(
  REACT_INTERNALS.some((marker) => standalone.includes(marker)),
  'standalone embeds its own React runtime',
)
assert(standalone.includes('du-explorer'), 'standalone still bundles the usage explorer')

console.log('ok  accounts-build-contract.test')
