/**
 * Interactive command fallback: DSH cannot relay pickers, editors, or browser
 * prompts, so it renders the CLI's visible screen and points the user at the
 * CLI. The viewport is untrusted terminal output: ANSI must be stripped,
 * whitespace-only screens count as empty, and the body is bounded to 6000
 * characters.
 */
import { assert, assertEqual } from './_assert.mjs'
import { interactiveResult } from '../src/command-bridge/interactive.js'

const CLI_HINT = /Open the CLI/

// --- a picker viewport becomes a success result ------------------------------
{
  const picker = '\x1b[1mSelect a model\x1b[0m\n❯ gpt-6.1\n  gpt-5.2'
  const result = interactiveResult({ name: 'model' }, picker)

  assertEqual(result.kind, 'success', 'a rendered picker is a success result')
  assertEqual(
    result.text,
    'model needs input:\nSelect a model\n❯ gpt-6.1\n  gpt-5.2\nOpen the CLI to answer.',
    'the visible prompt is relayed with an Open the CLI instruction',
  )
  assert(CLI_HINT.test(result.text), 'the result tells the user to open the CLI')
}

// --- the command name is included verbatim -----------------------------------
{
  const result = interactiveResult('/handoff --to codex', 'Choose a workspace')
  assert(result.text.startsWith('/handoff --to codex needs input:'), 'a string command is used verbatim')
  assert(result.text.includes('Choose a workspace'), 'the prompt survives')
}

// --- an empty viewport is an error -------------------------------------------
{
  for (const viewport of ['', '   ', ' \r\n\t \n ']) {
    const result = interactiveResult({ name: 'settings' }, viewport)
    assertEqual(result.kind, 'error', 'a blank viewport is an error result')
    assertEqual(
      result.text,
      'settings needs input, but the CLI returned no prompt. Open the CLI to continue.',
      'an empty viewport explains that no prompt was returned',
    )
  }
}

// --- missing viewport is an error too ----------------------------------------
{
  assertEqual(interactiveResult('login', undefined).kind, 'error', 'a missing viewport is an error result')
  assertEqual(interactiveResult('login', null).kind, 'error', 'a null viewport is an error result')
}

// --- the viewport is bounded to 6000 characters, keeping the tail ------------
{
  const top = 'TOP OF SCROLLBACK — drop me\n'
  const bottom = 'Select a model\n❯ gpt-6.1'
  const viewport = top + 'x'.repeat(10_000) + '\n' + bottom
  const result = interactiveResult({ name: 'editor' }, viewport)
  const body = result.text.slice('editor needs input:\n'.length, -'\nOpen the CLI to answer.'.length)

  assertEqual(body.length, 6000, 'the viewport is capped at 6000 characters')
  assertEqual(body, viewport.slice(-6000), 'the newest 6000 characters are kept')
  assert(body.endsWith(bottom), 'the actionable bottom of the screen survives')
  assert(!body.includes('TOP OF SCROLLBACK'), 'the oldest lines are dropped')
  assert(!result.text.includes('x'.repeat(6001)), 'nothing beyond the cap leaks through')
}

// --- ANSI escapes are removed -------------------------------------------------
{
  const raw = '\x1b[31mRed\x1b[0m \x1b]0;window title\x07text\x1b[2J'
  const result = interactiveResult('model', raw)
  assertEqual(result.text, 'model needs input:\nRed text\nOpen the CLI to answer.', 'ANSI CSI, OSC, and erase sequences are removed')
  assert(!result.text.includes('\x1b'), 'no escape characters survive')
}

// --- CRLF is normalized and fixed-width padding is trimmed --------------------
{
  const result = interactiveResult('browser', 'Open in browser?\r\n[yes]   \r\n')
  assertEqual(result.text, 'browser needs input:\nOpen in browser?\n[yes]\nOpen the CLI to answer.', 'CRLF and trailing padding are cleaned up')
}

console.log('command-bridge interactive PASS')
