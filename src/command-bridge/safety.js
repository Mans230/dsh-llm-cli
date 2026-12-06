/**
 * Command bridge safety.
 *
 * Sanitizes arbitrary composer text before it can reach a PTY, classifies a
 * command by how risky it is, and gates destructive commands behind an
 * approval callback. The name sets are deliberately conservative: an unknown
 * command is `mutating`, never `read-only`.
 */

const MAX_INPUT = 4000

// Control characters other than a plain space are separators, not content.
// Replacing them (rather than deleting them) prevents `help\nclear` from
// collapsing into a different command word. The C1 range matters: U+0085 is
// NEL, a Unicode line break that terminals can act on.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

export function sanitizeCommandInput(raw) {
  return String(raw ?? '')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_INPUT)
}

// A context rewrite (`compress`/`compact`) is destructive of conversation
// context even though it deletes no files; the authority requires consent.
const DESTRUCTIVE = new Set(['clear', 'reset', 'new', 'delete', 'remove', 'rm', 'kill', 'logout', 'handoff', 'share', 'publish', 'deploy', 'compress', 'compact'])
const DESTRUCTIVE_PHRASES = ['security cancel', 'session delete']

const INTERACTIVE = new Set(['login', 'settings', 'setup', 'model', 'switch', 'agents', 'git', 'open', 'handoff', 'browser'])
const INTERACTIVE_PHRASES = ['todo edit', 'plan-review']

const LONG_RUNNING = new Set(['ratchet', 'loop', 'goal', 'review'])
const LONG_RUNNING_PHRASES = ['security scan']

const READ_ONLY = new Set(['help', 'version', 'status', 'info', 'list', 'show', 'ls', 'whoami', 'catalog', 'docs', 'history', 'search', 'find', 'grep', 'ping'])
const READ_ONLY_PHRASES = ['security status', 'session info', 'session list']

function normalize(command) {
  // Classify the same plain text the sanitizer would produce: control
  // characters are separators, so `security\ncancel` cannot dodge the gate.
  // Trim and collapse first so a padded slash command is still recognized as
  // one; strip the slash, then trim again for a space after the slash.
  return String(command ?? '')
    .replace(CONTROL, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^\/+/, '')
    .trim()
    .toLowerCase()
}

const COMMAND_PHRASES = new Set([...DESTRUCTIVE_PHRASES, ...INTERACTIVE_PHRASES, ...LONG_RUNNING_PHRASES, ...READ_ONLY_PHRASES])
const MAX_PROMPT_NAME = 200

// Name the command, never its arguments: the prompt must not echo a token that
// could carry a secret. Known two-word names stay readable; anything else is
// reduced to its first token and bounded.
function promptName(command) {
  const tokens = normalize(command).split(' ').filter(Boolean)
  const phrase = tokens.slice(0, 2).join(' ')
  const name = COMMAND_PHRASES.has(phrase) ? phrase : (tokens[0] ?? '')
  return name.slice(0, MAX_PROMPT_NAME)
}

function classifyNormalized(command) {
  const tokens = command.split(' ')
  const name = tokens[0]
  const phrase = tokens.slice(0, 2).join(' ')

  // Destructive wins every overlap, including `handoff` and any command that
  // merely starts with a destructive name.
  if (DESTRUCTIVE_PHRASES.includes(phrase) || DESTRUCTIVE.has(name)) return 'destructive'
  if (INTERACTIVE_PHRASES.includes(phrase) || INTERACTIVE.has(name)) return 'interactive'
  if (LONG_RUNNING_PHRASES.includes(phrase) || LONG_RUNNING.has(name)) return 'long-running'
  if (READ_ONLY_PHRASES.includes(phrase) || READ_ONLY.has(name)) return 'read-only'
  return 'mutating'
}

/** @returns {'read-only' | 'mutating' | 'destructive' | 'interactive' | 'long-running'} */
export function classifyCommand(command) {
  return classifyNormalized(normalize(command))
}

export function needsConfirmation(command) {
  return classifyCommand(command) === 'destructive'
}

/**
 * Approve a destructive command before its PTY starts. Non-destructive
 * commands pass straight through; a destructive command calls `confirm` with a
 * short message naming the command (never its arguments). The callback must
 * resolve exactly `true`; everything else, including other truthy values and a
 * missing callback, refuses.
 */
export async function confirmDestructive(confirm, command) {
  if (!needsConfirmation(command)) return true
  if (typeof confirm !== 'function') return false
  return (await confirm(`Run destructive command "/${promptName(command)}"?`)) === true
}
