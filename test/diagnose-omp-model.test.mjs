/**
 * Read-only OMP model-403 diagnosis.
 *
 * Every case here uses committed-shape fixtures or an injected command runner.
 * No test starts OMP, logs in, sends a prompt, or touches credentials/config.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_TARGET_MODEL,
  boundText,
  diagnose,
  formatReport,
  isReadOnlyArgv,
  isTrustedOmpBin,
  parseCatalogPayload,
  parseYamlLite,
  configFacts,
  redactArgv,
  redactDeep,
  redactText,
  runReadOnlyCommand,
  summarizeLoginArgs,
} from '../scripts/diagnose-omp-model.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const script = fileURLToPath(new URL('../scripts/diagnose-omp-model.mjs', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'dsh-ompdiag-'))
let sequence = 0

after(() => {
  rmSync(work, { recursive: true, force: true })
})

function fixture(name, content) {
  sequence += 1
  const path = join(work, `${String(sequence).padStart(2, '0')}-${name}`)
  writeFileSync(path, content)
  return path
}

function configYaml({
  defaultModel = DEFAULT_TARGET_MODEL,
  statusArgs = ['models', '--json'],
  modelInfoArgs = ['models', '--json'],
  loginArgs = ['login', 'openai-codex-device'],
  bin = 'C:/fake/omp.exe',
  secret = 'sk-live-supersecret-12345678',
} = {}) {
  return `# profile fixture
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: omp
    model: openai-codex/gpt-6.1-terra
- id: llm-cli
  name: dsh-llm-cli
  config:
    dashboardToken: 'dashboard-secret-value'
    providers:
      omp:
        bin: '${bin}'
        defaultModel: ${defaultModel}
        models:
          - ${DEFAULT_TARGET_MODEL}
        loginArgs: [${loginArgs.map((part) => `'${part}'`).join(', ')}]
        modelInfoArgs: [${modelInfoArgs.map((part) => `'${part}'`).join(', ')}]
        statusArgs: [${statusArgs.map((part) => `'${part}'`).join(', ')}]
        apiKey: ${secret}
`
}

function ompConfigYaml(defaultModel) {
  return `shellPath: C:/Program Files/Git/bin/bash.exe
modelRoles:
  smol: opencode-zen/space-bunny-free
  default: ${defaultModel}
retry:
  fallbackChains:
    openai-codex/*:
      - openai-codex/gpt-6.1-sol
`
}

function catalogJson(selectors) {
  return JSON.stringify({
    models: selectors.map((selector) => {
      const slash = selector.indexOf('/')
      return {
        provider: slash >= 0 ? selector.slice(0, slash) : undefined,
        id: slash >= 0 ? selector.slice(slash + 1) : selector,
        selector,
        name: selector,
      }
    }),
  })
}

function responseJson({ status = 403, model, body = '', headers = {} } = {}) {
  const payload = { status, body, headers }
  if (typeof model === 'string' && model.length > 0) payload.model = model
  return JSON.stringify(payload)
}

function run({
  config = configYaml(),
  ompConfig = ompConfigYaml(DEFAULT_TARGET_MODEL),
  catalog = catalogJson([DEFAULT_TARGET_MODEL]),
  status,
  response,
  model = DEFAULT_TARGET_MODEL,
  selectedModel,
  noSpawn = true,
  withStatus = false,
  runCommand,
} = {}) {
  return diagnose({
    configPath: fixture('cordis.patch.yml', config),
    ompConfigPath: fixture('omp-config.yml', ompConfig),
    catalogPath: catalog === undefined ? undefined : fixture('catalog.json', catalog),
    statusPath: status === undefined ? undefined : fixture('status.txt', status),
    responsePath: response === undefined ? undefined : fixture('response.json', response),
    model,
    selectedModel,
    noSpawn,
    withStatus,
    runCommand,
    env: {
      USERPROFILE: join(work, 'home'),
      LOCALAPPDATA: join(work, 'local'),
    },
    cwd: work,
  })
}

test('parses the profile patch and OMP modelRoles without a YAML dependency', () => {
  const facts = configFacts(parseYamlLite(configYaml()))
  assert.equal(facts.hasLlmCli, true)
  assert.equal(facts.omp.defaultModel, DEFAULT_TARGET_MODEL)
  assert.deepEqual(facts.omp.models, [DEFAULT_TARGET_MODEL])
  assert.deepEqual(facts.omp.loginArgs, ['login', 'openai-codex-device'])
  assert.deepEqual(facts.harnessDefault, { provider: 'omp', model: 'openai-codex/gpt-6.1-terra' })

  const omp = parseYamlLite(ompConfigYaml('opencode-zen/claude-haiku-5-5:low'))
  assert.equal(omp.modelRoles.default, 'opencode-zen/claude-haiku-5-5:low')
})

test('parses native catalog selectors exactly', () => {
  const parsed = parseCatalogPayload(`warning: on stderr\n${catalogJson([DEFAULT_TARGET_MODEL, 'openai-codex/gpt-6.1-sol'])}`)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.count, 2)
  assert.equal(parsed.ids.has(DEFAULT_TARGET_MODEL), true)
  assert.equal(parsed.ids.has('openai-codex/gpt-6.1-sol'), true)
  assert.equal(parsed.ids.has('claude-opus-5'), true)
})

test('only documented read-only argv is allowed', () => {
  assert.equal(isReadOnlyArgv(['models', '--json']), true)
  assert.equal(isReadOnlyArgv(['status']), true)
  assert.equal(isReadOnlyArgv(['--version']), true)
  assert.equal(isReadOnlyArgv(['-p', 'hello']), false)
  assert.equal(isReadOnlyArgv(['run', 'hello']), false)
  assert.equal(isReadOnlyArgv(['chat']), false)
  assert.equal(isReadOnlyArgv(['login', 'openai-codex-device']), false)
  assert.equal(isReadOnlyArgv(['logout']), false)
  assert.equal(isReadOnlyArgv(['models', '--json', '--prompt', 'hi']), false)
})

test('redacts tokens, API keys, cookies and authorization headers', () => {
  const text = [
    'Authorization: Bearer abc.def.ghi',
    'cookie: session=topsecret',
    'api_key=sk-live-abcdefghijk',
    '{"access_token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop"}',
  ].join('\n')
  const redacted = redactText(text)
  assert.doesNotMatch(redacted, /abc\.def\.ghi|topsecret|sk-live|eyJhbGci/)
  assert.match(redacted, /\[REDACTED\]|\[REDACTED JWT\]/)
  const deep = redactDeep({ apiKey: 'sk-live-abcdefghijk', nested: { authorization: 'Bearer zzz' }, keep: 'ok' })
  assert.equal(deep.apiKey, '[REDACTED]')
  assert.equal(deep.nested.authorization, '[REDACTED]')
  assert.equal(deep.keep, 'ok')
})

test('redacts quoted JSON keys, including nested header objects', () => {
  const quoted = JSON.stringify({
    api_key: 'json-api-secret',
    access_token: 'json-access-secret',
    headers: {
      cookie: 'json-cookie-secret',
      authorization: 'Bearer json-auth-secret',
      'x-api-key': 'json-x-api-secret',
    },
    nested: { client_secret: 'json-client-secret' },
    keep: 'keep',
  })
  const redacted = redactText(quoted)
  assert.doesNotMatch(redacted, /json-api-secret|json-access-secret|json-cookie-secret|json-auth-secret|json-x-api-secret|json-client-secret/)
  assert.match(redacted, /"keep":"keep"/)
  assert.match(redacted, /"cookie":\s*"\[REDACTED\]"/)
  assert.match(redacted, /"authorization":\s*"\[REDACTED\]"/)
  assert.match(redacted, /"x-api-key":\s*"\[REDACTED\]"/)
})

test('redacts value-bearing login argv, including space-separated tokens', () => {
  const argv = redactArgv(['login', 'openai-codex-device', '--token', 'TOKEN-SECRET', '--api-key=KEY-SECRET', 'sk-live-abcdefghijk'])
  assert.deepEqual(argv, ['login', 'openai-codex-device', '--token', '[REDACTED]', '--api-key=[REDACTED]', 'sk-[REDACTED]'])
})

test('summarizeLoginArgs keeps flags and redacts every value after the first token', () => {
  assert.deepEqual(
    summarizeLoginArgs(['login', '--auth', 'OPAQUE-LOGIN-SECRET', '--auth=ANOTHER-SECRET', '-f', 'THIRD-SECRET']),
    ['login', '--auth', '[REDACTED]', '--auth=[REDACTED]', '-f', '[REDACTED]'],
  )
})

test('loginArgs values never appear in text or --json output (--auth case)', () => {
  const config = fixture('cordis-loginargs.yml', configYaml({
    loginArgs: ['login', '--auth', 'OPAQUE-LOGIN-SECRET', '--auth=OPAQUE-SECOND-SECRET', '-f', 'OPAQUE-THIRD-SECRET'],
  }))
  const ompConfig = fixture('omp-loginargs.yml', ompConfigYaml(DEFAULT_TARGET_MODEL))
  const catalog = fixture('catalog-loginargs.json', catalogJson([DEFAULT_TARGET_MODEL]))
  const result = diagnose({
    configPath: config,
    ompConfigPath: ompConfig,
    catalogPath: catalog,
    noSpawn: true,
    env: { USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
    cwd: work,
  })
  const text = formatReport(result)
  const json = formatReport(result, { json: true })
  assert.doesNotMatch(text, /OPAQUE-LOGIN-SECRET|OPAQUE-SECOND-SECRET|OPAQUE-THIRD-SECRET/)
  assert.doesNotMatch(json, /OPAQUE-LOGIN-SECRET|OPAQUE-SECOND-SECRET|OPAQUE-THIRD-SECRET/)
  assert.match(text, /providers\.omp\.loginArgs: login --auth \[REDACTED\] --auth=\[REDACTED\] -f \[REDACTED\]/)
  assert.deepEqual(JSON.parse(json).config.providersOmp.loginArgs, [
    'login',
    '--auth',
    '[REDACTED]',
    '--auth=[REDACTED]',
    '-f',
    '[REDACTED]',
  ])
  const cli = spawnSync(process.execPath, [
    script,
    '--json',
    '--no-spawn',
    '--config', config,
    '--omp-config', ompConfig,
    '--catalog', catalog,
  ], {
    cwd: here,
    encoding: 'utf8',
    env: { ...process.env, USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
  })
  assert.equal(cli.status, 0, cli.stderr)
  assert.doesNotMatch(cli.stdout, /OPAQUE-LOGIN-SECRET|OPAQUE-SECOND-SECRET|OPAQUE-THIRD-SECRET/)
})

test('branch 1: target absent from a usable native catalog', () => {
  const result = run({
    catalog: catalogJson(['openai-codex/gpt-6.1-sol']),
    ompConfig: ompConfigYaml('openai-codex/gpt-6.1-sol'),
  })
  assert.equal(result.branch, 1)
  assert.equal(result.classification, 'unsupported-model-id')
  assert.equal(result.evidence.targetInCatalog, false)
  assert.match(result.decision, /not "opencode-zen\/claude-opus-5"/)
})

test('branch 2: target present but modelRoles.default points elsewhere', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL, 'openai-codex/gpt-6.1-sol']),
    ompConfig: ompConfigYaml('openai-codex/gpt-6.1-sol'),
  })
  assert.equal(result.branch, 2)
  assert.equal(result.classification, 'configuration-mapping-mismatch')
  assert.equal(result.evidence.selection.mismatch, true)
  assert.ok(result.evidence.selection.sources.some((row) => row.key === 'modelRoles.default' && row.value === 'openai-codex/gpt-6.1-sol'))
  assert.equal(result.evidence.selection.sources.find((row) => row.key === 'modelRoles.default').inCatalog, true)
  assert.match(result.decision, /modelRoles\.default="openai-codex\/gpt-6\.1-sol"/)
})

test('branch 2 flags a configured default the catalog does not advertise', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml('openai-codex/gpt-6.1-sol'),
  })
  assert.equal(result.branch, 2)
  const selected = result.evidence.selection.sources.find((row) => row.key === 'modelRoles.default')
  assert.equal(selected.value, 'openai-codex/gpt-6.1-sol')
  assert.equal(selected.inCatalog, false)
  assert.match(result.decision, /also absent from the catalog/)
  assert.match(formatReport(result), /modelRoles\.default = openai-codex\/gpt-6\.1-sol \(in catalog: no; default\/config evidence\)/)
})

test('branch 2 names an explicit selection that differs from the target', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL, 'openai-codex/gpt-6.1-sol']),
    ompConfig: ompConfigYaml(DEFAULT_TARGET_MODEL),
    selectedModel: 'openai-codex/gpt-6.1-sol',
  })
  assert.equal(result.branch, 2)
  assert.equal(result.evidence.selection.explicitMismatch, true)
  assert.match(result.decision, /differing selection\/default source/)
  assert.match(result.decision, /--selected-model="openai-codex\/gpt-6\.1-sol"/)
})

test('branch 3: exact ID selected but status says the credential is missing', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml(DEFAULT_TARGET_MODEL),
    status: JSON.stringify({ loggedIn: false, message: 'not signed in' }),
  })
  assert.equal(result.branch, 3)
  assert.equal(result.classification, 'credential-problem')
  assert.equal(result.evidence.credential.state, 'missing')
  assert.match(result.evidence.credential.detail, /not signed in/)
  assert.match(result.decision, /did not run login/)
})

test('branch 3: an explicit target selection outranks differing defaults', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml('openai-codex/gpt-6.1-sol'),
    selectedModel: DEFAULT_TARGET_MODEL,
    status: 'not signed in',
  })
  assert.equal(result.branch, 3)
  assert.equal(result.evidence.selection.secondaryConfiguration, true)
  assert.match(result.decision, /Secondary configuration evidence/)
})

test('branch 4: exact ID, credential, and a captured plan/quota 403', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml(DEFAULT_TARGET_MODEL),
    status: 'logged in as administrator@example.invalid',
    response: responseJson({
      status: 403,
      body: 'Forbidden: your plan does not include this model or the monthly quota is exhausted',
    }),
  })
  assert.equal(result.branch, 4)
  assert.equal(result.classification, 'plan-account-entitlement')
  assert.deepEqual(result.evidence.response.signals.entitlement.sort(), ['plan', 'quota'])
  assert.match(result.decision, /Do not spend tokens/)
})

test('branch 4: defaults-only selection does not claim explicit selection', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml(DEFAULT_TARGET_MODEL),
    status: 'logged in',
    response: responseJson({ status: 403, body: 'plan quota exhausted' }),
  })
  assert.equal(result.branch, 4)
  assert.equal(result.evidence.selection.explicitSources.length, 0)
  assert.match(result.decision, /selected by the effective default/)
  assert.doesNotMatch(result.decision, /explicitly selected/)
  assert.match(formatReport(result), /selected by the effective default/)
})

test('branch 4: an explicitly selected target outranks differing defaults', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml('openai-codex/gpt-6.1-sol'),
    selectedModel: DEFAULT_TARGET_MODEL,
    status: 'logged in as administrator@example.invalid',
    response: responseJson({
      status: 403,
      model: DEFAULT_TARGET_MODEL,
      body: 'Forbidden: your plan does not include this model or the monthly quota is exhausted',
    }),
  })
  assert.equal(result.branch, 4)
  assert.equal(result.classification, 'plan-account-entitlement')
  assert.equal(result.evidence.selection.secondaryConfiguration, true)
  assert.match(result.decision, /Secondary configuration evidence/)
  assert.match(result.decision, /plan, quota/)
})

test('branch 4: a captured response model is effective selection evidence', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml('openai-codex/gpt-6.1-sol'),
    status: 'logged in',
    response: responseJson({
      status: 403,
      model: DEFAULT_TARGET_MODEL,
      body: 'quota exhausted for this plan',
    }),
  })
  assert.equal(result.branch, 4)
  assert.equal(result.evidence.selection.explicitMismatch, false)
})

test('branch 5: exact ID but no credential or captured-response evidence', () => {
  const result = run({
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    ompConfig: ompConfigYaml(DEFAULT_TARGET_MODEL),
  })
  assert.equal(result.branch, 5)
  assert.equal(result.classification, 'environment-unknown')
  assert.equal(result.evidence.targetInCatalog, true)
  assert.equal(result.evidence.credential.state, 'present')
})

test('read-only: only catalog/status argv reach the injected runner', () => {
  const calls = []
  const result = diagnose({
    configPath: fixture('cordis-readonly.yml', configYaml({ statusArgs: ['status'] })),
    ompConfigPath: fixture('omp-readonly.yml', ompConfigYaml(DEFAULT_TARGET_MODEL)),
    noSpawn: false,
    withStatus: true,
    runCommand: (bin, argv) => {
      calls.push({ bin, argv })
      assert.equal(isReadOnlyArgv(argv), true, `non-read-only argv: ${argv.join(' ')}`)
      if (argv[0] === 'models') return { status: 0, stdout: catalogJson([DEFAULT_TARGET_MODEL]), stderr: '' }
      return { status: 0, stdout: 'logged in', stderr: '' }
    },
    env: { USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
    cwd: work,
  })
  assert.deepEqual(calls.map((call) => call.argv), [['models', '--json'], ['status']])
  assert.equal(result.commandsRun.length, 2)
  assert.equal(result.config.providersOmp.modelInfoArgs.includes('run'), false)
  assert.equal(result.classification, 'environment-unknown')
})

test('--no-spawn never calls the runner and reports the missing catalog', () => {
  let called = false
  const result = diagnose({
    configPath: fixture('cordis-nospawn.yml', configYaml()),
    ompConfigPath: fixture('omp-nospawn.yml', ompConfigYaml(DEFAULT_TARGET_MODEL)),
    noSpawn: true,
    withStatus: true,
    runCommand: () => {
      called = true
      throw new Error('must not be called')
    },
    env: { USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
    cwd: work,
  })
  assert.equal(called, false)
  assert.equal(result.commandsRun.length, 0)
  assert.equal(result.catalog.loaded, false)
  assert.match(result.catalog.reason, /--no-spawn/)
  assert.equal(result.branch, 5)
})

test('refuses non-read-only configured argv and untrusted bin names before spawning', () => {
  let called = false
  const badArgs = diagnose({
    configPath: fixture('cordis-badargs.yml', configYaml({
      modelInfoArgs: ['models', '--json', '--prompt', 'hello'],
      statusArgs: ['status', '--token', 'status-token-secret'],
    })),
    ompConfigPath: fixture('omp-badargs.yml', ompConfigYaml(DEFAULT_TARGET_MODEL)),
    noSpawn: false,
    withStatus: true,
    runCommand: () => {
      called = true
      throw new Error('must not be called')
    },
    env: { USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
    cwd: work,
  })
  assert.equal(called, false)
  assert.equal(badArgs.commandsRun.length, 0)
  assert.match(badArgs.catalog.reason, /refusing non-read-only modelInfoArgs/)
  assert.doesNotMatch(badArgs.catalog.reason, /status-token-secret/)
  assert.match(badArgs.status.reason, /refusing non-read-only statusArgs/)
  assert.doesNotMatch(badArgs.status.reason, /status-token-secret/)

  const badBin = diagnose({
    configPath: fixture('cordis-badbin.yml', configYaml({ bin: 'C:/fake/curl.exe' })),
    ompConfigPath: fixture('omp-badbin.yml', ompConfigYaml(DEFAULT_TARGET_MODEL)),
    noSpawn: false,
    runCommand: () => {
      called = true
      throw new Error('must not be called')
    },
    env: { USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
    cwd: work,
  })
  assert.equal(called, false)
  assert.equal(badBin.config.providersOmp.bin.trusted, false)
  assert.match(badBin.catalog.reason, /untrusted bin basename/)
  assert.equal(isTrustedOmpBin('omp'), true)
  assert.equal(isTrustedOmpBin('C:/fake/omp.exe'), true)
  assert.equal(isTrustedOmpBin('C:/fake/curl.exe'), false)
})

test('bounds subprocess output, stderr, errors, and reports timeouts', () => {
  const timeoutDir = join(work, 'timeout-models')
  mkdirSync(timeoutDir, { recursive: true })
  writeFileSync(join(timeoutDir, 'models'), 'while (true) {}\n')
  const timed = runReadOnlyCommand(process.execPath, ['models', '--json'], { cwd: timeoutDir, timeoutMs: 100 })
  assert.equal(timed.status, null)
  assert.match(timed.error ?? '', /ETIMEDOUT|timed out/i)

  const overflowDir = join(work, 'overflow-models')
  mkdirSync(overflowDir, { recursive: true })
  writeFileSync(join(overflowDir, 'models'), "process.stdout.write('x'.repeat(20000))\n")
  const overflow = runReadOnlyCommand(process.execPath, ['models', '--json'], { cwd: overflowDir, maxBuffer: 1024 })
  assert.ok(overflow.error, 'maxBuffer overflow should surface an error')
  assert.ok(overflow.error.length <= 550)

  const result = diagnose({
    configPath: fixture('cordis-bound.yml', configYaml()),
    ompConfigPath: fixture('omp-bound.yml', ompConfigYaml(DEFAULT_TARGET_MODEL)),
    noSpawn: false,
    runCommand: () => {
      throw new Error(`ETIMEDOUT ${'x'.repeat(2000)}`)
    },
    env: { USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
    cwd: work,
  })
  assert.match(result.catalog.error, /TRUNCATED/)
  assert.ok(result.catalog.error.length < 600)
  assert.match(boundText('x'.repeat(1000), 100), /\[TRUNCATED 900 chars\]/)
})

test('full report never prints fixture secrets', () => {
  const secret = 'sk-live-supersecret-12345678'
  const result = run({
    config: configYaml({
      secret,
      loginArgs: ['login', 'openai-codex-device', '--token', 'login-token-secret', '--api-key=login-key-secret'],
    }),
    catalog: catalogJson([DEFAULT_TARGET_MODEL]),
    status: 'Authorization: Bearer status-secret cookie=session-cookie-secret not signed in',
    response: responseJson({
      status: 403,
      headers: { authorization: 'Bearer header-secret', cookie: 'session=cookie-secret' },
      body: {
        api_key: 'json-body-api-secret',
        access_token: 'json-body-token-secret',
        headers: { cookie: 'json-body-cookie-secret', authorization: 'Bearer json-body-auth-secret' },
        'x-api-key': 'json-body-x-api-secret',
        message: 'plan quota exhausted',
      },
    }),
  })
  const text = formatReport(result)
  const json = formatReport(result, { json: true })
  for (const output of [text, json]) {
    assert.doesNotMatch(output, /supersecret|status-secret|session-cookie-secret|header-secret|cookie-secret|body-secret|token-secret|login-token-secret|login-key-secret|json-body-api-secret|json-body-cookie-secret|json-body-auth-secret|json-body-x-api-secret/)
    assert.match(output, /\[REDACTED\]/)
  }
  assert.match(text, /entitlement:plan/)
  assert.match(text, /entitlement:quota/)
})

test('CLI smoke test runs offline and exits zero', () => {
  const config = fixture('cordis-cli.yml', configYaml({ statusArgs: ['status'] }))
  const ompConfig = fixture('omp-cli.yml', ompConfigYaml(DEFAULT_TARGET_MODEL))
  const catalog = fixture('catalog-cli.json', catalogJson([DEFAULT_TARGET_MODEL]))
  const result = spawnSync(process.execPath, [
    script,
    '--json',
    '--no-spawn',
    '--config', config,
    '--omp-config', ompConfig,
    '--catalog', catalog,
  ], {
    cwd: here,
    encoding: 'utf8',
    env: { ...process.env, USERPROFILE: join(work, 'home'), LOCALAPPDATA: join(work, 'local') },
  })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.readOnly, true)
  assert.equal(report.targetModel, DEFAULT_TARGET_MODEL)
  assert.equal(report.commandsRun.length, 0)
  assert.equal(report.evidence.targetInCatalog, true)
  assert.match(result.stdout, /"classification": "environment-unknown"/)
})
