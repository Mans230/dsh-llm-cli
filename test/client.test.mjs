/**
 * Client test: loads the browser half through a tiny hook-capable React stub
 * and renders the page against a real host payload, then checks the dashboard
 * sections (including the Codex 5-hour/weekly gauges) actually appear.
 *
 * The stub keeps state per hook slot and returns a real setter, so a click can
 * be driven and its effect on the view read back.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as RealReact from 'react'
import * as JSX from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { apply, describeRoutes } from '../index.js'
import { assert, assertEqual } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-client-${process.pid}`)
rmSync(root, { recursive: true, force: true })

// A synthetic Codex rollout so the payload carries real-looking limits.
const rolloutDir = join(root, 'codex', 'sessions', '2026', '10', '17')
mkdirSync(rolloutDir, { recursive: true })
const at = new Date(Date.now() - 1800000).toISOString()
writeFileSync(
  join(rolloutDir, 'rollout-client-test.jsonl'),
  [
    JSON.stringify({ timestamp: at, type: 'session_meta', payload: { id: 'client-test', cwd: '/tmp', model: 'gpt-6.1-sol' } }),
    JSON.stringify({ timestamp: at, type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }),
    JSON.stringify({
      timestamp: at,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 800, reasoning_output_tokens: 120, total_tokens: 12800 },
          last_token_usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 800, reasoning_output_tokens: 120, total_tokens: 12800 },
          model_context_window: 475000,
        },
        rate_limits: {
          primary: { used_percent: 18, window_minutes: 300, resets_in_seconds: 3600 },
          secondary: { used_percent: 4, window_minutes: 10080, resets_in_seconds: 300000 },
        },
      },
    }),
  ].join('\n') + '\n',
  'utf8',
)

const ledger = join(root, 'ledger.json')
let adapter
apply(
  {
    logger: { info() {}, warn() {} },
    llm: { registerAdapter: (_routes, value) => { adapter = value } },
    inject: (_deps, cb) => cb({ tools: { register() {} }, webServer: { register: () => () => {} }, effect() {} }),
    effect() {},
  },
  {
    cwd: root,
    usageFile: ledger,
    codexUsageDir: join(root, 'codex', 'sessions'),
    plan: { grok: { weeklyPremium: { usedPercent: 1, resetAt: '2026-10-23T15:13:00Z' } } },
    grokUsageDir: join(root, 'empty-grok'),
    providers: {
      omp: false,
      hermes: false,
      grok: { bin: process.execPath, models: ['grok-4.7'], statusArgs: ['-e', 'process.exit(0)'] },
      codex: { bin: process.execPath, models: ['gpt-6.1-sol'], statusArgs: ['-e', 'process.exit(0)'] },
      opencode: {
        bin: process.execPath, models: ['opencode/free'], statusArgs: ['-e', 'process.exit(0)'],
        statsArgs: ['-e', 'console.log(JSON.stringify({tokens:{input:0,output:0},models:[],activity:[]}))'],
      },
    },
  },
)

const payload = await describeRoutes(adapter, adapter.ledger, 7)
assertEqual(payload.cliUsage.codex.available, true, 'the payload carries codex usage')
assertEqual(payload.cliUsage.codex.limits.primary.usedPercent, 18, 'the payload carries the 5-hour limit')
assertEqual(payload.plans.grokWeekly.usedPercent, 1, 'the payload carries the configured Grok weekly limit')

// Fields nothing in either half reads are gone from the served view.
for (const gone of ['recentSessions', 'signInText', 'signInNote', 'subagents', 'streak']) {
  assert(!(gone in payload.cliUsage.codex), `the codex view does not carry the unused "${gone}" field`)
}
assert(
  payload.routes.every((route) => route.models.every((model) => !('contextWindows' in model))),
  'model limits carry one context window, not an unused list',
)

// Load client.js the way the harness does, with a React stub that records the
// tree and keeps each hook's state so a click can be followed.
globalThis.window = { __ModuleLoader__: { load: (mod) => { globalThis.__loaded = mod } } }
await import('../client.js')
const loaded = globalThis.__loaded
assert(typeof loaded?.factory === 'function', 'client.js registers a module factory')

/** A fresh React stub; `overrides` seeds hook slots by index. */
function makeReact(overrides = {}) {
  const cells = new Map()
  const effects = []
  let slot = 0
  const React = {
    ...RealReact,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat().filter((child) => child != null && child !== false) }),
    useState: (initial) => {
      const key = slot++
      if (!cells.has(key)) cells.set(key, { value: key in overrides ? overrides[key] : initial })
      const cell = cells.get(key)
      return [
        cell.value,
        (next) => {
          cell.value = typeof next === 'function' ? next(cell.value) : next
        },
      ]
    },
    useEffect: (fn) => { effects.push(fn) },
    // The shared accounts hook uses memo/callback/id primitives. The stub has
    // no scheduler, so identity is enough and it must never reach RealReact
    // (which would require a renderer on this plain function call).
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useId: () => 'client-test',
    useRef: (initial) => {
      const key = slot++
      if (!cells.has(key)) cells.set(key, { current: initial })
      return cells.get(key)
    },
  }
  return { React, cells, effects, reset: () => { slot = 0 } }
}

function loadClient(overrides) {
  const stub = makeReact(overrides)
  const exportsObj = loaded.factory((id) => {
    if (id === 'react') return stub.React
    if (id === 'react/jsx-runtime') return JSX
    if (id === 'react-dom') return ReactDOM
    throw new Error(`unexpected require: ${id}`)
  })
  return { exportsObj, cells: stub.cells, effects: stub.effects, reset: stub.reset }
}

const first = loadClient({ 0: { status: 'ready', data: payload } })
assert(typeof first.exportsObj.apply === 'function', 'the client exports apply')
assertEqual(first.exportsObj.inject, ['slots'], 'the client injects the slots service')
const registered = [], disposed = []
const cleanup = []
first.exportsObj.apply({
  effect(fn) { cleanup.push(fn()) },
  slots: {
    inject(_slot, fn) { return fn() },
    register(info, component) { registered.push({ info, component }); return () => disposed.push(info.id) },
  },
})
assertEqual(registered.map(({ info }) => info.name), ['plugins.item', 'settings.section'], 'both browser slots are registered')
assertEqual(new Set(registered.map(({ info }) => info.id)).size, 2, 'browser slots use distinct ids')
for (const dispose of cleanup) dispose()
assertEqual(disposed.length, 2, 'browser slots dispose cleanly')

function render(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(render).join('')
  if (node.props?.onDaysChange) return '<usage-explorer>Shared analytics</usage-explorer>'
  if (typeof node.type === 'function') return render(node.type({ ...node.props, children: node.children }))
  const { type, props, children } = node
  const attrs = Object.entries(props ?? {})
    .filter(([key, value]) => key !== 'children' && typeof value !== 'object' && value != null)
    .map(([key, value]) => ` ${key}="${String(value).replace(/"/g, '')}"`)
    .join('')
  return `<${type}${attrs}>${children.map(render).join('')}</${type}>`
}

const tree = (client) => {
  client.reset()
  return client.exportsObj.LlmCliPage({ view: 'full' })
}
const pageOf = (client) => render(tree(client))
const walk = (node, found = []) => {
  if (node == null || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) walk(child, found)
    return found
  }
  found.push(node)
  walk(node.children, found)
  return found
}
const buttonNamed = (node, label) => walk(node).find((element) => element.type === 'button' && element.children.includes(label))

const html = pageOf(first)
const explorer = walk(tree(first)).find(node => node.props?.onDaysChange)
assertEqual(explorer.props.data, payload, 'shared analytics receives the authenticated host payload')
explorer.props.onRefresh()
assertEqual(first.cells.get(5).current, true, 'manual refresh requests a forced source reread')
explorer.props.onDaysChange(7 / 24)
assertEqual(first.cells.get(3).value, 7 / 24, 'the shared 7h control updates the host query window')
first.reset()
const summaryHtml = render(first.exportsObj.LlmCliPage({ view: 'summary' }))
assert(summaryHtml.startsWith('<span') && !/<svg|<table/.test(summaryHtml), 'summary is one line without charts or tables')
assert(html.includes('usage-explorer') && html.includes('Host management'), 'analytics and management share the host page')
assert(html.includes('This Harness · All time') && html.includes('regardless of the selected date range'), 'the redesign preserves the lifetime scope of Harness totals')

// --- The update action is offered only where it can actually run. A remote
// reader gets the version check without the token, so the button must not
// appear and then do nothing.
const updateView = (overrides) => ({
  status: 'ready',
  data: {
    current: '0.7.0',
    latest: '0.8.0',
    updateAvailable: true,
    canApply: true,
    install: { method: 'git', detail: '/tmp/checkout' },
    autoUpdate: false,
    restartRequired: false,
    lastResult: null,
    ...overrides,
  },
})

const remote = loadClient({ 0: { status: 'ready', data: payload }, 4: updateView({ actionToken: '' }) })
const remoteHtml = pageOf(remote)
assert(remoteHtml.includes('Check for updates'), 'the version check is offered to a remote reader')
assert(!remoteHtml.includes('Update now'), 'a reader without the action token is not offered the update button')

const local = loadClient({ 0: { status: 'ready', data: payload }, 4: updateView({ actionToken: 'tok-1234' }) })
const localTree = tree(local)
assert(render(localTree).includes('Update now'), 'a loopback reader is offered the update button')
assertEqual(local.cells.get(4).value.status, 'ready', 'the update view starts ready')

// A refused action surfaces as an error instead of being stored as a result.
const savedFetch = globalThis.fetch
const inline = loadClient()
try {
  tree(inline)
  const usageEffect = inline.effects[2]
  globalThis.fetch = async () => ({
    ok: false, status: 403, headers: { get: () => 'dashboard-token-unconfigured' },
  })
  usageEffect()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert(pageOf(inline).includes('dashboardToken'), 'missing configuration tells the admin what to set')
  assert(!pageOf(inline).includes('<form'), 'missing configuration does not offer a sign-in form')

  globalThis.fetch = async () => ({
    ok: false, status: 403, headers: { get: () => 'dashboard-token-required' },
  })
  usageEffect()
  await new Promise(resolve => setTimeout(resolve, 0))
  globalThis.window.location = { protocol: 'http:' }
  assert(pageOf(inline).includes('over HTTPS'), 'HTTP readers get instructions to use HTTPS')
  assert(!pageOf(inline).includes('<form'), 'the dashboard does not ask for a token over HTTP')
  delete globalThis.window.location
  const form = walk(tree(inline)).find(element => element.type === 'form')
  assert(form, 'a configured remote dashboard offers a token form in the panel')
  let request
  globalThis.fetch = async (url, options) => {
    request = { url, ...options }
    return { ok: true, json: async () => payload }
  }
  form.props.onSubmit({ preventDefault() {}, currentTarget: { elements: { dashboardToken: { value: 'test-dashboard-secret' } } } })
  inline.effects.length = 0
  tree(inline)
  inline.effects[2]()
  await new Promise(resolve => setTimeout(resolve, 0))
  assertEqual(request.headers['x-llm-cli-token'], 'test-dashboard-secret', 'the inline form authenticates using a header')
  assertEqual(request.headers['x-llm-cli-remember'], '1', 'the inline form opts into the dashboard cookie')
  assert(!request.url.includes('test-dashboard-secret'), 'the secret is not in the URL')
  assert(pageOf(inline).includes('usage-explorer'), 'successful access opens the charts in the same panel')
} finally {
  delete globalThis.window.location
  globalThis.fetch = savedFetch
}

try {
  globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({ error: 'forbidden' }) })
  buttonNamed(localTree, 'Update now').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assertEqual(local.cells.get(4).value.status, 'error', 'a refused update becomes an error, not a result')
  assert(/HTTP 403/.test(local.cells.get(4).value.error), `the error names the status (got: ${local.cells.get(4).value.error})`)

  // A successful action records what ran and asks for a restart.
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, command: 'npm install x', output: 'added 1 package', restartRequired: true, status: { current: '0.8.0', canApply: true } }),
  })
  buttonNamed(localTree, 'Update now').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const done = local.cells.get(4).value
  assertEqual(done.status, 'ready', 'a successful update returns to ready')
  assertEqual(done.data.restartRequired, true, 'the view asks for a restart')
  assertEqual(done.data.lastResult.ok, true, 'the result records that the command worked')
  assertEqual(done.data.current, '0.8.0', 'the host status is merged back in')
} finally {
  globalThis.fetch = savedFetch
}

const account = loadClient({
  0:{status:'ready',data:payload},
  6:{actionToken:'fixture-setup-token',providers:payload.routes.map(route=>({id:route.id,installed:route.id!=='codex'}))},
  7:{grok:{pending:true,url:'https://example.test/device',code:'TEST-1234'}},
})
const accountTree=tree(account),accountHtml=render(accountTree)
assert(accountHtml.includes('CLI setup and sign-in'),'the page offers real host setup controls')
assert(accountHtml.includes('TEST-1234')&&accountHtml.includes('Open sign-in page'),'a pending login displays its actual instruction')
assert(buttonNamed(accountTree,'Install CLI')&&buttonNamed(accountTree,'Cancel sign-in'),'missing CLI and pending login have distinct actions')
try{
 let request
 globalThis.fetch=async(url,options)=>{request={url,...options};return{ok:true,json:async()=>({installed:true,installing:false})}}
 buttonNamed(accountTree,'Install CLI').props.onClick()
 await new Promise(resolve=>setTimeout(resolve,0))
 assertEqual(request.url,'/llm-cli/setup','setup actions call the host endpoint')
 assertEqual(JSON.parse(request.body),{provider:'codex',action:'install'},'the clicked route and action reach the host')
 assertEqual(request.headers['x-llm-cli-setup'],'fixture-setup-token','the host action is authenticated')
 assertEqual(account.cells.get(7).value.codex.installed,true,'successful installation updates the route state')
}finally{globalThis.fetch=savedFetch}

const optionalPayload=structuredClone(payload)
optionalPayload.routes=optionalPayload.routes.filter(route=>route.id==='opencode').map(route=>({...route,signedIn:false,signInOptional:true}))
const optionalClient=loadClient({0:{status:'ready',data:optionalPayload},6:{actionToken:'fixture',providers:[{id:'opencode',installed:true}]}})
assert(pageOf(optionalClient).includes('Sign in'),'a signed-out optional route offers a Sign in action')
assert(!pageOf(optionalClient).includes('Sign-in optional'),'the status wording is replaced by the action')
const unknownPayload=structuredClone(optionalPayload);unknownPayload.routes[0].signedIn=null
const unknownPage=pageOf(loadClient({0:{status:'ready',data:unknownPayload},6:{actionToken:'fixture',providers:[{id:'opencode',installed:true}]}}))
assert(unknownPage.includes('Sign in'),'an unknown setup status still offers a Sign in action')
assert(!unknownPage.includes('Sign-in unknown'),'unknown status is not shown as a separate label')

// Refresh must replace an earlier action status once the host sees a new login.
const freshPayload=structuredClone(payload);freshPayload.routes.forEach(route=>{route.signedIn=true})
const staleClient=loadClient({0:{status:'ready',data:payload},7:{codex:{signedIn:false,pending:false}}})
tree(staleClient)
try {
 globalThis.fetch=async()=>({ok:true,json:async()=>freshPayload})
 const cleanupUsage=staleClient.effects[2]()
 await new Promise(resolve=>setTimeout(resolve,0))
 assertEqual(staleClient.cells.get(7).value.codex.signedIn,true,'a refreshed host status replaces the stale setup action result')
 cleanupUsage()
} finally { globalThis.fetch=savedFetch }

rmSync(root, { recursive: true, force: true })
console.log('ok  client.test')
