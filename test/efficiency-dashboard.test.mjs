/**
 * Dashboard efficiency: conditional JSON responses, a cacheable static bundle
 * instead of an inline 766 KB script, concurrent CLI probes, and one refresh
 * interval for the rendered copy and the no-JS fallback.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const TOKEN = 'tok_4c1a9e2b7d3f8061'

function fakeResponse() {
  return {
    status: null,
    body: '',
    headers: {},
    written: {},
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    setHeader(name, value) {
      this.written[name] = value
    },
    end(body) {
      this.body = String(body ?? '')
    },
  }
}

function fakeRequest(url, { address = '127.0.0.1', headers = {} } = {}) {
  return { url, headers, socket: { remoteAddress: address } }
}

async function call(route, request, peer) {
  const response = fakeResponse()
  await route.handler(request, response, peer)
  return response
}

const { root, webRoutes } = mount({
  cwd: process.cwd(),
  dashboardToken: TOKEN,
  providers: {
    grok: { bin: process.execPath, statusArgs: ['-e', 'process.exit(0)'], models: ['grok-4.7'] },
    opencode: false,
    codex: false,
  },
})

const htmlRoute = webRoutes.find((route) => route.path === '/llm-cli/usage')
const jsonRoute = webRoutes.find((route) => route.path === '/llm-cli/usage.json')
assert(htmlRoute && jsonRoute, 'dashboard routes are registered')

// --- 1. The JSON body carries a strong, deterministic ETag on a revalidating
// private response, and an unchanged body answers 304 with no body.
const first = await call(jsonRoute, fakeRequest('/llm-cli/usage.json'))
assertEqual(first.status, 200, 'the first JSON read succeeds')
const etag = first.headers.etag
assertMatch(String(etag), /^"[A-Za-z0-9_-]+"$/, 'the response carries a strong ETag')
assertEqual(first.headers['cache-control'], 'private, no-cache', 'the private response may be stored only to revalidate')
assertEqual(first.headers['content-type'], 'application/json; charset=utf-8', 'JSON keeps its content type')

const second = await call(jsonRoute, fakeRequest('/llm-cli/usage.json'))
assertEqual(second.body, first.body, 'unchanged data serializes byte-for-byte identically')
assertEqual(second.headers.etag, etag, 'unchanged data keeps the same ETag')

const notModified = await call(jsonRoute, fakeRequest('/llm-cli/usage.json', { headers: { 'if-none-match': etag } }))
assertEqual(notModified.status, 304, 'a matching If-None-Match answers 304')
assertEqual(notModified.body, '', '304 carries no body')
assertEqual(notModified.headers.etag, etag, '304 repeats the validator')
assertEqual(notModified.headers['cache-control'], 'private, no-cache', '304 keeps the revalidation policy')

const weakMatch = await call(
  jsonRoute,
  fakeRequest('/llm-cli/usage.json', { headers: { 'if-none-match': `W/${etag}` } }),
)
assertEqual(weakMatch.status, 304, 'If-None-Match uses the weak comparison')

const stale = await call(
  jsonRoute,
  fakeRequest('/llm-cli/usage.json', { headers: { 'if-none-match': '"not-the-current-etag"' } }),
)
assertEqual(stale.status, 200, 'a stale validator still gets the representation')

const otherWindow = await call(jsonRoute, fakeRequest('/llm-cli/usage.json?days=30'))
assertEqual(otherWindow.status, 200, 'a different window is served')
assert(otherWindow.headers.etag !== etag, 'a different window has a different validator')
assertEqual(JSON.parse(otherWindow.body).windowDays, 30, 'the window variant is preserved')

// --- 2. Authentication is unchanged and always runs before revalidation.
const anonymous = await call(
  jsonRoute,
  fakeRequest('/llm-cli/usage.json', { address: '192.168.1.20', headers: { 'if-none-match': etag } }),
)
assertEqual(anonymous.status, 403, 'anonymous remote revalidation is still refused')
assert(!anonymous.body.includes('"routes"'), 'the refusal leaks no cached payload')

const wrongToken = await call(
  jsonRoute,
  fakeRequest('/llm-cli/usage.json?token=wrong-token-value', { address: '192.168.1.20', headers: { 'if-none-match': etag } }),
)
assertEqual(wrongToken.status, 403, 'a wrong token is still refused')

const authorized = await call(
  jsonRoute,
  fakeRequest('/llm-cli/usage.json', { address: '192.168.1.20', headers: { 'x-llm-cli-token': TOKEN } }),
)
assertEqual(authorized.status, 200, 'a valid token reads the payload')

const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
const ownerRead = await call(jsonRoute, fakeRequest('/llm-cli/usage.json', { address: '192.168.1.20' }), owner)
assertEqual(ownerRead.status, 200, 'an owner peer still reads the payload')

// --- 3. The HTML references content-addressed static assets instead of
// inlining the bundle, and the static route serves one immutable copy.
const page = await call(htmlRoute, fakeRequest('/llm-cli/usage'))
const scriptUrl = page.body.match(/<script[^>]+src="([^"]+\/assets\/[^"]*standalone[^"]*\.js)"/)?.[1]
const cssUrl = page.body.match(/<link[^>]+href="([^"]+\/assets\/[^"]*dashboard[^"]*\.css)"/)?.[1]
assert(scriptUrl, 'the page references a standalone asset URL')
assert(cssUrl, 'the page references a dashboard stylesheet URL')
assert(page.body.length < 200000, 'the HTML no longer grows by the size of the bundle')
assert(!page.body.includes(readFileSync('dist/standalone.js', 'utf8').slice(0, 200)), 'the script is not inlined')
assert(!page.body.includes(readFileSync('dist/dashboard.css', 'utf8').slice(0, 200)), 'the stylesheet is not inlined')
assert(page.body.includes('Host management &amp; retained records'), 'the no-JS fallback markup remains')

const scriptRoute = webRoutes.find((route) => route.path === scriptUrl)
const cssRoute = webRoutes.find((route) => route.path === cssUrl)
assert(scriptRoute, 'the script asset route is registered')
assert(cssRoute, 'the stylesheet asset route is registered')

const script = await call(scriptRoute, fakeRequest(scriptUrl))
assertEqual(script.status, 200, 'the script asset is served')
assertEqual(script.body, readFileSync('dist/standalone.js', 'utf8'), 'the asset matches the built bundle')
assertMatch(String(script.headers['content-type']), /javascript/, 'the script has a JavaScript type')
assertMatch(String(script.headers['cache-control']), /max-age=31536000/, 'the asset is cached for a year')
assertMatch(String(script.headers['cache-control']), /immutable/, 'the content-addressed asset is immutable')
assertMatch(String(script.headers.etag), /^"/, 'the asset carries a validator')

const scriptCached = await call(
  scriptRoute,
  fakeRequest(scriptUrl, { headers: { 'if-none-match': script.headers.etag } }),
)
assertEqual(scriptCached.status, 304, 'the cached asset revalidates without a body')
assertEqual(scriptCached.body, '', 'the cached asset response has no body')

const css = await call(cssRoute, fakeRequest(cssUrl))
assertEqual(css.status, 200, 'the stylesheet asset is served')
assertEqual(css.body, readFileSync('dist/dashboard.css', 'utf8'), 'the stylesheet matches the built file')
assertMatch(String(css.headers['content-type']), /text\/css/, 'the stylesheet has a CSS type')
assertMatch(String(css.headers['cache-control']), /immutable/, 'the stylesheet is immutable too')

// --- 4. The visible refresh copy and the no-JS fallback share one interval.
assert(page.body.includes('refreshes every 30s and keeps your place'), 'the copy states the real interval')
assert(!page.body.includes('refreshes every 20s'), 'the stale 20s copy is gone')
assert(page.body.includes('}, 30000)'), 'the fallback reload uses the same 30s interval')
assert(!page.body.includes('}, 20000)'), 'the fallback no longer reloads at 20s')

// --- 5. Independent CLI probes run concurrently, and one failing probe does
// not hide the others.
const probeRoot = join(root, 'probe')
mkdirSync(probeRoot, { recursive: true })
const fakeScript = join(probeRoot, 'fake-cli.js')
writeFileSync(
  fakeScript,
  `const args = process.argv.slice(2)
const delay = 500
setTimeout(() => {
  if (args.includes('insights')) {
    process.stdout.write('Sessions: 1\\nInput tokens: 10\\nOutput tokens: 5\\nTotal tokens: 15\\n')
  } else if (args.includes('stats')) {
    process.stdout.write(JSON.stringify({ tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } }, models: [], activity: [] }))
  } else {
    process.stdout.write(JSON.stringify({
      reports: [{ provider: 'fake', limits: [{ id: 'fake', label: 'fake', amount: { unit: 'percent', used: 10 }, window: { durationMs: 3600000 } }] }],
      provider: 'fake',
      windows: [{ label: 'fake', used_percent: 10 }],
    }))
  }
}, delay)
`,
  'utf8',
)
// POSIX cannot execute a batch shim; run the script directly there.
const stubFor = (name, script) => {
  if (process.platform !== 'win32') {
    const file = join(probeRoot, `${name}.js`)
    writeFileSync(file, `#!/usr/bin/env node\n${readFileSync(script, 'utf8')}`, 'utf8')
    chmodSync(file, 0o755)
    return file
  }
  const shim = join(probeRoot, `${name}.cmd`)
  writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
  return shim
}
const fakeShim = stubFor('fake-cli', fakeScript)

const probeMount = mount({
  cwd: probeRoot,
  ompUsageDir: join(probeRoot, 'empty-omp'),
  providers: {
    grok: false,
    codex: false,
    opencode: { bin: fakeShim, models: ['fake'], statsArgs: ['stats', '--json'] },
    omp: { bin: fakeShim, quotaArgs: ['usage', '--json'] },
    hermes: { bin: fakeShim, quotaArgs: ['usage', '--json'], insightsArgs: ['insights', '--days', '7'] },
  },
})
const started = Date.now()
const usage = await probeMount.adapter.cliUsage(7)
const elapsed = Date.now() - started
assert(elapsed < 1400, `four 500ms probes finish concurrently (took ${elapsed}ms)`)
assertEqual(usage.opencode.available, true, 'the OpenCode stats probe succeeded')
assertEqual(usage.omp.quotas.length, 1, 'the OMP quota probe succeeded')
assertEqual(usage.hermes.quotas.length, 1, 'the Hermes quota probe succeeded')
assertEqual(usage.hermes.available, true, 'the Hermes insights probe succeeded')
assert(!usage.omp.quotaError && !usage.hermes.quotaError, 'a successful run records no probe errors')

const failingScript = join(probeRoot, 'failing-cli.js')
writeFileSync(
  failingScript,
  `const args = process.argv.slice(2)
setTimeout(() => {
  if (args.includes('usage')) { process.stderr.write('quota service down\\n'); process.exit(3) }
  if (args.includes('stats')) {
    process.stdout.write(JSON.stringify({ tokens: { input: 10, output: 5 }, models: [], activity: [] }))
  } else {
    process.stdout.write('Sessions: 1\\nInput tokens: 10\\nOutput tokens: 5\\nTotal tokens: 15\\n')
  }
}, 500)
`,
  'utf8',
)
const failingShim = stubFor('failing-cli', failingScript)
const failingMount = mount({
  cwd: probeRoot,
  ompUsageDir: join(probeRoot, 'empty-omp'),
  providers: {
    grok: false,
    codex: false,
    opencode: { bin: failingShim, models: ['fake'], statsArgs: ['stats', '--json'] },
    omp: { bin: failingShim, quotaArgs: ['usage', '--json'] },
    hermes: { bin: failingShim, quotaArgs: ['usage', '--json'], insightsArgs: ['insights', '--days', '7'] },
  },
})
const isolated = await failingMount.adapter.cliUsage(7)
assertEqual(isolated.opencode.available, true, 'a failed quota probe does not hide OpenCode stats')
assertEqual(isolated.hermes.available, true, 'a failed quota probe does not hide Hermes insights')
assert(isolated.omp.quotaError, 'the OMP quota failure is reported on its own route')
assert(isolated.hermes.quotaError, 'the Hermes quota failure is reported on its own route')

rmSync(root, { recursive: true, force: true })
rmSync(probeMount.root, { recursive: true, force: true })
rmSync(failingMount.root, { recursive: true, force: true })
console.log('ok  efficiency-dashboard.test')
