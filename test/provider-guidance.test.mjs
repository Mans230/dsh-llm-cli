/**
 * Provider-failure guidance, from two live incidents:
 * - Hermes billed a pinned Z.ai provider while the user funded Nous; the stored
 *   Nous OAuth had expired. The error named neither.
 * - OpenCode rejected a stored Console credential with "Workspace access denied"
 *   and the guidance implied a plan problem, though free models need no plan.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drain, mount, turn } from './_harness.mjs'
import { assert, assertMatch } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-provider-${process.pid}`)
mkdirSync(root, { recursive: true })
const configPath = join(root, 'config.yaml')
writeFileSync(configPath, 'model:\n  default: "glm-5.3-flash"\n  provider: "zai"\n', 'utf8')

function hermesWith(stderr, exitCode = 1) {
  const stub = join(root, `hermes-${exitCode}-${stderr.length}.mjs`)
  writeFileSync(stub, `process.stderr.write(${JSON.stringify(stderr)})\nprocess.exit(${exitCode})\n`, 'utf8')
  return mount({
    providers: {
      grok: false,
      codex: false,
      opencode: false,
      omp: false,
      hermes: { bin: process.execPath, configPath, buildArgs: () => [stub] },
    },
  })
}

// --- Billing exhaustion names the provider that was actually charged.
const billing = hermesWith('HTTP 429: Insufficient balance or no resource package. Please recharge. (code 1113)')
const billed = await drain(billing.adapter, turn('hermes', 'glm-5.3-flash'))
assert(billed.error, 'the billing failure is reported')
assertMatch(billed.error, /current provider "zai"|pinned provider "zai"|provider "zai"/,
  'the error names the provider that was charged')
assertMatch(billed.error, /model\.provider/, 'the error points at the setting that selects the provider')

// --- A dead OAuth login is a re-login problem, not a billing one.
const auth = hermesWith('No access token found for Nous Portal login.')
const expired = await drain(auth.adapter, turn('hermes', 'glm-5.3-flash'))
assert(expired.error, 'the auth failure is reported')
assertMatch(expired.error, /expired|re-authenticate/i, 'the error identifies an expired sign-in')
assertMatch(expired.error, /hermes auth add/, 'the error gives the re-login command')

// --- OpenCode's credential-scoped 403 is not a plan problem.
const opencodeStub = join(root, 'oc.mjs')
writeFileSync(opencodeStub, [
  `console.log(JSON.stringify({type:'error',error:{message:'Workspace access denied',status:403}}))`,
].join('\n'), 'utf8')
const oc = mount({
  providers: { grok: false, codex: false, hermes: false, omp: false, opencode: { bin: process.execPath, buildArgs: () => [opencodeStub] } },
})
const rejected = await drain(oc.adapter, turn('opencode', 'opencode/deepseek-v4.1-flash-free'))
assert(rejected.error, 'the 403 is reported')
assertMatch(rejected.error, /Workspace access denied/, 'the provider message is kept')
assertMatch(rejected.error, /re-?login|auth login/i, 'the guidance names the re-login fix')
assertMatch(rejected.error, /#58891|credential/i, 'the guidance identifies a rejected credential')
assert(!/provider plan/i.test(rejected.error), 'free-tier users are not told to buy a plan')

console.log('ok  provider-guidance.test')
