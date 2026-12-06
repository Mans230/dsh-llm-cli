/**
 * OMP route: use OMP's own configured default model, and give OMP-specific
 * guidance when the selected model's provider rejects the stored credential.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drain, mount, turn } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-omp-default-${process.pid}`)
mkdirSync(root, { recursive: true })
const configPath = join(root, 'config.yml')
writeFileSync(configPath, [
  'modelRoles:',
  '  smol: opencode-zen/space-bunny-free',
  '  default: openai-codex/gpt-6.1-sol',
  'update:',
  '  auto: false',
].join('\n'), 'utf8')

const mounted = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    hermes: false,
    omp: { bin: process.execPath, configPath, models: ['openai-codex/gpt-6.1-sol'], buildArgs: () => [] },
  },
})
assertEqual(mounted.adapter.config.providers.omp.defaultModel, 'openai-codex/gpt-6.1-sol',
  'the OMP route takes its configured default model')

const stub = join(root, 'omp-403.mjs')
writeFileSync(stub, `process.stderr.write('403 Workspace access denied (type=permission_error)')\nprocess.exit(1)\n`, 'utf8')
const failing = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    hermes: false,
    omp: { bin: process.execPath, configPath, buildArgs: () => [stub] },
  },
})
const result = await drain(failing.adapter, turn('omp', 'opencode-zen/deepseek-v4.1-flash-free'))
assert(result.error, 'the 403 is reported')
assertMatch(result.error, /authenticated provider/, 'the guidance points at provider authentication')
assertMatch(result.error, /openai-codex\/gpt-6\.1-sol/, 'the guidance names the configured default model')
assert(!/opencode auth logout opencode/.test(result.error), 'OpenCode credential commands are not offered for OMP')

console.log('ok  omp-model-guidance.test')
