/**
 * Route and HTTP hardening regressions found by the 2026-12 audit:
 * - Grok sign-in must follow the model list, not banner wording;
 * - the first-response timeout applies to every line-parsed route;
 * - an ACP JSON-RPC result frame keeps its stop reason;
 * - remote readers do not learn host paths;
 * - identity comes from any valid credential, not the first broken one;
 * - side-effecting GETs refuse cross-site callers;
 * - a remember cookie actually persists, and a late render failure does not
 *   reject the handler after headers were sent.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareVersions, SignInManager } from '../index.js'
import { drain, mount, turn } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

// --- Versions accept a leading v, as tags and manifests do.
assertEqual(compareVersions('v1.2.3', '0.8.0'), 1, 'a v-prefixed version is newer than 0.8.0')
assertEqual(compareVersions('1.2.3', 'v1.2.3'), 0, 'the prefix does not change equality')

// --- Grok sign-in follows the model list.
const grokStatus = (text) => new SignInManager({
  cwd: process.cwd(),
  providers: { grok: { bin: process.execPath, statusArgs: ['-e', `console.log(${JSON.stringify(text)})`] } },
}).status('grok')
assertEqual((await grokStatus('Available models:\n  * grok-4.7 (default)')).signedIn, true,
  'a model list means the route can answer')
assertEqual((await grokStatus('You are not authenticated.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)')).signedIn,
  false, 'the signed-out banner is not a sign-in')

// --- The first-response timeout applies to opencode, not only Codex.
const silentRoot = mount({
  providers: {
    opencode: {
      bin: process.execPath,
      buildArgs: () => ['-e', 'setTimeout(() => {}, 8000)'],
      firstResponseTimeoutMs: 150,
      timeoutMs: 1500,
    },
  },
})
const silent = await drain(silentRoot.adapter, turn('opencode', 'opencode/probe'))
assert(silent.error, 'a silent CLI must fail the turn')
assertMatch(silent.error, /received no response after 150 ms/, 'the first-response timeout is reported')

// --- An ACP result frame keeps its stop reason.
const acpRoot = mount({
  providers: {
    grok: {
      bin: process.execPath,
      buildArgs: () => [join(acpRoot.root, 'acp.mjs')],
    },
  },
})
writeFileSync(join(acpRoot.root, 'acp.mjs'), [
  `console.log(JSON.stringify({type:'text',data:'partial'}))`,
  `console.log(JSON.stringify({jsonrpc:'2.0',id:3,result:{stopReason:'max_tokens',usage:{input_tokens:5,output_tokens:1}}}))`,
].join('\n'))
const acp = await drain(acpRoot.adapter, turn('grok', 'grok-4.7'))
assertEqual(acp.error, null, 'the result frame completes the turn')
assertEqual(acp.chunks.at(-1)?.reason.kind, 'max-tokens', 'a JSON-RPC result keeps max_tokens')

// --- Dashboard identity and disclosure.
const TOKEN = 'a'.repeat(32)
const dash = mount({
  dashboardToken: TOKEN,
  providers: {
    opencode: { bin: process.execPath, models: ['opencode/probe'], buildArgs: () => ['-e', ''] },
    grok: false,
    codex: false,
  },
})
const jsonRoute = dash.webRoutes.find((route) => route.path === '/llm-cli/usage.json')
const fakeResponse = () => {
  const response = {
    status: null,
    body: '',
    headers: {},
    headersSent: false,
    writeHead(status, headers) {
      if (this.headersSent) throw new Error('ERR_HTTP_HEADERS_SENT')
      this.status = status
      this.headers = { ...this.headers, ...(headers ?? {}) }
      this.headersSent = true
    },
    setHeader(name, value) { this.headers[name] = value },
    end(body) { this.body = String(body ?? '') },
  }
  return response
}
const remoteRequest = (url, headers = {}) => ({
  url, headers: { host: 'dsh.example.test', ...headers }, socket: { remoteAddress: '203.0.113.9' },
})
const call = async (route, request) => {
  const response = fakeResponse()
  await route.handler(request, response)
  return response
}

const remote = await call(jsonRoute, remoteRequest('/llm-cli/usage.json', { 'x-llm-cli-token': TOKEN }))
assertEqual(remote.status, 200, 'the owner token reads the dashboard')
const remoteBody = JSON.parse(remote.body)
assert(!('ledgerFile' in remoteBody), 'remote JSON omits the ledger path field')
assert(!remoteBody.routes.some((route) => 'bin' in route), 'remote JSON omits route binaries')
for (const [key, value] of Object.entries(remoteBody.cliUsage ?? {})) {
  if (value && typeof value === 'object') assert(!('dir' in value), `remote JSON omits the ${key} directory`)
}

const remember = await call(jsonRoute, remoteRequest('/llm-cli/usage.json', {
  'x-llm-cli-token': TOKEN, 'x-llm-cli-remember': '1',
}))
assertMatch(remember.headers['set-cookie'] ?? '', /Max-Age=\d+/, 'a remember cookie outlives the browser session')

const headerShadow = await call(jsonRoute, remoteRequest(`/llm-cli/usage.json?token=${TOKEN}`, {
  'x-llm-cli-token': 'wrong',
}))
assertEqual(headerShadow.status, 200, 'a wrong header does not shadow a valid query token')

const cookieShadow = await call(jsonRoute, remoteRequest('/llm-cli/usage.json', {
  'x-llm-cli-token': TOKEN,
  cookie: 'llm_cli_token=%ZZ; llm_cli_token=' + TOKEN,
}))
assertEqual(cookieShadow.status, 200, 'a malformed cookie does not shadow a valid one')

for (const url of ['/llm-cli/usage?check=1', '/llm-cli/usage.json?force=1']) {
  const crossSite = await call(jsonRoute, {
    url,
    headers: { 'sec-fetch-site': 'cross-site' },
    socket: { remoteAddress: '127.0.0.1' },
  })
  assertEqual(crossSite.status, 403, `cross-site ${url} is refused`)
}

const late = fakeResponse()
late.end = () => { throw new Error('render failed') }
await jsonRoute.handler(remoteRequest('/llm-cli/usage.json', { 'x-llm-cli-token': TOKEN }), late)
  .then(() => {}, (error) => { throw new Error(`the handler rejected after headers: ${error.message}`) })

console.log('ok  hardening.test')
