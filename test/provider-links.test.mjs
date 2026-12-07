/**
 * Provider-link core: the default link each CLI exposes, per-link sign-in and
 * sign-out, the compatibility keys, the route-facts JSON, the setup actions,
 * and the tool surface. No real CLI, network, or account is used.
 */
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SignInManager, buildTools, createProviderSignoutConfirm, providerLinks } from '../index.js'
import { mount } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const stub = join(here, 'stubs', 'stub-cli.mjs')
const flag = join(tmpdir(), `dsh-provider-link-flag-${process.pid}`)
const claudeFlag = join(tmpdir(), `dsh-provider-link-claude-${process.pid}`)
rmSync(flag, { force: true })
rmSync(claudeFlag, { force: true })

// 1. The default link ids and the free/optional flags are stable.
assertEqual(providerLinks('codex')[0]?.id, 'codex-plan', 'Codex exposes its native plan')
assertEqual(providerLinks('grok')[0]?.id, 'grok-plan', 'Grok exposes its native plan')
assertEqual(providerLinks('opencode')[0]?.id, 'opencode-console', 'OpenCode keeps its Console link')
assertEqual(providerLinks('opencode')[0]?.optional, true, 'OpenCode is usable without a provider')
assertEqual(providerLinks('omp')[0]?.optional, true, 'OMP is usable without a provider')
assertEqual(providerLinks('hermes')[0]?.optional, true, 'Hermes is usable without a provider')
assertEqual(providerLinks('codex')[0]?.optional, false, 'Codex still requires its account')
assertEqual(providerLinks('grok')[0]?.optional, false, 'Grok still requires its account')

// 2. A default link signs in, settles, and signs out through its own commands.
const manager = new SignInManager({
  cwd: here,
  providers: {
    grok: {
      bin: process.execPath,
      links: [{
        id: 'grok-plan',
        label: 'Grok plan',
        provider: 'xai',
        default: true,
        loginArgs: [stub, 'login', flag],
        logoutArgs: [stub, 'logout', flag],
        statusArgs: [stub, 'models', flag],
        signedIn: (out) => /logged in/i.test(out) && !/not authenticated/i.test(out),
      }],
    },
  },
})

assertEqual((await manager.status('grok', 'grok-plan')).signedIn, false, 'the link starts signed out')
const started = await manager.start('grok', 'grok-plan')
assertMatch(started.code ?? started.url ?? '', /TEST-1234/, 'the link returns its device code')
assert(manager.pending.has('grok'), 'a default link keeps the provider compatibility key')
assertEqual((await manager.settle('grok', 15000, 'grok-plan')).signedIn, true, 'the link settles signed in')
const signedOut = await manager.signOut('grok', 'grok-plan')
assertEqual(signedOut.signedIn, false, 'the link signs out')
assertEqual(signedOut.link, 'grok-plan', 'the sign-out result names the link')
assertMatch(signedOut.output ?? '', /Logged out|Signed out/i, 'the CLI sign-out output is relayed')
rmSync(flag, { force: true })

// 3. A second link gets its own pending key and never reuses the default.
const multi = new SignInManager({
  cwd: here,
  providers: {
    omp: {
      bin: process.execPath,
      links: [
        {
          id: 'omp-default',
          label: 'OMP account',
          provider: 'openai-codex',
          default: true,
          loginArgs: [stub, 'login', flag],
          statusArgs: [stub, 'models', flag],
          signedIn: (out) => /logged in/i.test(out),
        },
        {
          id: 'claude-plan',
          label: 'Claude plan',
          provider: 'anthropic',
          loginArgs: [stub, 'login', claudeFlag],
          statusArgs: [stub, 'models', claudeFlag],
          signedIn: (out) => /logged in/i.test(out),
        },
      ],
    },
  },
})
const claudeStarted = await multi.start('omp', 'claude-plan')
assertMatch(claudeStarted.code ?? claudeStarted.url ?? '', /TEST-1234/, 'the second link returns its code')
assertEqual(multi.pending.has('omp'), false, 'the second link does not occupy the default key')
assert(multi.pending.has('omp:claude-plan'), 'the second link has its own pending key')
const claudeEntry = multi.pending.get('omp:claude-plan')
assertEqual(multi.cancel('omp', 'claude-plan'), true, 'the second link can be cancelled by link id')
await claudeEntry.done
assertEqual(multi.pending.size, 0, 'cancelling the second link releases its entry')
let unknownLink
try { multi.routeFor('omp', 'not-a-link') } catch (error) { unknownLink = error.message }
assertMatch(unknownLink ?? '', /no provider link "not-a-link"/, 'an unknown link fails clearly')

// 4. The tool surface exposes sign-out per link, but only behind host approval.
const tools = buildTools(manager)
const signoutTool = tools.find((tool) => tool.name === 'provider_signout')
assert(signoutTool, 'provider_signout is registered')
assert(tools.some((tool) => tool.name === 'provider_signin' && tool.parameters.properties.link), 'sign-in accepts a link id')

const agent = { session: { header: { origin: 'root' } } }
const signal = new AbortController().signal
const signoutCalls = []
const fakeManager = {
  async signOut(provider, link) {
    signoutCalls.push({ provider, link })
    return { output: 'Logged out.' }
  },
}
const signoutToolWith = (confirm) =>
  buildTools(fakeManager, confirm).find((tool) => tool.name === 'provider_signout')
const runSignout = (confirm, options = {}) =>
  signoutToolWith(confirm).execute(
    { provider: 'grok', link: 'grok-plan' },
    { agent: options.agent ?? agent, signal },
  )

// Approved: the real user-question adapter selects the approve label once.
const asks = []
const userQuestions = {
  async ask(request) {
    asks.push(request)
    return { answers: [{ id: request.questions[0].id, selected: ['Sign out'] }] }
  },
}
const approved = await runSignout(createProviderSignoutConfirm(userQuestions))
assertMatch(approved, /Logged out/i, 'an approved sign-out runs the link command')
assertEqual(signoutCalls.length, 1, 'an approved sign-out removes the credential once')
assertEqual(signoutCalls[0].link, 'grok-plan', 'the approved sign-out keeps the requested link')
assertEqual(asks.length, 1, 'the tool asks one approval question')
assertEqual(asks[0].agent, agent, 'the question is routed to the invoking agent')
assertEqual(asks[0].signal, signal, 'the tool forwards the execution signal')
assertEqual(asks[0].questions[0].intent.kind, 'approval', 'the question is an approval card')
assertEqual(asks[0].questions[0].intent.approve, 'Sign out', 'the approve label is explicit')

// Rejected: no signOut call, and the model gets an actionable cancellation.
const rejected = await runSignout(createProviderSignoutConfirm({
  async ask(request) {
    return { answers: [{ id: request.questions[0].id, selected: ['Cancel'] }] }
  },
}))
assertMatch(rejected, /Sign-out cancelled/i, 'a rejected sign-out explains the cancellation')
assertMatch(rejected, /ask the user to approve/i, 'the refusal tells the model how to proceed')
assertEqual(signoutCalls.length, 1, 'a rejected sign-out removes nothing')

// A subagent caller is refused before the question is ever asked.
const subagentAsks = []
const subagent = { session: { header: { origin: 'subagent' } } }
const subagentResult = await runSignout(createProviderSignoutConfirm({
  async ask(request) {
    subagentAsks.push(request)
    return { answers: [{ id: request.questions[0].id, selected: ['Sign out'] }] }
  },
}), { agent: subagent })
assertMatch(subagentResult, /Sign-out cancelled/i, 'a subagent sign-out is refused')
assertEqual(subagentAsks.length, 0, 'a subagent never reaches the approval UI')
assertEqual(signoutCalls.length, 1, 'a subagent sign-out removes nothing')

// A host without the user-question service refuses rather than removing anything.
const missingService = await runSignout(createProviderSignoutConfirm(undefined))
assertMatch(missingService, /Sign-out cancelled/i, 'a missing userQuestions service fails closed')
assertEqual(signoutCalls.length, 1, 'a missing service removes nothing')

// A throwing approval backend fails closed.
const throwing = await runSignout(createProviderSignoutConfirm({
  async ask() { throw new Error('approval unavailable') },
}))
assertMatch(throwing, /Sign-out cancelled/i, 'a failing approval request fails closed')
assertEqual(signoutCalls.length, 1, 'a failing approval request removes nothing')

// A human who never answers fails closed too.
const timedOut = await runSignout(createProviderSignoutConfirm({ ask: () => new Promise(() => {}) }, 10))
assertMatch(timedOut, /Sign-out cancelled/i, 'a timed-out approval fails closed')
assertEqual(signoutCalls.length, 1, 'a timed-out approval removes nothing')

// 5. Route facts expose the link and keep the free/optional contract.
const mounted = mount({
  providers: {
    grok: false,
    codex: false,
    omp: false,
    hermes: false,
    opencode: {
      bin: process.execPath,
      models: ['opencode/deepseek-v4.1-flash-free'],
      statusArgs: ['-e', "console.log('OpenCode  Personal  stored')"],
      readModels: () => [],
    },
  },
})
const facts = await mounted.adapter.routeFacts()
const opencode = facts.find((route) => route.id === 'opencode')
assert(opencode, 'OpenCode route facts are present')
assertEqual(opencode.signInOptional, true, 'route facts mark OpenCode optional')
assertEqual(opencode.links?.[0]?.id, 'opencode-console', 'route facts expose the Console link')
assertEqual(opencode.links?.[0]?.optional, true, 'the link carries the optional flag')
assertEqual(opencode.links?.[0]?.signedIn, true, 'the stored credential is reported on the link')

// 6. Setup advertises links and accepts the link/unlink aliases.
const setup = mounted.webRoutes.find((route) => route.path === '/llm-cli/setup.json')
const action = mounted.webRoutes.find((route) => route.path === '/llm-cli/setup')
assert(setup && action, 'setup status and actions are registered')
async function call(route, { address = '127.0.0.1', method = 'GET', body = '', token } = {}) {
  const response = { status: 0, body: '', writeHead(code) { this.status = code }, end(value) { this.body = String(value) } }
  await route.handler({ url: route.path, method, body, headers: { 'x-llm-cli-setup': token }, socket: { remoteAddress: address } }, response)
  return response
}
const view = JSON.parse((await call(setup)).body)
const opencodeSetup = view.providers.find((row) => row.id === 'opencode')
assertEqual(opencodeSetup?.links?.[0]?.id, 'opencode-console', 'setup.json advertises the provider links')
const linked = await call(action, { method: 'POST', token: view.actionToken, body: JSON.stringify({ provider: 'opencode', action: 'link', link: 'opencode-console' }) })
assertEqual(linked.status, 200, 'the setup link action is accepted')
assertEqual(JSON.parse(linked.body).signedIn, true, 'an already signed-in link is reused')
const unlinked = await call(action, { method: 'POST', token: view.actionToken, body: JSON.stringify({ provider: 'grok', action: 'unlink', link: 'grok-plan' }) })
assertEqual(unlinked.status, 400, 'an unknown route cannot be unlinked')
// 7. Route facts never copy link argv. An owner can put a flag/secret in a
// route override; `/llm-cli/usage.json` readers must not see it.
const routeSecret = 'route-override-secret-9d1f'
const secretMount = mount({
  dashboardToken: 's'.repeat(32),
  providers: {
    grok: false,
    codex: false,
    omp: false,
    hermes: false,
    opencode: {
      bin: process.execPath,
      statusArgs: ['-e', "console.log('OpenCode  Personal  stored')"],
      readModels: () => [],
      links: [{
        id: 'secret-link',
        label: 'Secret link',
        provider: 'opencode',
        kind: 'api-key',
        default: true,
        note: 'A test link with a secret argv.',
        quota: 'opencode',
        loginArgs: ['auth', 'login', 'opencode', '--token', routeSecret],
        statusArgs: ['auth', 'list', '--token', routeSecret],
      }],
    },
  },
})
const secretFacts = await secretMount.adapter.routeFacts()
const secretRoute = secretFacts.find((route) => route.id === 'opencode')
assertEqual(secretRoute.links?.[0]?.id, 'secret-link', 'route facts still expose the safe link fields')
assert(!('loginArgs' in secretRoute.links[0]) && !('statusArgs' in secretRoute.links[0]), 'route facts omit link argv entirely')
assert(!JSON.stringify(secretFacts).includes(routeSecret), 'route facts never echo a secret-bearing override')
const usageJson = secretMount.webRoutes.find((route) => route.path === '/llm-cli/usage.json')
assert(usageJson, 'the usage.json route is registered')
const usageResponse = { status: 0, body: '', writeHead(code) { this.status = code }, end(value) { this.body = String(value) } }
await usageJson.handler({
  url: '/llm-cli/usage.json',
  method: 'GET',
  headers: {},
  socket: { remoteAddress: '127.0.0.1' },
}, usageResponse)
assertEqual(usageResponse.status, 200, 'usage.json renders for a local reader')
assert(!usageResponse.body.includes(routeSecret), 'usage.json never echoes a secret-bearing override')

console.log('ok  provider-links.test')