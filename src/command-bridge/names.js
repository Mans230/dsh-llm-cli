/**
 * DSH-native command names and their provider-prefix rule.
 *
 * Plain JavaScript on purpose: the plugin's runtime entry (`index.js`) must be
 * loadable without a TypeScript transform, so host code imports this module
 * rather than the C1 `types.ts` contract.
 */

/** DSH-native commands. A selected CLI's same-named command is prefixed. */
export const RESERVED_COMMANDS = ['model', 'goal', 'compact']

/**
 * Prefix a CLI command name with its provider when DSH owns the plain name.
 * Every other CLI command keeps its native name.
 *
 * @param {string} name - CLI command name without a leading slash.
 * @param {string} provider - selected provider namespace.
 * @returns {string} the name this command registers under.
 */
export function reservedCommandName(name, provider) {
  return RESERVED_COMMANDS.includes(name) ? `${provider}:${name}` : name
}
