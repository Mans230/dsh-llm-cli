/**
 * Windows process hardening found by the 2026-12 audit:
 * - an interpreter-only .cmd shim is handed to cmd.exe, which re-parses argv;
 *   a path with spaces/`&`/parens and arguments with `& | ^ % < >` broke or ran
 *   as commands;
 * - a timeout/abort killed only the direct child, so a grandchild holding the
 *   stdout/stderr pipes kept `close` from firing and the turn hung;
 * - the turn loop accumulated stdout without bound even after the answer;
 * - a plain-text fallback promoted an unbounded flood and ignored the exit code;
 * - an unknown CLI flag was reported as a generic retryable failure.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createTurnStdoutWindow } from '../index.js'
import { mount, drain, textOf, turn } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const PLAIN_ANSWER_LIMIT = 256 * 1024

// --- 1. The stdout window keeps a head and a tail, then stops after JSON.
{
  const window = createTurnStdoutWindow(1024)
  window.push('a'.repeat(800))
  window.push('b'.repeat(800))
  const windowed = window.value
  assert(windowed.length <= 1024, 'the turn stdout capture is capped')
  assert(windowed.startsWith('a'), 'the first bytes of a flood are kept')
  assert(windowed.endsWith('b\n'), 'the last bytes of a flood are kept')

  const afterJson = createTurnStdoutWindow(1024)
  afterJson.push('plain before')
  afterJson.push(JSON.stringify({ type: 'text', part: { text: 'answer' } }))
  afterJson.push('plain after')
  assert(!afterJson.value.includes('plain after'), 'capture stops after a parsed JSON event')
}

// --- 2. Plain fallback is bounded and needs a clean exit.
{
  const flood = mount({
    providers: {
      opencode: {
        bin: process.execPath,
        buildArgs: () => ['-e', `process.stdout.write('F'.repeat(2*1024*1024));process.exit(0)`],
      },
      grok: false,
      codex: false,
    },
  })
  const plainFlood = await drain(flood.adapter, turn('opencode', 'm'))
  assertEqual(plainFlood.error, null, 'a clean plain-text flood is still an answer')
  const recovered = textOf(plainFlood)
  assert(recovered.length <= PLAIN_ANSWER_LIMIT, 'the recovered plain answer is capped at 256 KiB')
  assert(recovered.length > PLAIN_ANSWER_LIMIT / 2, 'the cap still recovers a substantial answer')

  const failedFlood = mount({
    providers: {
      opencode: {
        bin: process.execPath,
        buildArgs: () => ['-e', `process.stdout.write('answer');process.exit(7)`],
      },
      grok: false,
      codex: false,
    },
  })
  const unclean = await drain(failedFlood.adapter, turn('opencode', 'm'))
  assertMatch(unclean.error ?? '', /produced no reply/, 'plain text from a failed exit is not an answer')
  assertEqual(textOf(unclean), '', 'a failed exit does not promote plain text')
  rmSync(flood.root, { recursive: true, force: true })
  rmSync(failedFlood.root, { recursive: true, force: true })
}

// --- 3. Unknown flags are configuration failures, not retry-forever advice.
for (const reported of ["error: unrecognized option '--nope'", "error: invalid value 'x' for '--timeout'"]) {
  const flagRoot = mount({
    providers: {
      opencode: {
        bin: process.execPath,
        buildArgs: () => ['-e', `process.stderr.write(${JSON.stringify(reported)});process.exit(2)`],
      },
      grok: false,
      codex: false,
    },
  })
  const flagTurn = await drain(flagRoot.adapter, turn('opencode', 'm'))
  assertMatch(flagTurn.error ?? '', /unrecognized option|invalid value/, 'the CLI flag error is shown')
  assertMatch(flagTurn.error ?? '', /providers\.opencode/, 'the advice names the configuration to fix')
  assert(!/Send the message again/.test(flagTurn.error ?? ''), 'a flag error does not advise retrying the same request')
  assertEqual(flagRoot.adapter.ledger.summary().recent[0].failureCode, 'configuration', 'a flag error is ledgered as configuration')
  rmSync(flagRoot.root, { recursive: true, force: true })
}

if (process.platform === 'win32') {
  // --- 4. An interpreter shim under a metacharacter path must not pass its
  // arguments through cmd.exe parsing.
  {
    const shimDir = join(mkdtempSync(join(tmpdir(), 'dsh-shim-space-')), 'space & dir (x)')
    mkdirSync(shimDir, { recursive: true })
    const shim = join(shimDir, 'inline.cmd')
    // Names only an interpreter, so the shim itself must carry its inline code.
    writeFileSync(
      shim,
      `@echo off\r\n"${process.execPath}" -e "process.stdout.write(process.argv[1])" %*\r\n`,
    )
    let payload = 'x&echo.INJECTED'
    const shimRoot = mount({
      providers: {
        opencode: { bin: shim, buildArgs: () => [payload] },
        grok: false,
        codex: false,
      },
    })
    const injected = await drain(shimRoot.adapter, turn('opencode', 'm'))
    assertEqual(textOf(injected), 'x&echo.INJECTED', 'a metacharacter argument arrives verbatim')
    assert(!textOf(injected).includes('\nINJECTED'), 'the shell metacharacter never runs')
    assert(!/INJECTED/.test(textOf(injected).replace('x&echo.INJECTED', '')), 'no injected command output appears')

    payload = 'A | B ^ C %PATH% <D> (E)'
    const metachars = await drain(shimRoot.adapter, turn('opencode', 'm'))
    assertEqual(textOf(metachars), payload, 'every cmd metacharacter arrives verbatim')
    assertEqual(metachars.error, null, 'the shimmed turn does not fail')
    rmSync(shimRoot.root, { recursive: true, force: true })
    rmSync(dirname(shimDir), { recursive: true, force: true })
  }

  // --- 5. A grandchild holding the pipes must not outlive a timeout.
  {
    const treeRoot = mount({
      providers: {
        opencode: {
          bin: process.execPath,
          timeoutMs: 600,
          buildArgs: () => [join(treeRoot.root, 'tree.mjs')],
        },
        grok: false,
        codex: false,
      },
    })
    const pidFile = join(treeRoot.root, 'pids.json')
    writeFileSync(join(treeRoot.root, 'tree.mjs'), `
      import { spawn } from 'node:child_process'
      import { writeFileSync } from 'node:fs'
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      })
      writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, grandchild: grandchild.pid }))
      setInterval(() => {}, 1000)
    `)
    let guardTimer
    const guard = new Promise((resolve) => { guardTimer = setTimeout(() => resolve({ hang: true }), 6000) })
    const started = Date.now()
    const settled = await Promise.race([drain(treeRoot.adapter, turn('opencode', 'm')), guard])
    clearTimeout(guardTimer)
    const elapsed = Date.now() - started
    const pids = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8')) : {}
    try {
      assert(!settled.hang, 'a grandchild holding the pipes does not hang the turn')
      assert(elapsed < 3000, `the turn settles near its timeout (took ${elapsed} ms)`)
      assertMatch(settled.error ?? '', /timed out after 600 ms/, 'the timeout is still reported as a timeout')
      let alive = true
      for (let attempt = 0; attempt < 30 && alive; attempt += 1) {
        const listed = spawnSync('tasklist', ['/FI', `PID eq ${pids.grandchild}`, '/NH'], { encoding: 'utf8' })
        alive = String(listed.stdout ?? '').includes(String(pids.grandchild))
        if (alive) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assertEqual(alive, false, 'the grandchild holding the pipes is gone after the timeout')
    } finally {
      for (const pid of [pids.grandchild, pids.parent]) {
        if (pid) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
      }
      rmSync(treeRoot.root, { recursive: true, force: true })
    }
  }
} else {
  console.log('skip win32-only shim and process-tree cases')
}

console.log('ok  hardening-process.test')
