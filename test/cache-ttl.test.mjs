/**
 * Dashboard cache lifetime: the page refreshes every 30 s, so the sign-in and
 * usage caches must outlive a refresh instead of re-spawning slow CLIs on
 * alternating loads.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount } from './_harness.mjs'
import { assertEqual } from './_assert.mjs'

function setup() {
  const mounted = mount({
    providers: {
      grok: false,
      opencode: false,
      codex: false,
      omp: false,
      hermes: { bin: process.execPath, buildArgs: () => [] },
    },
  })
  const log = join(mounted.root, 'probes.log')
  writeFileSync(log, '', 'utf8')
  const stub = join(mounted.root, 'ttl-stub.mjs')
  writeFileSync(stub, `import { appendFileSync } from 'node:fs'
const command = process.argv[2]
appendFileSync(${JSON.stringify(log)}, command + '\\n')
if (command === 'status') console.log('Available models:\\n  * glm-5.3-flash (default)')
else if (command === 'insights') console.log('Sessions: 1\\nInput tokens: 4\\nOutput tokens: 1\\nTotal tokens: 5')
else if (command === 'usage') console.log(JSON.stringify({ provider: 'nous', windows: [{ label: 'Session', used_percent: 3 }] }))
`, 'utf8')
  const route = mounted.adapter.config.providers.hermes
  route.models = ['glm-5.3-flash']
  route.statusArgs = [stub, 'status']
  route.insightsArgs = [stub, 'insights']
  route.quotaArgs = [stub, 'usage']
  const count = (command) => readFileSync(log, 'utf8').split('\n').filter((line) => line === command).length
  return { mounted, count, log }
}

const realNow = Date.now
const routeCase = setup()
let fake = realNow()
Date.now = () => fake
try {
  await routeCase.mounted.adapter.routeFacts()
  await routeCase.mounted.adapter.routeFacts()
  assertEqual(routeCase.count('status'), 1, 'the first two loads share one sign-in probe')
  fake += 31_000
  await routeCase.mounted.adapter.routeFacts()
  assertEqual(routeCase.count('status'), 1, 'a load 31 s later still uses the cached probe')
  fake = realNow() + 6 * 60_000
  await routeCase.mounted.adapter.routeFacts()
  assertEqual(routeCase.count('status'), 2, 'the probe is refreshed once its cache really expires')
} finally {
  Date.now = realNow
}

const usageCase = setup()
fake = realNow()
Date.now = () => fake
try {
  await usageCase.mounted.adapter.cliUsage(7)
  await usageCase.mounted.adapter.cliUsage(7)
  fake += 90_000
  await usageCase.mounted.adapter.cliUsage(7)
  assertEqual(usageCase.count('insights'), 1, 'a load 90 s later still uses the cached usage report')
  fake = realNow() + 6 * 60_000
  await usageCase.mounted.adapter.cliUsage(7)
  assertEqual(usageCase.count('insights'), 2, 'usage is re-read once its cache really expires')
} finally {
  Date.now = realNow
}

console.log('ok  cache-ttl.test')
