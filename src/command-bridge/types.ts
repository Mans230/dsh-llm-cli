/**
 * Command bridge contract.
 *
 * A provider-neutral descriptor for a CLI's slash commands, the catalog a CLI
 * exposes, and the small session/result types passed between the host and a
 * per-CLI provider bridge. Everything here is type-only at runtime except the
 * reserved-name helper and its constant.
 */

export type CliCommandExecution = 'protocol' | 'pty' | 'interactive'

export interface CliCommandSubcommand {
  name: string
  description: string
  usage?: string
}

export interface CliCommand {
  name: string
  description: string
  aliases?: string[]
  inputHint?: string
  subcommands?: CliCommandSubcommand[]
  source: 'builtin' | 'plugin' | 'skill' | 'custom'
  execution: CliCommandExecution
}

export interface CommandCatalog {
  provider: string
  commands: CliCommand[]
  fetchedAt: number
  version?: string
}

export interface CliSessionRef {
  dshSessionId: string
  provider: string
  cliSessionId: string
  replayThroughSeq: number
  updatedAt: number
}

export interface CommandRunResult {
  text: string
  needsInput?: boolean
  status?: 'completed' | 'cancelled' | 'timeout'
}

export interface ProviderBridge {
  loadCatalog(provider: string, signal?: AbortSignal): Promise<CommandCatalog>
  runCommand(input: { provider: string; command: CliCommand; rawInput: string; agent: unknown; signal: AbortSignal }): Promise<CommandRunResult>
  ensureSession(input: { provider: string; agent: unknown; signal: AbortSignal }): Promise<CliSessionRef>
}

/** DSH-native commands. A selected CLI's same-named command is prefixed. */
export const RESERVED_COMMANDS = ['model', 'goal', 'compact'] as const

/**
 * Prefix a CLI command name with its provider when DSH owns the plain name.
 * Every other CLI command keeps its native name.
 */
export function reservedCommandName(name: string, provider: string): string {
  return (RESERVED_COMMANDS as readonly string[]).includes(name) ? `${provider}:${name}` : name
}
