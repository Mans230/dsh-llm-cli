/**
 * Command bridge safety: input sanitizing, command classification, and the
 * destructive-command confirmation gate. A newline can never survive input
 * sanitizing, and only destructive commands may pause for approval.
 */
import { assert, assertEqual } from './_assert.mjs'
import { confirmDestructive, classifyCommand, needsConfirmation, sanitizeCommandInput } from '../src/command-bridge/safety.js'

// Newline, carriage return, ANSI escape, bell and tab are all neutralized.
const injected = sanitizeCommandInput('/help\r\n/clear\x1b[2J\u0007\t--all')
assertEqual(injected, '/help /clear [2J --all', 'injection collapses to one line of plain text')
assertEqual(/[\r\n\x00-\x1f\x7f]/.test(injected), false, 'no control characters survive sanitizing')

// C1 controls count too. U+0085 is NEL, a Unicode line break; U+0084 is IND.
const c1 = sanitizeCommandInput('/help\u0085/clear\u0084--all')
assertEqual(c1, '/help /clear --all', 'C1 line breaks and controls collapse to spaces')
assertEqual(/[\u0000-\u001f\u007f-\u009f]/.test(c1), false, 'no C1 control characters survive sanitizing')

// Whitespace collapses and trims.
assertEqual(sanitizeCommandInput('  /help \t\t  --all  '), '/help --all', 'runs of whitespace collapse and trim')

// A 5000-character input is capped at 4000.
const capped = sanitizeCommandInput('x'.repeat(5000))
assertEqual(capped.length, 4000, 'input is capped at 4000 characters')
assertEqual(sanitizeCommandInput('x'.repeat(4000)).length, 4000, 'input at the cap is kept whole')

// Destructive names, including multi-word names.
assertEqual(classifyCommand('clear'), 'destructive', 'clear is destructive')
assertEqual(classifyCommand('logout'), 'destructive', 'logout is destructive')
assertEqual(classifyCommand('security cancel'), 'destructive', 'security cancel is destructive')
assertEqual(classifyCommand('/session delete'), 'destructive', 'session delete is destructive')
assertEqual(classifyCommand('rm -rf build'), 'destructive', 'rm with arguments is destructive')
assertEqual(classifyCommand('handoff'), 'destructive', 'handoff is destructive even though it opens a picker')
assertEqual(classifyCommand('  /clear'), 'destructive', 'a padded slash command is still destructive')
assertEqual(classifyCommand('  / clear  '), 'destructive', 'a padded slash and space is still destructive')
assertEqual(classifyCommand('\u0085/logout'), 'destructive', 'a leading C1 newline does not hide a destructive command')

// Read-only information commands.
assertEqual(classifyCommand('security status'), 'read-only', 'security status is read-only')
assertEqual(classifyCommand('/security status --json'), 'read-only', 'security status with flags is read-only')
assertEqual(classifyCommand('help'), 'read-only', 'help is read-only')
assertEqual(classifyCommand('session info'), 'read-only', 'session info is read-only')

// Interactive and long-running commands stay distinct.
assertEqual(classifyCommand('model'), 'interactive', 'model is interactive')
assertEqual(classifyCommand('todo edit'), 'interactive', 'todo edit is interactive')
assertEqual(classifyCommand('security scan'), 'long-running', 'security scan is long-running')
assertEqual(classifyCommand('review'), 'long-running', 'review is long-running')

// Unknown names err toward mutating, not read-only.
assertEqual(classifyCommand('frobnicate'), 'mutating', 'unknown commands are mutating')
assertEqual(classifyCommand(''), 'mutating', 'empty commands are mutating')

// Confirmation is required only for destructive commands.
assertEqual(needsConfirmation('clear'), true, 'clear needs confirmation')
assertEqual(needsConfirmation('security cancel'), true, 'security cancel needs confirmation')
assertEqual(needsConfirmation('security status'), false, 'security status needs no confirmation')
assertEqual(needsConfirmation('model'), false, 'model needs no confirmation')

const calls = []
const confirm = async (text) => {
  calls.push(text)
  return true
}

assertEqual(await confirmDestructive(confirm, 'help'), true, 'read-only command needs no prompt')
assertEqual(await confirmDestructive(confirm, 'security status'), true, 'info command needs no prompt')
assertEqual(calls.length, 0, 'confirm callback is not called for non-destructive commands')

assertEqual(await confirmDestructive(confirm, 'clear'), true, 'accepted destructive command returns true')
assertEqual(calls.length, 1, 'confirm callback is called once for a destructive command')
assert(calls[0].includes('clear'), 'confirmation message names the command')

// The prompt names only the command: an argument that could carry a secret is
// never echoed.
const secret = `sk-${'a'.repeat(500)}`
const secretPrompts = []
assertEqual(await confirmDestructive(async (text) => { secretPrompts.push(text); return true }, `clear ${secret}`), true, 'destructive command with a long argument is approved')
assertEqual(secretPrompts[0].includes(secret), false, 'prompt does not echo arguments')
assertEqual(secretPrompts[0].includes('clear'), true, 'prompt still names the command')
assert(secretPrompts[0].length < 240, 'prompt stays short')

// A refusal must refuse.
assertEqual(await confirmDestructive(async () => false, 'logout'), false, 'false confirmation refuses')
assertEqual(await confirmDestructive(async () => 1, 'logout'), false, 'truthy non-boolean confirmation refuses')
assertEqual(await confirmDestructive(async () => undefined, 'security cancel'), false, 'missing confirmation refuses')

console.log('command-bridge safety PASS')
