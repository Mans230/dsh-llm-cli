/**
 * Fixture for `test/accounts-runner-watchdog.test.mjs`.
 *
 * It never exits on its own: it spawns a grandchild (so tree-kill can be
 * verified) and then idles. The runner must kill both within its per-suite
 * budget. This file lives under `test/fixtures/` so the normal suite discovery
 * in `test/run.mjs` never picks it up.
 */
import { writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore',
  windowsHide: true,
})
const pidFile = process.env.DSH_WATCHDOG_PID_FILE
if (pidFile) writeFileSync(pidFile, String(grandchild.pid))

process.stdout.write('fixture: hanging suite started\n')
setInterval(() => {}, 1000)
