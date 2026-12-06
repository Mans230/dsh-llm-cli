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
// collapsing into a different command word.
const CONTROL = /[\u0000-\u001f\u007f]/g

export function sanitizeCommandInput(raw) {
  return String(raw ?? '')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_INPUT)
}

const DESTRUCTIVE = new Set(['clear', 'reset', 'new', 'delete', 'remove', 'rm', 'kill', 'logout', 'handoff', 'share', 'publish', 'deploy'])
const DESTRUCTIVE_PHRASES = ['security cancel', 'session delete']

const INTERACTIVE = new Set(['login', 'settings', 'setup', 'model', 'switch', 'agents', 'git', 'open', 'handoff', 'browser'])
const INTERACTIVE_PHRASES = ['todo edit', 'plan-review']

const LONG_RUNNING = new Set(['ratchet', 'loop', 'goal', 'review'])
const LONG_RUNNING_PHRASES = ['security scan']

const READ_ONLY = new Set(['help', 'version', 'status', 'info', 'list', 'show', 'ls', 'whoami', 'catalog', 'docs', 'history', 'search', 'find', 'grep', 'ping'])
const READ_ONLY_PHRASES = ['security status', 'session info', 'session list']

function normalize(command) {
  return String(command ?? '')
    .replace(/^\/+/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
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
 * message naming it. Anything other than a truthy answer refuses.
 */
export async function confirmDestructive(confirm, command) {
  if (!needsConfirmation(command)) return true
  if (typeof confirm !== 'function') return false
  const name = normalize(command)
  return (await confirm(`Run destructive command "/${name}"?`)) === true
}
