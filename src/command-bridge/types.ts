/**
 * Command bridge contract.
 *
 * A provider-neutral descriptor for a CLI's slash commands, the catalog a CLI
 * exposes, and the small session/result types passed between the host and a
 * per-CLI provider bridge. Everything here is type-only: the runtime
 * reserved-name helper lives in `names.js`, which host code imports directly.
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
  source: 'builtin' | 'plugin' | 'skill' | 'file' | 'custom'
  execution: CliCommandExecution
}

export interface CommandCatalog {
  provider: string
  commands: CliCommand[]
  fetchedAt: number
  version?: string
}

export interface AccountBinding {
  /** Managed registry row id, or null only for an operational legacy binding. */
  accountId: string | null
  /** Opaque binding fingerprint; never a path, profile, label or secret. */
  bindingKey: string
  /** Store generation at commit time; profile-global providers compare it. */
  generation: number
  proof: 'legacy' | 'home' | 'profile' | 'global' | 'provider-managed'
}

export interface CliSessionRef {
  dshSessionId: string
  provider: string
  cliSessionId: string
  replayThroughSeq: number
  /** Fingerprint of the transcript through `replayThroughSeq`; detects rewrites. */
  replayDigest?: string
  /**
   * Additive accounts 0.8.8 field. Persist only non-secret binding identity at
   * the same commit point as the CLI session id/watermark; old refs omit it.
   */
  accountBinding?: AccountBinding
  updatedAt: number
}

export interface CommandRunResult {
  text: string
  needsInput?: boolean
  status?: 'completed' | 'cancelled' | 'timeout'
}

/**
 * Context a catalog is loaded for. Most catalogs are provider-scoped and ignore
 * it; session-scoped providers (Grok over ACP) build their catalog from the
 * session's agent, cwd, trust and loaded skills.
 *
 * `sessionId` is the DSH session id — the key `catalogCacheKey` uses. It is not
 * the CLI's own id. `cliSessionId` is the provider/CLI session id (for example
 * an ACP `ses_...`), supplied only so a provider can validate a session-scoped
 * catalog payload against the CLI session it belongs to; it never affects the
 * cache key.
 */
export interface CatalogContext {
  agent?: unknown
  /** DSH session id; the identity `catalogCacheKey` keys session catalogs on. */
  sessionId?: string
  /** Provider/CLI session id (e.g. an ACP `ses_...`); payload validation only. */
  cliSessionId?: string
  cwd?: string
}

export interface ProviderBridge {
  loadCatalog(provider: string, signal?: AbortSignal, context?: CatalogContext): Promise<CommandCatalog>
  /** `session` catalogs must be cached per session; defaults to `provider`. */
  catalogScope?: 'provider' | 'session'
  /** Overrides `catalogScope`; must return a non-empty cache key. */
  catalogKey?(provider: string, context?: CatalogContext): string
  runCommand(input: { provider: string; command: CliCommand; rawInput: string; agent: unknown; signal: AbortSignal }): Promise<CommandRunResult>
  ensureSession(input: { provider: string; agent: unknown; signal: AbortSignal }): Promise<CliSessionRef>
}
