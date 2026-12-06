/**
 * Provider-link core: the default link each CLI exposes, per-link sign-in and
 * sign-out, the compatibility keys, the route-facts JSON, the setup actions,
 * and the tool surface. No real CLI, network, or account is used.
 */
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SignInManager, buildTools, providerLinks } from '../index.js'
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

// 4. The tool surface exposes sign-out per link.
const tools = buildTools(manager)
const signoutTool = tools.find((tool) => tool.name === 'provider_signout')
assert(signoutTool, 'provider_signout is registered')
const toolResult = await signoutTool.execute({ provider: 'grok', link: 'grok-plan' })
assertMatch(toolResult, /Logged out|Signed out/i, 'the sign-out tool runs the link command')
assert(tools.some((tool) => tool.name === 'provider_signin' && tool.parameters.properties.link), 'sign-in accepts a link id')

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
console.log('ok  provider-links.test')