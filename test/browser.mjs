// Real Chromium integration checks for both plugin and standalone entry points.
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { renderUsageHtml, windowCliUsage } from '../index.js'
import { assert, assertEqual } from './_assert.mjs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const now = Date.now()
const usage = (id, models, multiplier = 1) => {
  const timeline = Array.from({ length: 30 }, (_, index) => ({
    at: now - index * 3600000, model: models[index % models.length], inputTokens: (1000 + index * 100) * multiplier,
    outputTokens: 200 * multiplier, cacheReadTokens: 400 * multiplier, totalTokens: (1200 + index * 100) * multiplier,
    reasoningTokens: 50 * multiplier, costUsd: id === 'codex' ? 0 : 0.01 * multiplier, turns: 1,
  }))
  const sum = rows => rows.reduce((total, row) => { for (const key of ['inputTokens','outputTokens','cacheReadTokens','totalTokens','costUsd','reasoningTokens','turns']) total[key] = (total[key] || 0) + row[key]; return total }, {})
  return { available: true, ...sum(timeline), capabilities: { cost: id !== 'codex' }, timelinePrecision: 'event', timeline,
    models: models.map(id => ({ id, ...sum(timeline.filter(row => row.model === id)) })), daily: [], sessions: [{ endedAt: now }], sessionCount: 1,
    limits: id === 'codex' ? { primary: { usedPercent: 18, windowMinutes: 300, resetsAt: now + 3600000 }, secondary: { usedPercent: 4, windowMinutes: 10080, resetsAt: now + 86400000 } } : {},
    limitsSource: 'recorded', limitsObservedAt: { primary: now - 3600000, secondary: now - 3600000 }, limitsStale: { primary: true, secondary: true },
  }
}
const full = {
  codex: usage('codex', ['gpt-6.1-sol', 'gpt-5-codex'], 4),
  grok: usage('grok', ['grok-4.7', 'grok-fast'], 2),
  opencode: { available: true, scopeDays: 1, totalTokens: 24000, inputTokens: 15000, outputTokens: 5000, cacheReadTokens: 4000, steps: 15, costUsd: 0.1, capabilities: { cost: true }, models: [{ id: 'opencode/free', totalTokens: 24000, inputTokens: 15000, outputTokens: 5000, cacheReadTokens: 4000, costUsd: 0.1, steps: 15 }], daily: [{ date: new Date(now).toISOString().slice(0, 10), steps: 15 }] },
}
full.omp = usage('omp', ['openai-codex/gpt-6.1-sol', 'nous/deepseek/deepseek-v4.1-flash-1017'], 3)
full.omp.quotas = [{ provider: 'openai-codex', account: 4, plan: 'team', limits: [{ id: 'openai-codex:primary', label: '5 hours', usedPercent: 71, remainingPercent: 29, resetsAt: now + 3600000, windowMinutes: 300, status: 'ok' }] }]
full.hermes = { available: true, totalTokens: 30000, inputTokens: 20000, outputTokens: 10000, cacheReadTokens: 0, turns: 4, sessionCount: 4, costUsd: 0.02, capabilities: { cost: true }, models: [], timeline: [], daily: [], sessions: [] }
full.hermes.quotas = [{ provider: 'anthropic', account: 'anthropic', plan: 'Pro', limits: [{ id: 'anthropic:session', label: 'Session', usedPercent: 42, resetsAt: now + 3600000, status: 'reported' }] }]
const linksFor = (id) => {
  const base = { signedIn: false, error: '', quota: null }
  if (id === 'codex') return [{
    ...base, id: 'codex-plan', label: 'Codex plan', provider: 'openai', kind: 'oauth', optional: false, default: true, signedIn: true,
    quota: { source: 'codex', checkedAt: now, limits: [{ id: 'primary', label: '5-hour limit', usedPercent: 18, resetsAt: now + 3600000, windowMinutes: 300, status: 'ok' }] },
  }]
  if (id === 'grok') return [{
    ...base, id: 'grok-plan', label: 'Grok plan', provider: 'xai', kind: 'oauth', optional: false, default: true,
    // A failed refresh keeps the last good bars and their timestamp, and adds
    // an error. The UI must call that stale rather than showing it as fresh.
    quota: {
      source: 'grok', checkedAt: now - 7200000, error: 'grok usage probe timed out',
      limits: [{ id: 'grok-weekly', label: 'Weekly premium', usedPercent: 20, resetsAt: now + 86400000, windowMinutes: 10080, status: 'ok' }],
    },
  }]
  if (id === 'opencode') return [
    { ...base, id: 'opencode-console', label: 'OpenCode account', provider: 'opencode', kind: 'oauth', optional: true, default: true, signedIn: true },
    {
      ...base, id: 'opencode-go', label: 'OpenCode Go / Go Plus', provider: 'opencode', kind: 'oauth', optional: true, readOnly: true, signedIn: true,
      manageNote: 'Uses the OpenCode Console credential; manage it from OpenCode.',
      quota: { source: 'opencode-go', checkedAt: now, limits: [], note: 'Quota needs an OpenCode API key' },
    },
    // A null probe is "Status unknown", not "Not linked".
    { ...base, id: 'codex-plan', label: 'Codex plan', provider: 'openai', kind: 'oauth', optional: true, signedIn: null },
    {
      ...base, id: 'claude-api', label: 'Claude (Anthropic API key)', provider: 'anthropic', kind: 'api-key', optional: true,
      // First-probe failure: no last-good value and the probe just failed.
      quota: { source: 'anthropic', checkedAt: now, error: 'quota probe timed out', unavailableReason: 'quota probe timed out', limits: [] },
    },
  ]
  if (id === 'omp') return [{
    ...base, id: 'omp-default', label: 'OMP account', provider: 'openai-codex', kind: 'oauth', optional: true, default: true, signedIn: true,
    quota: { source: 'omp', checkedAt: now, limits: [{ id: 'omp-primary', label: '5 hours', usedPercent: 71, resetsAt: now + 3600000, windowMinutes: 300, status: 'ok' }] },
  }]
  if (id === 'hermes') return [{
    ...base, id: 'hermes-default', label: 'Hermes account', provider: 'openai-codex', kind: 'oauth', optional: true, default: true,
    quota: { source: 'hermes', checkedAt: now, limits: [], unavailableReason: 'Hermes returned no openai-codex usage report' },
  }]
  return []
}
const payload = days => ({
  generatedAt: now, windowDays: days, turns: 2, providers: [], models: [],
  recent: [{ at: now, model: 'gpt-6.1-sol', provider: 'codex', inputTokens: 400, outputTokens: 20, firstTextMs: 120, ms: 2500, ok: true }, { at: now, model: 'opencode/free', provider: 'opencode', ms: 500, ok: false, error: 'Free usage limit reached. (HTTP 429)', retryAt: now + 3600000 }],
  cliUsage: { windowDays: days, ...Object.fromEntries(Object.entries(full).map(([id, row]) => [id, id === 'opencode' || id === 'hermes' ? row : windowCliUsage(row, days > 0 ? now - days * 86400000 : 0, id, days)])) },
  routes: Object.entries(full).map(([id, row]) => ({ id, displayName: id, signedIn: id !== 'grok', signInOptional: id === 'opencode' || id === 'omp' || id === 'hermes', links: linksFor(id), usage: { turns: 0, costTurns: 0, costUsd: 0 }, models: [...row.models.map(model => ({ id: model.id, contextWindow: 128000, providerContextWindow: 256000, maxOutputTokens: 16000, source: 'CLI catalog' })), { id: 'unused-model', contextWindow: 128000 }] })),
  plans: { grokWeekly: { usedPercent: 20, resetsAt: now + 86400000 } },
})
const initial = payload(7)
const html = renderUsageHtml(initial, now, initial.routes, '', initial.cliUsage, initial.plans, { autoRefresh: false })
mkdirSync('export/redesign', { recursive: true })
writeFileSync('export/redesign/example.html', html)
const browser = await chromium.launch({ ...(process.env.DSH_BROWSER_CHANNEL === 'chromium' ? {} : { channel: 'chrome' }), headless: true })
const errors = []
const requests = []
const setupPosts = []
const cancelled = new Set()
const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } })
page.on('pageerror', error => errors.push(error.message))
await page.route('http://dashboard.test/**', async route => {
  const url = new URL(route.request().url())
  requests.push(url.href)
  if (url.pathname.endsWith('usage.json')) {
    const days = url.searchParams.get('days') === 'all' ? 0 : Number(url.searchParams.get('days') || 7)
    await route.fulfill({ json: payload(days) })
  } else if (url.pathname.endsWith('setup.json')) await route.fulfill({ json: { actionToken: 'fixture', remote: false, providers: payload(7).routes.map(row => ({ id: row.id, installed: true, links: row.links })) } })
  else if (url.pathname === '/llm-cli/setup' && route.request().method() === 'POST') {
    const body = JSON.parse(route.request().postData() || '{}')
    setupPosts.push(body)
    const key = `${body.provider}:${body.link ?? ''}`
    if (body.action === 'link' || body.action === 'signin') cancelled.delete(key)
    if (body.action === 'cancel') cancelled.add(key)
    const pending = body.action === 'link' || body.action === 'signin'
      || (body.action === 'status' && !cancelled.has(key))
    await route.fulfill({ json: body.action === 'cancel'
      ? { ...body, cancelled: true, signedIn: false, pending: false }
      : { ...body, signedIn: false, pending, url: pending ? 'https://provider.test/device' : undefined, code: pending ? 'ABCD-EFGH' : undefined } })
  }
  else if (url.pathname.startsWith('/llm-cli/assets/')) {
    const css = url.pathname.endsWith('.css')
    await route.fulfill({ contentType: css ? 'text/css' : 'text/javascript', body: readFileSync(css ? 'dist/dashboard.css' : 'dist/standalone.js', 'utf8') })
  }
  else if (url.pathname === '/host') await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><main id="host-root"></main></body></html>' })
  else await route.fulfill({ contentType: 'text/html', body: html })
})
try {
  await page.goto('http://dashboard.test/llm-cli/usage?refresh=off')
  await page.getByRole('heading', { name: 'Usage, in focus.' }).waitFor()
  await page.locator('.recharts-bar-rectangle').first().waitFor()
  const readiness = page.getByRole('region', { name: 'Provider status' })
  assert(!/Signed (?:in|out)/.test(await readiness.textContent()), 'the status labels are replaced by actions')
  assertEqual(await readiness.getByRole('button', { name: 'Sign out' }).count(), 4, 'signed-in routes offer Sign out')
  assertEqual(await readiness.getByRole('button', { name: 'Sign in', exact: true }).count(), 1, 'the signed-out route offers Sign in')
  assert((await readiness.textContent()).includes('Provider links are managed in Host management'), 'the standalone bundle scopes link management to the host')
  assertEqual(await readiness.getByRole('button', { name: /^(?:Un)?Link / }).count(), 0, 'the standalone bundle renders no inert link controls')
  await page.getByText(/opencode\/free hit its free usage limit/).waitFor()
  assertEqual(await page.locator('.du-panel').first().evaluate(el => getComputedStyle(el).borderRadius), '10px', 'scoped coss styles load')
  assertEqual(await page.locator('.dsh-dashboard').first().evaluate(el => getComputedStyle(el).getPropertyValue('--du-blue').trim()), '#3370e6', 'theme tokens apply to the scope root')
  await page.screenshot({ path: 'export/redesign/desktop-light.png', fullPage: true })
  await page.getByRole('button', { name: 'Codex', exact: true }).click()
  await page.getByLabel('Model filter').selectOption('codex:gpt-6.1-sol')
  assert((await page.locator('.du-stat').first().textContent()).includes('gpt-6.1-sol'), 'model drill-down changes scope')
  const longer = await page.locator('.du-stat strong').first().textContent()
  await Promise.all([page.waitForResponse(response => response.url().includes('usage.json?days=0.291666')), page.getByRole('button', { name: '7h', exact: true }).click()])
  await page.getByRole('button', { name: 'Refresh usage' }).waitFor({ state: 'visible' })
  await page.waitForFunction(previous => document.querySelector('.du-stat strong')?.textContent !== previous, longer)
  assert(requests.some(url => url.includes('days=0.291666')), '7h requests the correct fractional-day window')
  await Promise.all([page.waitForResponse(response => response.url().includes('usage.json?days=1')), page.getByRole('button', { name: '24h', exact: true }).click()])
  await Promise.all([page.waitForResponse(response => response.url().includes('force=1')), page.getByRole('button', { name: 'Refresh usage' }).click()])
  await page.getByRole('tab', { name: 'Limits & budgets' }).click()
  await page.getByText('Codex 5-hour limit', { exact: true }).waitFor()
  await page.getByRole('columnheader', { name: 'Harness context', exact: true }).waitFor()
  await page.getByRole('columnheader', { name: 'Provider context', exact: true }).waitFor()
  const limitsPanel = page.locator('.du-panel').filter({ hasText: 'Published model limits' })
  const limitCells = limitsPanel.locator('tbody tr').first().locator('td')
  assertEqual(await limitCells.count(), 5, 'a published-limit row fills every header column')
  assertEqual((await limitCells.nth(1).textContent()).trim(), '128K', 'Harness context stays in its column')
  assertEqual((await limitCells.nth(2).textContent()).trim(), '256K', 'provider context stays in its column')
  assert((await page.locator('.du-limit').first().textContent()).includes('(stale)'), 'recorded quota exposes staleness')
  await page.getByRole('tab', { name: /Models/ }).click()
  await page.getByLabel('Search models').fill('gpt-6.1-sol')
  await page.getByRole('button', { name: 'Inspect Codex gpt-6.1-sol' }).click()
  assertEqual(await page.getByRole('tab', { name: 'Overview', exact: true }).getAttribute('aria-selected'), 'true', 'Inspect returns to the selected model overview')
  await page.getByRole('button', { name: 'OpenCode', exact: true }).click()
  await page.getByRole('button', { name: '7h', exact: true }).click()
  await page.getByText(/OpenCode totals cover 1 full day/).waitFor()
  await page.getByLabel('Model filter').selectOption('opencode:unused-model')
  assertEqual(await page.locator('.du-stat strong').first().textContent(), '—', 'unused models do not inherit CLI totals')
  await page.getByRole('button', { name: 'OMP', exact: true }).click()
  await page.getByLabel('Model filter').selectOption('omp:openai-codex/gpt-6.1-sol')
  assert((await page.locator('.du-stat').first().textContent()).includes('openai-codex/gpt-6.1-sol'), 'OMP model drill-down changes scope')
  await page.getByRole('tab', { name: 'Limits & budgets' }).click()
  await page.getByText('openai-codex · 5 hours', { exact: true }).waitFor()
  await page.getByRole('tab', { name: 'Overview', exact: true }).click()
  await page.getByRole('button', { name: 'Hermes', exact: true }).click()
  await page.getByText(/Hermes reports whole-period totals/).waitFor()
  await page.getByRole('tab', { name: 'Limits & budgets' }).click()
  await page.getByText('anthropic · Session', { exact: true }).waitFor()
  await page.getByRole('tab', { name: 'Overview', exact: true }).click()
  await page.getByRole('button', { name: 'All CLIs', exact: true }).click()
  await page.getByRole('button', { name: '7d', exact: true }).click()
  await page.getByRole('tab', { name: 'Harness activity' }).click()
  await page.getByText('Completed', { exact: true }).waitFor()
  await page.getByRole('tab', { name: 'Overview', exact: true }).click()
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.screenshot({ path: 'export/redesign/desktop-dark.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'phone layout has no horizontal page overflow')
  await page.screenshot({ path: 'export/redesign/mobile-dark.png', fullPage: true })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.screenshot({ path: 'export/redesign/mobile-light.png', fullPage: true })
  // Test the deployed Harness runtime as well as the standalone development
  // version. The renderer and every nested React import must share a version.
  for (const hostVersion of [18, 19]) {
  const reactPackage = hostVersion === 18 ? 'react18' : 'react'
  const domPackage = hostVersion === 18 ? 'react-dom18' : 'react-dom'
  const bootstrap = await build({ stdin: { contents: `import * as React from '${reactPackage}'; import {createRoot} from '${domPackage}/client'; import * as ReactDOM from '${domPackage}'; import * as JSX from '${reactPackage}/jsx-runtime'; window.__hostReact=React; window.__hostPlatform={'react':React,'react-dom':ReactDOM,'react/jsx-runtime':JSX}; window.__hostMount=createRoot; window.__ModuleLoader__={load:m=>window.__plugin=m};`, resolveDir: process.cwd() }, bundle: true, format: 'iife', plugins: [{ name: 'test-host-react', setup(builder) { builder.onResolve({ filter: /^react$/ }, () => ({ path: require.resolve(reactPackage) })) } }], write: false })
  await page.setViewportSize({ width: 1100, height: 900 })
  await page.goto('http://dashboard.test/host')
  await page.evaluate(() => { document.body.innerHTML = '<main id="host-root"></main>'; document.querySelectorAll('style').forEach(el => el.remove()) })
  await page.addScriptTag({ content: bootstrap.outputFiles[0].text })
  await page.addScriptTag({ content: readFileSync('client.js', 'utf8') })
  await page.evaluate(() => {
    const plugin = window.__plugin.factory(id => { if (id in window.__hostPlatform) return window.__hostPlatform[id]; throw Error(id) })
    window.__hostMount(document.getElementById('host-root')).render(window.__hostReact.createElement(plugin.LlmCliPage, { view: 'full' }))
  })
  assert((await page.evaluate(() => window.__hostReact.version)).startsWith(`${hostVersion}.`), `host fixture actually uses React ${hostVersion}`)
  await page.getByRole('heading', { name: 'Usage, in focus.' }).waitFor({ timeout: 10000 })
  await page.locator('.recharts-bar-rectangle').first().waitFor()
  await page.locator('.recharts-bar-rectangle').last().hover()
  await page.locator('.recharts-tooltip-wrapper').waitFor({ state: 'visible' })
  await page.getByRole('tab', { name: 'Overview', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await page.getByLabel('Search models').waitFor()
  await page.getByRole('button', { name: 'Inspect Codex gpt-6.1-sol' }).click()
  assertEqual(await page.getByLabel('Model filter').inputValue(), 'codex:gpt-6.1-sol', `React ${hostVersion} model inspection works`)
  await page.getByRole('button', { name: 'All CLIs', exact: true }).click()
  await page.getByRole('button', { name: '7h', exact: true }).click()
  await page.getByRole('tab', { name: 'Limits & budgets' }).click()
  await page.getByText('Grok weekly premium limit', { exact: true }).waitFor()
  await page.screenshot({ path: `export/redesign/hosted-react${hostVersion}-limits.png`, fullPage: true })
  // Provider links live in Host management on the plugin page.
  const management = page.locator('.du-management')
  await management.locator('summary').click()
  const card = id => management.locator(`.du-provider-card[data-provider="${id}"]`)
  const codexCard = card('codex')
  await codexCard.getByText('Codex plan', { exact: true }).waitFor()
  assertEqual(await codexCard.locator('.du-limit-track[role=meter]').count(), 1, `React ${hostVersion} renders per-link quota bars`)
  const opencodeCard = card('opencode')
  const linkRow = (scope, label) => scope.locator('.du-provider-link').filter({ hasText: label })
  const opencodeText = await opencodeCard.textContent()
  assert(!opencodeText.includes('Free \u2014 no sign-in required (link a plan for paid models)'), `React ${hostVersion} paid links never say they are free`)
  assert(!/Signed out/.test(opencodeText), `React ${hostVersion} optional links never say Signed out`)
  assert(opencodeText.includes('Status unknown'), `React ${hostVersion} a null link probe renders as unknown`)
  assert(opencodeText.includes('Not linked'), `React ${hostVersion} an unlinked paid link renders as not linked`)
  const goRow = linkRow(opencodeCard, 'OpenCode Go / Go Plus')
  assert((await goRow.textContent()).includes('Uses the OpenCode Console credential; manage it from OpenCode.'), `React ${hostVersion} a read-only link shows its manage note`)
  assertEqual(await goRow.getByRole('button').count(), 0, `React ${hostVersion} a read-only link has no Link/Unlink control`)
  await goRow.getByText('Quota needs an OpenCode API key', { exact: true }).waitFor()
  const hermesCard = card('hermes')
  const hermesRow = linkRow(hermesCard, 'Hermes account')
  await hermesRow.getByText('Hermes returned no openai-codex usage report', { exact: true }).waitFor()
  assert((await hermesCard.textContent()).includes('No account linked'), `React ${hostVersion} paid links use a neutral unlinked badge`)
  assert(!(await hermesCard.textContent()).includes('Free \u2014 no sign-in required'), `React ${hostVersion} paid links are not called free`)
  const claudeRow = linkRow(opencodeCard, 'Claude (Anthropic API key)')
  await claudeRow.getByText('quota probe timed out', { exact: true }).waitFor()
  assertEqual(await claudeRow.getByText('quota probe timed out', { exact: true }).count(), 1, `React ${hostVersion} a first-probe failure is not duplicated`)
  assert(!(await claudeRow.textContent()).includes('Last checked'), `React ${hostVersion} a first-probe failure has no false last-checked time`)
  const grokRow = linkRow(card('grok'), 'Grok plan')
  await grokRow.getByText(/Refresh failed: grok usage probe timed out/).waitFor()
  assert((await grokRow.textContent()).includes('showing the value checked'), `React ${hostVersion} a failed refresh renders the stale timestamp`)
  assertEqual(await grokRow.locator('.du-limit-track[role=meter]').count(), 1, `React ${hostVersion} a failed refresh keeps the last good quota`)
  const beforeActions = setupPosts.length
  await opencodeCard.locator('.du-provider-card-head').click()
  await opencodeCard.locator('.du-provider-links').waitFor({ state: 'detached' })
  assertEqual(await opencodeCard.locator('.du-provider-card-head').getAttribute('aria-controls'), null, `React ${hostVersion} a collapsed card does not point aria-controls at a missing list`)
  await opencodeCard.locator('.du-provider-card-head').click()
  await opencodeCard.getByText('OpenCode account', { exact: true }).waitFor()
  assertEqual(await opencodeCard.locator('.du-provider-card-head').getAttribute('aria-controls'), 'du-provider-links-opencode', `React ${hostVersion} an expanded card points aria-controls at its list`)
  assertEqual(setupPosts.length, beforeActions, `React ${hostVersion} card header click starts no action`)
  const setupAction = (action, link) => request => {
    if (!request.url().endsWith('/llm-cli/setup') || request.method() !== 'POST') return false
    const body = JSON.parse(request.postData() || '{}')
    return body.action === action && body.link === link
  }
  // A non-default link owns its own pending state: show the device URL/code in
  // that row and cancel only the login, not the credential.
  const codexPlanRow = linkRow(opencodeCard, 'Codex plan')
  await Promise.all([
    page.waitForRequest(setupAction('link', 'codex-plan')),
    codexPlanRow.getByRole('button', { name: 'Link Codex plan for opencode' }).click(),
  ])
  await codexPlanRow.getByText(/Device code:/).waitFor()
  assert((await codexPlanRow.textContent()).includes('ABCD-EFGH'), `React ${hostVersion} a pending link shows its device code`)
  assertEqual(await codexPlanRow.getByRole('link', { name: 'Open sign-in page' }).getAttribute('href'), 'https://provider.test/device', `React ${hostVersion} a pending link shows its device URL`)
  const [cancelRequest] = await Promise.all([
    page.waitForRequest(setupAction('cancel', 'codex-plan')),
    codexPlanRow.getByRole('button', { name: 'Cancel Codex plan sign-in' }).click(),
  ])
  const cancelPost = JSON.parse(cancelRequest.postData())
  assertEqual(cancelPost.action, 'cancel', `React ${hostVersion} link Cancel posts the cancel action`)
  assertEqual(cancelPost.link, 'codex-plan', `React ${hostVersion} link Cancel names the link`)
  await codexPlanRow.getByRole('button', { name: 'Link Codex plan for opencode' }).waitFor()
  assert(!(await codexPlanRow.textContent()).includes('Device code:'), `React ${hostVersion} link Cancel clears the pending code`)
  // The route-level default sign-in still owns the card-level pending state.
  const grokCard = card('grok')
  await grokCard.getByRole('button', { name: 'Sign in', exact: true }).click()
  await grokCard.getByText(/Device code:/).waitFor()
  assert((await grokCard.textContent()).includes('ABCD-EFGH'), `React ${hostVersion} route-level sign-in shows its device code`)
  await Promise.all([
    page.waitForRequest(setupAction('cancel', undefined)),
    grokCard.getByRole('button', { name: 'Cancel sign-in' }).click(),
  ])
  await grokCard.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
  const [request] = await Promise.all([
    page.waitForRequest(req => req.url().endsWith('/llm-cli/setup') && req.method() === 'POST'),
    grokCard.getByRole('button', { name: 'Link Grok plan for grok' }).click(),
  ])
  const post = JSON.parse(request.postData())
  assertEqual(post.provider, 'grok', `React ${hostVersion} Link posts the provider`)
  assertEqual(post.action, 'link', `React ${hostVersion} Link posts the link action`)
  assertEqual(post.link, 'grok-plan', `React ${hostVersion} Link posts the link id`)
  await page.screenshot({ path: `export/redesign/hosted-react${hostVersion}-links.png`, fullPage: true })
  }
  assertEqual(errors, [], 'both real browser entry points have no uncaught errors')
  console.log('ok  browser: standalone + React 18/19 hosts, filters, models, ranges, refresh, quotas, provider links, light/dark, desktop/phone')
} finally { if (errors.length) console.error('Browser errors:', errors); await browser.close() }
