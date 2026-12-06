/**
 * Interactive command fallback.
 *
 * Pickers, editors, and browser prompts cannot be relayed safely over the
 * command bridge, so DSH shows the CLI's visible screen and asks the user to
 * finish in the CLI. The viewport is untrusted terminal output: escapes are
 * removed, fixed-width padding and CRLF are normalized, and the body is
 * bounded so a large screen cannot flood the conversation.
 */

const MAX_VIEWPORT = 6000

// OSC (window titles, hyperlinks), CSI (colour, cursor moves, erases), and the
// remaining two-byte escape sequences. OSC goes first because its payload may
// contain characters the CSI pattern would otherwise leave behind.
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ANSI_ESCAPE = /\x1b[@-_]/g

// C0 controls, DEL, and C1 controls that can survive a terminal snapshot.
// Newlines and tabs are handled separately because they are layout, not noise.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

/**
 * @param {string | { name?: string }} command
 * @returns {string}
 */
function commandName(command) {
  if (typeof command === 'string') return command
  return String(command?.name ?? '')
}

/**
 * @param {unknown} viewport
 * @returns {string} The cleaned screen, or an empty string when nothing visible
 *   remains.
 */
function sanitizeViewport(viewport) {
  const cleaned = String(viewport ?? '')
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_ESCAPE, '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '')

  if (cleaned.trim() === '') return ''

  // Bound after sanitizing so removed escapes do not count against the limit.
  // Keep the tail: pickers and confirmations put the actionable prompt at the
  // bottom of the visible screen, so the newest lines matter most.
  return cleaned.length > MAX_VIEWPORT ? cleaned.slice(-MAX_VIEWPORT) : cleaned
}

/**
 * Turn a command's visible screen into a DSH `CommandResult`.
 *
 * @param {string | { name?: string }} command
 * @param {unknown} viewport The rendered terminal screen while the CLI waits.
 * @returns {{ kind: 'success' | 'error', text: string }}
 */
export function interactiveResult(command, viewport) {
  const name = commandName(command)
  const screen = sanitizeViewport(viewport)

  if (screen === '') {
    return {
      kind: 'error',
      text: `${name} needs input, but the CLI returned no prompt. Open the CLI to continue.`,
    }
  }

  return {
    kind: 'success',
    text: `${name} needs input:\n${screen}\nOpen the CLI to answer.`,
  }
}
