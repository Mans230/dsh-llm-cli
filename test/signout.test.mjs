/**
 * Sign-out tests: every route's sign-out is driven through the same
 * SignInManager surface the Host management buttons use. The stubs remove the
 * credential, so the post-logout status probe must flip to signed out.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SignInManager } from '../index.js'
import { assert, assertEqual } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const grokStub = join(here, 'stubs', 'stub-cli.mjs')
const storeStub = join(here, 'stubs', 'stub-logout-cli.mjs')
const dir = mkdtempSync(join(tmpdir(), 'dsh-llm-cli-signout-'))

try {
  // A direct logout verb (Grok, Codex): one command, the CLI owns the store.
  const flag = join(dir, 'grok.flag')
  writeFileSync(flag, '1')
  const grok = new SignInManager({
    cwd: here,
    providers: {
      grok: {
        bin: process.execPath,
        statusArgs: [grokStub, 'models', flag],
        logoutArgs: [grokStub, 'logout', flag],
      },
    },
  })
  assertEqual((await grok.status('grok')).signedIn, true, 'the Grok stub starts signed in')
  const grokResult = await grok.signOut('grok')
  assertEqual(grokResult.removed, 1, 'one Grok credential is removed')
  assertEqual(grokResult.signedIn, false, 'Grok reports signed out after sign-out')
  assertEqual((await grok.status('grok')).signedIn, false, 'the post-logout status probe agrees')

  // OpenCode stores several named accounts; sign-out has to name each one
  // because the CLI's picker is interactive.
  const opencodeStore = join(dir, 'opencode.json')
  writeFileSync(opencodeStore, JSON.stringify([
    { target: 'OpenAI', credential: 'Work' },
    { target: 'Z.AI', credential: 'Personal' },
  ]))
  process.env.STUB_STORE = opencodeStore
  const opencode = new SignInManager({
    cwd: here,
    providers: {
      opencode: { bin: process.execPath, binArgs: [storeStub], statusArgs: ['auth', 'list', opencodeStore] },
    },
  })
  assertEqual((await opencode.status('opencode')).signedIn, true, 'the OpenCode stub starts signed in')
  const opencodeResult = await opencode.signOut('opencode')
  assertEqual(opencodeResult.removed, 2, 'every stored OpenCode account is removed')
  assertEqual(opencodeResult.signedIn, false, 'OpenCode reports signed out after sign-out')
  assertEqual(JSON.parse(readFileSync(opencodeStore, 'utf8')).length, 0, 'no OpenCode credential is left behind')

  // omp has no CLI logout verb. Its own /logout flow lives behind the RPC
  // protocol, so sign-out must list and remove the provider's credential IDs.
  const ompStore = join(dir, 'omp.json')
  writeFileSync(ompStore, JSON.stringify([
    { id: 1, target: 'openai-codex', credential: 'personal' },
    { id: 2, target: 'openai-codex', credential: 'team' },
  ]))
  const ompConfig = join(dir, 'omp-config.yml')
  writeFileSync(ompConfig, 'modelRoles:\n  default: openai-codex/gpt-6.1-sol\n')
  process.env.STUB_STORE = ompStore
  const omp = new SignInManager({
    cwd: here,
    providers: {
      omp: {
        bin: process.execPath,
        binArgs: [storeStub],
        configPath: ompConfig,
        statusArgs: ['models', '--json', ompStore],
      },
    },
  })
  assertEqual((await omp.status('omp')).signedIn, true, 'the OMP stub starts signed in')
  const ompResult = await omp.signOut('omp')
  assertEqual(ompResult.removed, 2, 'both stored OMP provider credentials are removed')
  assertEqual(ompResult.signedIn, false, 'OMP reports signed out after sign-out')
  assertEqual(JSON.parse(readFileSync(ompStore, 'utf8')).length, 0, 'no OMP credential is left behind')

  // Hermes signs in to one provider but may have another provider configured
  // as the model default; sign-out attempts both so the status really flips.
  const hermesStore = join(dir, 'hermes.json')
  writeFileSync(hermesStore, JSON.stringify([
    { target: 'openai-codex', credential: 'codex' },
    { target: 'nous', credential: 'portal' },
  ]))
  const hermesConfig = join(dir, 'hermes.yml')
  writeFileSync(hermesConfig, 'model:\n  provider: nous\n')
  process.env.STUB_STORE = hermesStore
  const hermes = new SignInManager({
    cwd: here,
    providers: {
      hermes: {
        bin: process.execPath,
        binArgs: [storeStub],
        configPath: hermesConfig,
        loginArgs: ['auth', 'add', 'openai-codex', '--type', 'oauth', '--no-browser'],
        statusArgs: ['auth', 'list', hermesStore],
        signedIn: (out) => /stored/i.test(out),
      },
    },
  })
  assertEqual((await hermes.status('hermes')).signedIn, true, 'the Hermes stub starts signed in')
  const hermesResult = await hermes.signOut('hermes')
  assertEqual(hermesResult.removed, 2, 'Hermes signs out the login provider and the configured provider')
  assertEqual(hermesResult.signedIn, false, 'Hermes reports signed out after sign-out')
  assertEqual(JSON.parse(readFileSync(hermesStore, 'utf8')).length, 0, 'no Hermes provider credential is left behind')

  // A route without a usable logout command fails loudly rather than pretending.
  const noLogout = new SignInManager({
    cwd: here,
    providers: { grok: { bin: process.execPath, statusArgs: [grokStub, 'models', flag], logoutArgs: [] } },
  })
  let signOutError
  try {
    await noLogout.signOut('grok')
  } catch (error) {
    signOutError = error.message
  }
  assert(/sign-out/.test(signOutError ?? ''), 'a route without a logout command is refused')
} finally {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.STUB_STORE
}

console.log('ok  signout.test')
