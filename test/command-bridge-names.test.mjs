/**
 * The plain-JS reserved-name helper the plugin's host code uses. It must match
 * the C1 contract, but it is importable without a TypeScript transform.
 */
import { assertEqual } from './_assert.mjs'
import { RESERVED_COMMANDS, reservedCommandName } from '../src/command-bridge/names.js'

assertEqual(RESERVED_COMMANDS, ['model', 'goal', 'compact'], 'reserved commands are the DSH-native three')
assertEqual(reservedCommandName('model', 'omp'), 'omp:model', 'reserved name is provider-prefixed')
assertEqual(reservedCommandName('goal', 'hermes'), 'hermes:goal', 'reserved goal name is provider-prefixed')
assertEqual(reservedCommandName('compact', 'opencode'), 'opencode:compact', 'reserved compact name is provider-prefixed')
assertEqual(reservedCommandName('review', 'omp'), 'review', 'non-reserved name is unchanged')
assertEqual(reservedCommandName('Session', 'omp'), 'Session', 'matching is case-sensitive')

console.log('command-bridge names PASS')
