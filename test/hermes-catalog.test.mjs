/**
 * Hermes model listing: the CLI's own picker catalog is authoritative, so the
 * route offers every curated model for its provider instead of only the
 * configured default. A bare configured id stays selectable.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mount } from './_harness.mjs'
import { assert, assertEqual } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-hermes-catalog-${process.pid}`)
mkdirSync(join(root, 'cache'), { recursive: true })
const configPath = join(root, 'config.yaml')
writeFileSync(configPath, 'model:\n  default: "glm-5.3-flash"\n  provider: "nous"\n', 'utf8')
writeFileSync(join(root, 'cache', 'model_catalog.json'), JSON.stringify({
  version: 1,
  providers: {
    nous: { models: [{ id: 'z-ai/glm-5.3-flash' }, { id: 'z-ai/glm-5.3', default: true }] },
    openrouter: { models: [{ id: 'other/model' }] },
  },
}), 'utf8')

const mounted = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: false,
    hermes: { bin: process.execPath, configPath, buildArgs: () => [] },
  },
})
const ids = (await mounted.adapter.listModels('hermes')).map((model) => model.id)
assert(ids.includes('z-ai/glm-5.3-flash'), 'the curated provider models are listed')
assert(ids.includes('z-ai/glm-5.3'), 'every curated provider model is listed')
assert(!ids.includes('other/model'), 'another provider\'s catalog is not mixed in')
assert(ids.includes('glm-5.3-flash'), 'the bare configured default stays selectable')
assertEqual(mounted.adapter.config.providers.hermes.defaultModel, 'glm-5.3-flash',
  'the configured default is kept as the route default')
assertEqual(mounted.adapter.config.providers.hermes.provider, 'nous', 'the provider is taken from the config')

// No catalog on disk: fall back to the configured default only.
const bare = join(tmpdir(), `dsh-llm-cli-hermes-bare-${process.pid}`)
mkdirSync(bare, { recursive: true })
writeFileSync(join(bare, 'config.yaml'), 'model:\n  default: "glm-5.3-flash"\n  provider: "nous"\n', 'utf8')
const fallback = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: false,
    hermes: { bin: process.execPath, configPath: join(bare, 'config.yaml'), buildArgs: () => [] },
  },
})
assertEqual((await fallback.adapter.listModels('hermes')).map((model) => model.id).join(','), 'glm-5.3-flash',
  'without a catalog the configured default is still listed')

console.log('ok  hermes-catalog.test')
