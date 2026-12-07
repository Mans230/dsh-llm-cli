/**
 * Per-CLI provider-link adapters: the curated link matrix for all five CLIs,
 * link-specific status, and sign-out that removes only the named provider.
 * Stub CLIs own the fake credential store; no real CLI or account is used.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SignInManager, providerLinks } from '../index.js'
import { mount } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const stub = join(here, 'stubs', 'adapter-stub.mjs')
const dir = mkdtempSync(join(tmpdir(), 'dsh-provider-link-adapters-'))

function linksOf(provider) {
  return Object.fromEntries(providerLinks(provider).map((link) => [link.id, link]))
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function calls(file) {
  try {
    return readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function managerFor(provider, state, stateFile, logFile) {
  writeFileSync(stateFile, JSON.stringify(state, null, 2))
  writeFileSync(logFile, '')
  return new SignInManager({
    cwd: here,
    providers: {
      [provider]: {
        bin: process.execPath,
        binArgs: [stub, stateFile, logFile],
        configPath: join(dir, `${provider}-missing.yml`),
      },
    },
  })
}

try {
  // 1. The exact link matrix: ids, labels, providers, kinds and defaults.
  const expected = {
    codex: [['codex-plan', 'Codex plan']],
    grok: [['grok-plan', 'Grok plan']],
    opencode: [
      ['opencode-console', 'OpenCode account'],
      ['opencode-go', 'OpenCode Go / Go Plus'],
      ['codex-plan', 'Codex plan'],
      ['claude-api', 'Claude (Anthropic API key)'],
    ],
    omp: [
      ['codex-plan', 'Codex plan'],
      ['claude-plan', 'Claude plan'],
      ['grok-plan', 'Grok plan'],
      ['opencode-go', 'OpenCode Go'],
    ],
    hermes: [
      ['codex-plan', 'Codex plan'],
      ['claude-plan', 'Claude plan'],
      ['nous-portal', 'Nous Portal'],
      ['openrouter', 'OpenRouter'],
      ['opencode-go', 'OpenCode Go'],
    ],
  }
  for (const [provider, rows] of Object.entries(expected)) {
    const links = providerLinks(provider)
    assertEqual(links.map((link) => [link.id, link.label]), rows, `${provider} exposes exactly its supported links`)
    assertEqual(links.filter((link) => link.default === true).length, 1, `${provider} has one default link`)
    assertEqual(links[0].default, true, `${provider} puts its default link first`)
    for (const link of links) {
      assert(typeof link.provider === 'string' && link.provider.length > 0, `${provider}/${link.id} names a provider id`)
      assert(link.kind === 'oauth' || link.kind === 'api-key', `${provider}/${link.id} declares oauth or api-key`)
      assert(typeof link.note === 'string' && link.note.length > 0, `${provider}/${link.id} has a note`)
      assert(typeof link.quota === 'string' && link.quota.length > 0, `${provider}/${link.id} names a quota source`)
    }
  }

  // Codex and Grok cannot link the other CLI's accounts.
  assert(!providerLinks('codex').some((link) => link.provider === 'anthropic' || /claude/i.test(link.label)), 'Codex exposes no Claude link')
  assert(!providerLinks('grok').some((link) => link.provider === 'openai' || /codex/i.test(link.label)), 'Grok exposes no Codex link')
  assert(!providerLinks('grok').some((link) => link.provider === 'anthropic' || /claude/i.test(link.label)), 'Grok exposes no Claude link')

  // OpenCode links use the OpenCode CLI's own account surface.
  const opencode = linksOf('opencode')
  assertMatch(opencode['opencode-console'].label, /OpenCode/, 'the Console link names OpenCode')
  assertEqual(opencode['opencode-go'].label, 'OpenCode Go / Go Plus', 'the Go link names both plans')
  assertEqual(opencode['opencode-go'].provider, 'opencode', 'OpenCode Go signs in through the opencode integration')
  assertEqual(opencode['opencode-go'].kind, 'oauth', 'OpenCode Go uses the OpenCode device login')
  assertEqual(opencode['opencode-go'].loginArgs, ['auth', 'login', 'opencode', '--method', 'device', '--standalone'], 'OpenCode Go uses auth login opencode --method device')
  assertEqual(opencode['opencode-go'].quota, 'opencode-go', 'OpenCode Go keeps the opencode-go quota id')
  assertEqual(opencode['opencode-go'].readOnly, true, 'OpenCode Go is read-only because it shares the Console credential')
  assertMatch(opencode['opencode-go'].manageNote ?? '', /OpenCode Console credential.*manage it from OpenCode/, 'the read-only link explains where to manage the credential')
  assertEqual(opencode['opencode-console'].readOnly, false, 'the Console link stays writable')
  assertEqual(opencode['codex-plan'].provider, 'openai', 'OpenCode Codex uses the openai provider')
  const codexMethod = opencode['codex-plan'].loginArgs[opencode['codex-plan'].loginArgs.indexOf('--method') + 1]
  assertEqual(codexMethod, 'chatgpt-headless', 'OpenCode Codex uses the headless ChatGPT method')
  assert(opencode['codex-plan'].note.length > 0, 'OpenCode Codex documents its independent credential')
  assertEqual(opencode['claude-api'].kind, 'api-key', 'OpenCode Claude is an API key link')
  assertMatch(opencode['claude-api'].label, /API key/, 'OpenCode Claude is labelled as an API key')
  assert(!/plan/i.test(opencode['claude-api'].label), 'OpenCode never calls Claude a plan')

  // OMP and Hermes use each CLI's documented provider ids and login verbs.
  const omp = linksOf('omp')
  assertEqual(omp['codex-plan'].provider, 'openai-codex', 'OMP Codex uses openai-codex')
  assertEqual(omp['claude-plan'].provider, 'anthropic', 'OMP Claude uses anthropic')
  assertEqual(omp['grok-plan'].provider, 'xai-oauth', 'OMP Grok uses the SuperGrok OAuth provider')
  assertEqual(omp['grok-plan'].loginArgs, ['login', 'xai-oauth'], 'OMP Grok logs in with omp login xai-oauth')
  assertEqual(omp['opencode-go'].provider, 'opencode-go', 'OMP OpenCode Go uses opencode-go')
  for (const link of Object.values(omp)) {
    assertEqual(link.loginArgs[0], 'login', `OMP ${link.id} logs in with omp login`)
    assertEqual(link.loginArgs[1]?.replace(/-device$/, ''), link.provider, `OMP ${link.id} names its provider`)
  }
  const hermes = linksOf('hermes')
  assertEqual(hermes['nous-portal'].provider, 'nous', 'Hermes Nous uses the nous provider')
  assertEqual(hermes['nous-portal'].loginArgs, ['auth', 'add', 'nous', '--type', 'oauth', '--no-browser'], 'Hermes Nous runs auth add nous')
  assertEqual(hermes['nous-portal'].quota, 'nous', 'Hermes Nous keeps the nous quota id')
  assertEqual(hermes['openrouter'].kind, 'api-key', 'Hermes OpenRouter is an API key link')
  assertEqual(hermes['openrouter'].loginArgs, ['auth', 'add', 'openrouter', '--type', 'api-key'], 'Hermes OpenRouter adds an API key')
  assertEqual(hermes['opencode-go'].provider, 'opencode-go', 'Hermes OpenCode Go uses opencode-go')
  assertEqual(hermes['opencode-go'].loginArgs, ['auth', 'add', 'opencode-go', '--type', 'api-key'], 'Hermes OpenCode Go adds an API key')
  assert(!JSON.stringify(providerLinks('hermes')).includes('@'), 'Hermes link state carries no email addresses')
  assert(!/accountId|orgId/i.test(JSON.stringify(providerLinks('omp'))), 'OMP link state carries no account or org ids')

  // 2. One status probe serves every link on a CLI.
  const probeStateFile = join(dir, 'opencode-probe-state.json')
  const probeLog = join(dir, 'opencode-probe-calls.jsonl')
  const probeState = {
    opencode: {
      rows: [
        { target: 'OpenCode', credential: 'Personal' },
        { target: 'OpenAI', credential: 'OpenAI 4' },
        { target: 'Anthropic', credential: 'work' },
      ],
    },
  }
  const probeManager = managerFor('opencode', probeState, probeStateFile, probeLog)
  writeFileSync(probeLog, '')
  const probeStatuses = await probeManager.statuses('opencode')
  assertEqual(probeStatuses.map((status) => [status.link, status.signedIn]), [
    ['opencode-console', true],
    ['opencode-go', true],
    ['codex-plan', true],
    ['claude-api', true],
  ], 'the snapshot answers every OpenCode link')
  assertEqual(calls(probeLog).filter((entry) => entry.argv?.[0] === 'auth' && entry.argv?.[1] === 'list').length, 1, 'one auth list probe serves all OpenCode links')
  // A warm snapshot is reused instead of spawning again.
  await probeManager.statuses('opencode')
  assertEqual(calls(probeLog).filter((entry) => entry.argv?.[0] === 'auth' && entry.argv?.[1] === 'list').length, 1, 'the warm status snapshot is reused')

  // 3. OpenCode sign-out removes only the named target; status stays per-link.
  const opencodeStateFile = join(dir, 'opencode-state.json')
  const opencodeLog = join(dir, 'opencode-calls.jsonl')
  const opencodeState = {
    opencode: {
      rows: [
        { target: 'OpenCode', credential: 'Personal' },
        { target: 'OpenAI', credential: 'OpenAI 4' },
        { target: 'Anthropic', credential: 'work' },
      ],
    },
  }
  const opencodeManager = managerFor('opencode', opencodeState, opencodeStateFile, opencodeLog)
  let credentialChanges = 0
  opencodeManager.onCredentialsChanged = () => { credentialChanges += 1 }
  writeFileSync(opencodeLog, '')
  assertEqual((await opencodeManager.status('opencode', 'opencode-go')).signedIn, true, 'OpenCode Go starts signed in')
  assertEqual((await opencodeManager.status('opencode', 'codex-plan')).signedIn, true, 'OpenCode Codex starts signed in')
  const codexSignedOut = await opencodeManager.signOut('opencode', 'codex-plan')
  assertEqual(codexSignedOut.removed, 1, 'only the OpenCode Codex credential is removed')
  assertEqual(credentialChanges, 1, 'a completed sign-out notifies the host of the credential change')
  const opencodeLogouts = calls(opencodeLog)
    .filter((entry) => entry.argv?.[0] === 'auth' && entry.argv?.[1] === 'logout')
    .map((entry) => entry.argv)
  assertEqual(opencodeLogouts, [['auth', 'logout', 'OpenAI', 'OpenAI 4']], 'OpenCode sign-out names only the Codex target')
  const afterCodex = readJson(opencodeStateFile).opencode.rows.map((row) => row.target)
  assertEqual(afterCodex.sort(), ['Anthropic', 'OpenCode'].sort(), 'the other OpenCode credentials are untouched')
  assertEqual((await opencodeManager.status('opencode', 'codex-plan')).signedIn, false, 'the Codex link reports signed out')
  assertEqual((await opencodeManager.status('opencode', 'opencode-console')).signedIn, true, 'the Console link stays signed in')
  assertEqual((await opencodeManager.status('opencode', 'opencode-go')).signedIn, true, 'the Go plan stays signed in')
  assertEqual((await opencodeManager.status('opencode', 'claude-api')).signedIn, true, 'the Claude API-key link stays signed in')

  // Go has no credential of its own: unlink must never remove the Console row.
  const beforeGo = readJson(opencodeStateFile).opencode.rows.map((row) => row.target).sort()
  let goUnlinkError
  try { await opencodeManager.signOut('opencode', 'opencode-go') } catch (error) { goUnlinkError = error.message }
  assertMatch(goUnlinkError ?? '', /read-only.*OpenCode Console credential/i, 'unlinking OpenCode Go is refused')
  assertEqual(credentialChanges, 1, 'a refused unlink does not report a credential change')
  assertEqual(readJson(opencodeStateFile).opencode.rows.map((row) => row.target).sort(), beforeGo, 'a refused Go unlink leaves every OpenCode row intact')
  assert(!calls(opencodeLog).some((entry) => entry.argv?.[0] === 'auth' && entry.argv?.[1] === 'logout' && entry.argv.includes('OpenCode')), 'no Go unlink is ever sent to the Console credential')
  assertEqual((await opencodeManager.status('opencode', 'opencode-go')).signedIn, true, 'the Go link still reflects the Console account')
  assertEqual((await opencodeManager.status('opencode', 'opencode-console')).signedIn, true, 'the Console credential survives a Go unlink')

  // Likewise, linking Go must not start the shared Console device login.
  let goLinkError
  try { await opencodeManager.start('opencode', 'opencode-go') } catch (error) { goLinkError = error.message }
  assertMatch(goLinkError ?? '', /read-only/i, 'linking OpenCode Go is refused')
  assert(!calls(opencodeLog).some((entry) => entry.argv?.[0] === 'auth' && entry.argv?.[1] === 'login'), 'a refused Go link starts no OpenCode login')

  // With no link named, the legacy route sign-out still clears the CLI store.
  const legacyOpenCode = managerFor('opencode', opencodeState, opencodeStateFile, opencodeLog)
  const allSignedOut = await legacyOpenCode.signOut('opencode')
  assertEqual(allSignedOut.removed, 3, 'a route sign-out with no link keeps the all-credentials behavior')
  assertEqual(readJson(opencodeStateFile).opencode.rows.length, 0, 'the legacy sign-out leaves no OpenCode credential')

  // 3. Hermes sign-out uses the link provider and clears that provider's pool.
  const hermesStateFile = join(dir, 'hermes-state.json')
  const hermesLog = join(dir, 'hermes-calls.jsonl')
  const hermesState = {
    hermes: {
      rows: [
        { provider: 'nous', id: 'aa11bb', label: 'me@example.com', type: 'device_code' },
        { provider: 'anthropic', id: 'cc22dd', label: 'work', type: 'api_key' },
      ],
      statuses: { nous: 'logged in', anthropic: 'logged in' },
    },
  }
  const hermesManager = managerFor('hermes', hermesState, hermesStateFile, hermesLog)
  writeFileSync(hermesLog, '')
  const hermesStatuses = await hermesManager.statuses('hermes')
  assertEqual(hermesStatuses.map((status) => [status.link, status.signedIn]), [
    ['codex-plan', false],
    ['claude-plan', true],
    ['nous-portal', true],
    ['openrouter', false],
    ['opencode-go', false],
  ], 'the snapshot answers every Hermes link')
  assertEqual(calls(hermesLog).filter((entry) => entry.argv?.[0] === 'auth' && entry.argv?.[1] === 'list' && entry.argv.length === 2).length, 1, 'one auth list probe serves all Hermes links')
  assertEqual((await hermesManager.status('hermes', 'nous-portal')).signedIn, true, 'Nous starts signed in')
  assertEqual((await hermesManager.status('hermes', 'claude-plan')).signedIn, true, 'Claude starts signed in')
  writeFileSync(hermesLog, '')
  const nousSignedOut = await hermesManager.signOut('hermes', 'nous-portal')
  assertEqual(nousSignedOut.removed, 1, 'Hermes removes the Nous pool credential')
  const hermesCalls = calls(hermesLog).filter((entry) => entry.argv?.[0] === 'auth').map((entry) => entry.argv)
  assertEqual(hermesCalls.filter((argv) => argv[1] === 'remove'), [['auth', 'remove', 'nous', 'aa11bb']], 'Hermes removes the pooled Nous row by id')
  assertEqual(hermesCalls.filter((argv) => argv[1] === 'logout'), [['auth', 'logout', 'nous']], 'Hermes logs out only the Nous provider')
  assert(!hermesCalls.some((argv) => argv.includes('anthropic')), 'Hermes never touches another provider')
  assertEqual(readJson(hermesStateFile).hermes.rows.map((row) => row.provider), ['anthropic'], 'the Anthropic pool row survives')
  assertEqual((await hermesManager.status('hermes', 'nous-portal')).signedIn, false, 'the Nous link reports signed out')
  assertEqual((await hermesManager.status('hermes', 'claude-plan')).signedIn, true, 'the Claude link stays signed in')

  // 4. OMP sign-out filters get_logout_accounts by the link provider.
  const ompStateFile = join(dir, 'omp-state.json')
  const ompLog = join(dir, 'omp-calls.jsonl')
  const ompState = {
    omp: {
      accounts: {
        'openai-codex': [{ credentialId: 1, provider: 'openai-codex', label: 'codex', type: 'oauth' }],
        anthropic: [{ credentialId: 2, provider: 'anthropic', label: 'claude', type: 'oauth' }],
        'opencode-go': [{ credentialId: 4, provider: 'opencode-go', label: 'go', type: 'api_key' }],
      },
    },
    ompModels: {
      'openai-codex': ['gpt-6.1-sol'],
      anthropic: ['claude-opus-4.5'],
    },
  }
  const ompManager = managerFor('omp', ompState, ompStateFile, ompLog)
  writeFileSync(ompLog, '')
  const ompStatuses = await ompManager.statuses('omp')
  assertEqual(ompStatuses.map((status) => [status.link, status.signedIn]), [
    ['codex-plan', true],
    ['claude-plan', true],
    ['grok-plan', false],
    ['opencode-go', false],
  ], 'the snapshot answers every OMP link')
  assertEqual(calls(ompLog).filter((entry) => entry.argv?.[0] === 'models').length, 1, 'one models probe serves all OMP links')
  assertEqual((await ompManager.status('omp', 'codex-plan')).signedIn, true, 'OMP Codex starts signed in')
  assertEqual((await ompManager.status('omp', 'claude-plan')).signedIn, true, 'OMP Claude starts signed in')
  assertEqual((await ompManager.status('omp', 'grok-plan')).signedIn, false, 'OMP Grok does not claim another link')
  writeFileSync(ompLog, '')
  const claudeSignedOut = await ompManager.signOut('omp', 'claude-plan')
  assertEqual(claudeSignedOut.removed, 1, 'OMP removes one provider credential')
  const ompRpc = calls(ompLog).filter((entry) => entry.rpc).map((entry) => entry.rpc)
  assertEqual(
    ompRpc.filter((message) => message.type === 'get_logout_accounts').map((message) => message.providerId),
    ['anthropic'],
    'OMP lists logout accounts for the link provider only',
  )
  assertEqual(
    ompRpc.filter((message) => message.type === 'logout').map((message) => [message.providerId, message.credentialId]),
    [['anthropic', 2]],
    'OMP logs out only the link credential',
  )
  assert(!ompRpc.some((message) => message.providerId === 'openai-codex'), 'OMP leaves the Codex credential alone')
  assertEqual(readJson(ompStateFile).omp.accounts.anthropic, undefined, 'the Anthropic credential is gone')
  assert(readJson(ompStateFile).omp.accounts['openai-codex'], 'the Codex credential survives')
  assertEqual((await ompManager.status('omp', 'claude-plan')).signedIn, false, 'the Claude link reports signed out')
  assertEqual((await ompManager.status('omp', 'codex-plan')).signedIn, true, 'the Codex link stays signed in')

  // 5. Hermes no-link status keeps main's `status --full` answer, even when the
  // signed-in provider has no curated link. Per-link status still uses auth list.
  const legacyStateFile = join(dir, 'hermes-legacy-state.json')
  const legacyLog = join(dir, 'hermes-legacy-calls.jsonl')
  const legacyManager = managerFor('hermes', {
    hermes: {
      rows: [{ provider: 'qwen', id: 'qw99zz', label: 'me@example.com', type: 'oauth' }],
      statuses: { qwen: 'logged in' },
    },
  }, legacyStateFile, legacyLog)
  writeFileSync(legacyLog, '')
  assertEqual((await legacyManager.status('hermes')).signedIn, true, 'a non-curated Hermes provider still reads signed in at the CLI level')
  assert(calls(legacyLog).some((entry) => entry.argv?.[0] === 'status' && entry.argv?.includes('--full')), 'the no-link Hermes answer uses status --full')
  const legacyLinks = await legacyManager.statuses('hermes')
  assertEqual(legacyLinks.every((status) => status.signedIn === false), true, 'no curated link claims the Qwen credential')
  assertEqual((await legacyManager.status('hermes')).signedIn, true, 'the CLI-level answer survives a per-link probe')

  // Route facts carry the same CLI-level answer rather than "any curated link".
  // A tiny wrapper keeps the stub's argv in its launch prefix, because the
  // normalized route intentionally drops a configured `binArgs`.
  const factStub = join(dir, 'hermes-facts-stub.mjs')
  writeFileSync(factStub, `const args = process.argv.slice(2)
if (args[0] === 'status') console.log('  Qwen OAuth  \\u2713 logged in')
else if (args[0] === 'auth' && args[1] === 'list') console.log('qwen (1 credentials):\\n  #1  me@example.com  oauth  id=qw99zz  priority=0  manual')
`)
  const factWrapper = join(dir, process.platform === 'win32' ? 'hermes-facts.cmd' : 'hermes-facts.sh')
  writeFileSync(
    factWrapper,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${factStub}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${factStub}" "$@"\n`,
    process.platform === 'win32' ? undefined : { mode: 0o755 },
  )
  const factMount = mount({ providers: { hermes: {
    bin: factWrapper,
    configPath: join(dir, 'hermes-facts-missing.yml'),
    readModels: () => [],
  } } })
  const hermesFacts = (await factMount.adapter.routeFacts()).find((route) => route.id === 'hermes')
  assertEqual(hermesFacts.signedIn, true, 'route facts report a non-curated Hermes account as signed in')
  assertEqual(hermesFacts.links.every((link) => link.signedIn === false), true, 'route facts keep per-link status honest')

  // 6. A credential change invalidates a status probe that is already in flight,
  // so the next paint cannot read the previous account from the cache.
  const slowStub = join(dir, 'slow-status.mjs')
  const slowStateFile = join(dir, 'slow-status-state.json')
  const slowStarted = join(dir, 'slow-status-started')
  writeFileSync(slowStub, `import { readFileSync, writeFileSync } from 'node:fs'
const [stateFile, startedFile] = process.argv.slice(2)
const state = JSON.parse(readFileSync(stateFile, 'utf8'))
writeFileSync(startedFile, '1')
await new Promise((resolve) => setTimeout(resolve, 250))
process.stdout.write(state.signedIn ? 'OpenCode  Personal  stored\\n' : 'No integrations\\n')
`)
  writeFileSync(slowStateFile, JSON.stringify({ signedIn: true }))
  const slow = new SignInManager({ cwd: here, providers: {
    opencode: { bin: process.execPath, binArgs: [slowStub, slowStateFile, slowStarted] },
  } })
  const inFlight = slow.statuses('opencode')
  for (let attempt = 0; attempt < 100 && !existsSync(slowStarted); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert(existsSync(slowStarted), 'the slow status probe started')
  writeFileSync(slowStateFile, JSON.stringify({ signedIn: false }))
  slow.invalidateStatuses('opencode')
  const stale = await inFlight
  assertEqual(stale[0].signedIn, true, 'the probe in flight still answers the caller that started it')
  assertEqual(slow.statusSnapshots.has('opencode'), false, 'a stale probe cannot repopulate the status cache')
  const fresh = await slow.statuses('opencode')
  assertEqual(fresh[0].signedIn, false, 'the next probe reads the new credential store')

  console.log('ok  provider-link-adapters.test')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
