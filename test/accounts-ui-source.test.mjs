/**
 * WP25: shared read-only account row/list.
 *
 * Two layers:
 *   1. static source checks keep the components browser-only (no Node/server
 *      imports, no storage, no HTML injection) and pin the stable slot names;
 *   2. a real static render harness bundles the TSX with esbuild and renders it
 *      through react-dom/server. The cases follow C.2: unknown, limited,
 *      missing CLI, read-only, empty, grouping, scope copy and opaque ids.
 */
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const sourceDir = join(root, 'src', 'accounts-ui')
const fixtureDir = join(here, 'fixtures', 'accounts', 'public')

const rowSource = readFileSync(join(sourceDir, 'account-row.tsx'), 'utf8')
const listSource = readFileSync(join(sourceDir, 'account-list.tsx'), 'utf8')

const readFixture = (name) => JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'))
const local = readFixture('inventory-local.json')
const remote = readFixture('inventory-remote.json')
const degraded = readFixture('inventory-degraded.json')
const empty = readFixture('inventory-empty.json')

// ---------------------------------------------------------------------------
// 1. Static source boundary and stable structure.
// ---------------------------------------------------------------------------
const SOURCES = { 'account-row.tsx': rowSource, 'account-list.tsx': listSource }
const ALLOWED_IMPORTS = new Set(['react', '../ui/utils', './types', './account-row'])

for (const [name, source] of Object.entries(SOURCES)) {
  const imports = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
  for (const specifier of imports) {
    assert(ALLOWED_IMPORTS.has(specifier), `${name} only imports browser-safe modules (saw ${specifier})`)
  }
  assert(!/from\s+['"]node:/.test(source), `${name} imports no node: built-in`)
  assert(!/\brequire\s*\(/.test(source), `${name} never uses require()`)
  assert(!/\bprocess\s*\./.test(source), `${name} never reads process state`)
  assert(!/\bdangerouslySetInnerHTML\b/.test(source), `${name} never injects raw HTML`)
  assert(!/\b(?:localStorage|sessionStorage)\b/.test(source), `${name} never persists browser state`)
  assert(!/https?:\/\//.test(source), `${name} introduces no URLs`)
  assert(!/from\s+['"](?:react-dom|react-dom\/server|react18)['"]/.test(source), `${name} is not renderer-bound`)
}

for (const slot of [
  'account-row',
  'account-status-icon',
  'account-body',
  'account-badges',
  'account-actions',
  'account-quota',
]) {
  assert(rowSource.includes(`data-slot="${slot}"`), `account-row keeps the stable ${slot} slot`)
}
for (const slot of ['account-list', 'account-provider', 'accounts-empty']) {
  assert(listSource.includes(`data-slot="${slot}"`), `account-list keeps the stable ${slot} slot`)
}

// ---------------------------------------------------------------------------
// 2. Static render harness.
// ---------------------------------------------------------------------------
const entryPath = join(here, `.accounts-ui-entry-${process.pid}.mjs`)
const bundled = await build({
  absWorkingDir: root,
  bundle: true,
  entryPoints: [],
  external: ['react', 'react/jsx-runtime'],
  format: 'esm',
  jsx: 'automatic',
  logLevel: 'silent',
  platform: 'node',
  stdin: {
    contents: [
      "export { AccountRow } from './src/accounts-ui/account-row.tsx'",
      "export { AccountList } from './src/accounts-ui/account-list.tsx'",
    ].join('\n'),
    loader: 'js',
    resolveDir: root,
    sourcefile: 'accounts-ui-entry.js',
  },
  target: 'es2022',
  write: false,
})
writeFileSync(entryPath, bundled.outputFiles[0].text)

let ui
try {
  ui = await import(pathToFileURL(entryPath).href)
} finally {
  try {
    unlinkSync(entryPath)
  } catch {
    // The temp file is best-effort cleanup; the assertions below still run.
  }
}

const render = (component, props) => renderToStaticMarkup(React.createElement(component, props))
const count = (html, needle) => html.split(needle).length - 1

function rowHtml(html, label) {
  // Rows contain a nested quota <ul>/<li>, so a lazy `</li>` regex would stop
  // early. Split at row starts instead; each chunk ends where the next row
  // begins (the final chunk is the only one with trailing list/section tags).
  const starts = [...html.matchAll(/<li[^>]*data-slot="account-row"/g)].map((match) => match.index)
  const rows = starts.map((start, index) => html.slice(start, starts[index + 1] ?? html.length))
  const row = rows.find((entry) => entry.includes(label))
  assert(row, `a row renders for "${label}"`)
  return row
}

function providerHtml(html, provider) {
  const marker = `data-slot="account-provider" data-provider="${provider}"`
  const markerAt = html.indexOf(marker)
  assert(markerAt >= 0, `a provider group renders for ${provider}`)
  const start = html.lastIndexOf('<section', markerAt)
  const end = html.indexOf('</section>', markerAt)
  assert(start >= 0 && end > markerAt, `the ${provider} provider group is complete`)
  return html.slice(start, end + '</section>'.length)
}

// --- 2a. Local inventory: grouping, row count and stable slots.
const localHtml = render(ui.AccountList, { inventory: local })
assertEqual(count(localHtml, 'data-slot="account-provider"'), 5, 'every provider gets one group')
assertEqual(count(localHtml, 'data-slot="account-row"'), 5, 'only real accounts become rows')
for (const slot of ['account-status-icon', 'account-badges', 'account-actions', 'account-quota']) {
  assertEqual(count(localHtml, `data-slot="${slot}"`), 5, `every row has exactly one ${slot} slot`)
}
assertMatch(localHtml, /aria-labelledby="accounts-codex[^"]*"/, 'provider groups are labelled')
assert(localHtml.includes('data-tone="positive"'), 'signed-in status carries a non-colour tone marker')
assert(localHtml.includes('role="list"'), 'the account list exposes list semantics')

const work = rowHtml(localHtml, 'Work (fixture)')
assert(work.includes('Signed in'), 'signed-in rows say so')
assert(work.includes('owner@example.invalid'), 'local rows may show the host-only identity')
assert(work.includes('Fixture Workspace'), 'local rows may show the workspace')
assert(work.includes('Selected for new sessions'), 'selected spawn accounts explain their scope')
assert(work.includes('Existing conversations keep their current account'), 'spawn scope copy warns existing sessions')
assert(work.includes('42% used'), 'quota limits show the reported percentage')

const limited = rowHtml(localHtml, 'Personal (fixture)')
assert(limited.includes('Rate limited'), 'limited rows use the limited copy')
assert(!limited.includes('Signed out'), 'limited is not signed out')
assert(limited.includes('Resets'), 'limited rows show only the reported reset')
assert(limited.includes('100% used'), 'an exhausted quota is reported as 100%, not hidden')

const readOnly = rowHtml(localHtml, 'Inherited key (fixture)')
assert(readOnly.includes('API key configured'), 'API-key rows use the configured copy')
assert(!readOnly.includes('Signed in'), 'an API key is not called signed in')
assert(readOnly.includes('Read-only'), 'read-only rows are labelled')
assert(readOnly.includes('Managed by the host CLI'), 'the read-only reason is shown')
assert(readOnly.includes('Showing saved status'), 'stale rows keep their saved-status marker')

const unknown = rowHtml(localHtml, 'Review credential (fixture)')
assert(unknown.includes('Status unknown'), 'unknown rows say the status is unknown')
assert(!unknown.includes('Signed in'), 'unknown never becomes signed in')
assert(unknown.includes('Re-check on the host'), 'unknown rows carry a repair hint')
assert(localHtml.includes('Active credential state is unconfirmed'), 'provider notes are shown')

const nextUp = rowHtml(localHtml, 'Pool entry (fixture)')
assert(nextUp.includes('Next up'), 'Hermes next-up rows are marked')
assert(nextUp.includes('pool strategy'), 'next-up rows explain the pool is not a pin')

// Missing CLI and an empty provider group stay distinct.
const grok = providerHtml(localHtml, 'grok')
assert(grok.includes('Install on host'), 'a missing CLI says to install it on the host')
assert(!grok.includes('data-slot="account-row"'), 'a missing CLI emits no empty rows')
const omp = providerHtml(localHtml, 'omp')
assert(omp.includes('No accounts linked'), 'an installed empty provider says no accounts are linked')

// Opaque ids, bindings, link ids and secrets never become visible labels.
for (const opaque of [
  'codex:fixture-work',
  'codex:fixture-limited',
  'codex:fixture-read-only',
  'opencode:fixture-review',
  'hermes:fixture-next-up',
  'codexHome',
  'opencodeCredential',
  'hermesCredential',
  'codex-plan',
]) {
  assert(!localHtml.includes(opaque), `the DOM never labels a row with ${opaque}`)
}
for (const secretOrPath of ['auth.json', 'sk-', 'Bearer ', 'eyJ', 'C:\\', '/home/', '\\\\']) {
  assert(!localHtml.includes(secretOrPath), `the DOM contains no path or secret marker ${secretOrPath}`)
}

// Pending operations belong to WP54, not the row/list.
assert(!localHtml.includes('WXYZ-1234'), 'the list never renders a pending device code')
assert(!localHtml.includes('github.com/login/device'), 'the list never renders a pending URL')
assert(!localHtml.includes('Approve the fixture sign-in'), 'the list never renders pending instructions')

// --- 2b. Remote inventory omits identity and pending instructions.
const remoteHtml = render(ui.AccountList, { inventory: remote })
assert(remoteHtml.includes('Remote view'), 'remote readers get a read-only view label')
assert(!remoteHtml.includes('owner@example.invalid'), 'remote rows omit identity')
assert(!remoteHtml.includes('WXYZ-1234'), 'remote rows omit pending codes')
assertEqual(count(remoteHtml, 'data-slot="account-row"'), 2, 'remote rows still render')

// --- 2c. Degraded registry and saved provider status.
const degradedHtml = render(ui.AccountList, { inventory: degraded })
assert(degradedHtml.includes('registry needs repair'), 'a degraded registry gets a banner')
assert(degradedHtml.includes('Showing saved status'), 'a failed probe keeps the saved-status copy')
assert(
  degradedHtml.includes('The saved status is shown because the probe did not finish.'),
  'the provider error is surfaced',
)
assertEqual(count(degradedHtml, 'data-slot="account-row"'), 1, 'saved rows remain visible')

// --- 2d. No providers.
const emptyHtml = render(ui.AccountList, { inventory: empty })
assertEqual(count(emptyHtml, 'data-slot="account-provider"'), 0, 'an empty inventory has no groups')
assert(emptyHtml.includes('No accounts linked yet'), 'an empty inventory has an empty state')

// --- 2e. Optional caller props and stable slot placement.
const customHtml = render(ui.AccountList, {
  inventory: local,
  providers: ['codex'],
  className: 'caller-class',
  showIdentity: false,
  badgeSlot: (account) => React.createElement('span', { 'data-test': 'caller-badge' }, `badge:${account.label}`),
  actionSlot: (account) =>
    React.createElement('button', { 'data-test': 'caller-action', type: 'button' }, `Manage ${account.label}`),
  quotaSlot: () => React.createElement('span', { 'data-test': 'caller-quota' }, 'Custom quota'),
})
assert(customHtml.includes('caller-class'), 'the caller class is applied')
assertEqual(count(customHtml, 'data-slot="account-provider"'), 1, 'the provider filter narrows the list')
assertEqual(count(customHtml, 'data-test="caller-badge"'), 3, 'the caller badge slot repeats per row')
assertEqual(count(customHtml, 'data-test="caller-action"'), 3, 'the caller action slot repeats per row')
assertEqual(count(customHtml, 'data-test="caller-quota"'), 3, 'the caller quota slot repeats per row')
assert(!customHtml.includes('owner@example.invalid'), 'showIdentity={false} hides identity')
assert(!customHtml.includes('42% used'), 'a caller quota slot replaces the default quota summary')
assert(customHtml.includes('Manage Work (fixture)'), 'caller actions stay inside each row context')

// --- 2f. Status matrix and scope copy on a bare row.
const base = {
  id: 'codex:test-row',
  provider: 'codex',
  label: 'Test row',
  linkIds: [],
  authType: 'oauth',
  status: 'signed-in',
  bindingKind: 'codexHome',
  activeScope: 'spawn',
  selected: false,
  activeKnown: false,
  nextUp: false,
  inUseBySessions: 0,
  checkedAt: 1765017595000,
  stale: false,
  actions: {
    add: true,
    use: true,
    remove: true,
    reAuth: true,
    deleteData: true,
    rename: true,
  },
}

const STATUS_COPY = {
  'signed-in': 'Signed in',
  limited: 'Rate limited',
  'signed-out': 'Signed out',
  expired: 'Re-authentication needed',
  'api-key': 'API key configured',
  unreadable: 'Status unreadable',
  'policy-blocked': 'Blocked by policy',
  unknown: 'Status unknown',
}
for (const [status, copy] of Object.entries(STATUS_COPY)) {
  const html = render(ui.AccountRow, { account: { ...base, status } })
  assert(html.includes(copy), `status ${status} renders "${copy}"`)
  assert(html.includes('data-slot="account-status-icon"'), `status ${status} keeps the fixed icon slot`)
}
assert(
  render(ui.AccountRow, { account: { ...base, status: 'limited' } }).includes('data-tone="warning"'),
  'limited uses the warning tone',
)
assert(
  render(ui.AccountRow, { account: { ...base, status: 'policy-blocked' } }).includes('data-tone="danger"'),
  'policy-blocked uses the danger tone',
)
assert(
  render(ui.AccountRow, { account: { ...base, status: 'unknown' } }).includes('data-tone="muted"'),
  'unknown uses the muted tone',
)

const opencodeActive = render(ui.AccountRow, {
  account: {
    ...base,
    provider: 'opencode',
    status: 'signed-in',
    activeScope: 'profile-global',
    selected: true,
    activeKnown: true,
    active: true,
  },
})
assert(opencodeActive.includes('Active for this profile'), 'confirmed OpenCode activation is stated')
assert(opencodeActive.includes('new conversation'), 'a profile-global switch warns about a new conversation')

const opencodeUnknown = render(ui.AccountRow, {
  account: {
    ...base,
    provider: 'opencode',
    activeScope: 'profile-global',
    selected: true,
    activeKnown: false,
  },
})
assert(opencodeUnknown.includes('Selected; active status unconfirmed'), 'OpenCode never guesses activation')
assert(!opencodeUnknown.includes('Active for this profile'), 'unconfirmed activation is not called active')

const ompRow = render(ui.AccountRow, {
  account: { ...base, provider: 'omp', activeScope: 'profile-global', selected: true },
})
assert(ompRow.includes('OMP chooses within this profile'), 'OMP explains profile-level selection')
assert(!ompRow.includes('Selected for new sessions'), 'an OMP first-row default is not a user pin')

const inUse = render(ui.AccountRow, { account: { ...base, inUseBySessions: 2 } })
assert(inUse.includes('In use by 2 sessions'), 'active process use is shown separately')
assert(!inUse.includes('Active account'), 'the row never claims a global active account')

// --- 2g. Quota is honest when unavailable.
const quotaUnknown = render(ui.AccountRow, {
  account: {
    ...base,
    status: 'limited',
    quota: {
      checkedAt: null,
      stale: true,
      limits: [],
      error: { code: 'TIMEOUT', message: 'Quota probe timed out.' },
    },
  },
})
assert(quotaUnknown.includes('Quota unavailable'), 'a quota error is not rendered as zero')
assert(!quotaUnknown.includes('0% used'), 'unavailable quota never becomes 0%')

const quotaPartial = render(ui.AccountRow, {
  account: {
    ...base,
    quota: { checkedAt: 1765017500000, stale: false, limits: [{ id: 'weekly', label: 'Weekly' }] },
  },
})
assert(quotaPartial.includes('Usage not reported'), 'a missing percentage says it is not reported')
assert(!quotaPartial.includes('0% used'), 'a missing percentage never becomes 0%')

// --- 2h. Hostile labels are escaped, and ids stay opaque.
const hostile = render(ui.AccountRow, {
  account: { ...base, label: '<img src=x onerror=alert(1)>' },
})
assert(hostile.includes('&lt;img'), 'hostile labels are escaped')
assert(!hostile.includes('<img'), 'hostile labels never become markup')
assert(!hostile.includes('codex:test-row'), 'opaque account ids are not rendered')
assert(!hostile.includes('codexHome'), 'binding kinds are not rendered as labels')

process.stdout.write('accounts-ui-source: all assertions passed\n')
