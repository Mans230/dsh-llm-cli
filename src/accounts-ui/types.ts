/**
 * Browser-side types for the frozen accounts 0.8.8 public contract.
 *
 * These declarations mirror the final allowlist in
 * `src/accounts/public-view.js` and the B.3 response schema. They are shared by
 * the hosted dashboard and the standalone bundle, so this module must stay
 * type/data-only: never import `node:*`, `src/accounts/**` or React here.
 *
 * The runtime tuples below are the single source of truth for each closed
 * union. They are frozen so a rendered row cannot mutate the shared contract.
 */

export const PROVIDER_IDS = Object.freeze(['codex', 'grok', 'opencode', 'omp', 'hermes'] as const)
export const PROVIDER_STATUSES = Object.freeze(['ok', 'empty', 'error'] as const)
export const ACCOUNT_STATUSES = Object.freeze([
  'signed-in',
  'limited',
  'signed-out',
  'expired',
  'api-key',
  'unreadable',
  'policy-blocked',
  'unknown',
] as const)
export const AUTH_TYPES = Object.freeze(['oauth', 'api_key', 'env', 'unknown'] as const)
export const BINDING_KINDS = Object.freeze([
  'default',
  'grokHome',
  'codexHome',
  'ompCredential',
  'opencodeCredential',
  'hermesCredential',
] as const)
export const ACTIVE_SCOPES = Object.freeze([
  'spawn',
  'profile-global',
  'session-sticky',
  'pool-next-up',
  'none',
] as const)
export const ACCOUNT_ACTION_NAMES = Object.freeze([
  'add',
  'use',
  'remove',
  'reAuth',
  'deleteData',
  'rename',
] as const)
export const USE_MODES = Object.freeze(['home', 'activate', 'priority'] as const)
export const OPERATION_ACTIONS = Object.freeze([
  'add',
  'use',
  'remove',
  'reauth',
  'rename',
  'cancel',
  'complete',
  'deleteData',
  'resetRegistry',
] as const)
export const OPERATION_STATES = Object.freeze([
  'starting',
  'pending',
  'verifying',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
] as const)

export type ProviderId = (typeof PROVIDER_IDS)[number]
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number]
/**
 * `limited` is a first-class state: rate limited, not signed out, and never a
 * trigger for an automatic login. `unknown`/`unreadable` stay muted and honest.
 */
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number]
export type AuthType = (typeof AUTH_TYPES)[number]
export type BindingKind = (typeof BINDING_KINDS)[number]
export type ActiveScope = (typeof ACTIVE_SCOPES)[number]
export type AccountActionName = (typeof ACCOUNT_ACTION_NAMES)[number]
export type UseMode = (typeof USE_MODES)[number]
export type OperationAction = (typeof OPERATION_ACTIONS)[number]
/** `pending` (and `starting`/`verifying`) operations may carry an instruction. */
export type OperationState = (typeof OPERATION_STATES)[number]

export interface PublicNote {
  readonly code: string
  readonly message: string
}

export interface PublicError {
  readonly code: string
  readonly message: string
}

export interface AccountsRegistryState {
  readonly degraded: boolean
  /** Present only when `degraded` is true; no other registry field crosses. */
  readonly code?: 'REGISTRY_DEGRADED'
}

export interface PublicCapabilities {
  /** The endpoint exists only for adapters that can list. */
  readonly list: true
  /** `false`, or the provider-advertised add method ids. */
  readonly add: false | readonly string[]
  /** `false` when the provider cannot select a managed account. */
  readonly use: false | UseMode
  readonly remove: boolean
  readonly reAuth: boolean
  readonly deleteData: boolean
}

export interface PublicAccountActions {
  readonly add: boolean
  readonly use: boolean
  readonly remove: boolean
  readonly reAuth: boolean
  readonly deleteData: boolean
  readonly rename: boolean
}

/** Local-only identity projection; omitted entirely for remote owners. */
export interface PublicAccountIdentity {
  readonly email?: string
  readonly planType?: string
  readonly workspaceName?: string
  readonly principalType?: string
}

export interface PublicQuotaLimit {
  readonly id: string
  readonly label: string
  readonly usedPercent?: number
  readonly resetsAt?: number
  readonly windowMinutes?: number
}

export interface PublicAccountQuota {
  readonly checkedAt: number | null
  readonly stale: boolean
  readonly limits: readonly PublicQuotaLimit[]
  readonly note?: string
  readonly error?: PublicError
}

/**
 * One account row.
 *
 * A read-only row carries `readOnlyReason` and serializes every action as
 * `false`; there is no separate public `readOnly` boolean. `active`, `identity`
 * and `quota` are absent when unknown, never `null`.
 */
export interface PublicAccount {
  readonly id: string
  readonly provider: ProviderId
  readonly label: string
  readonly linkIds: readonly string[]
  readonly authType: AuthType
  readonly status: AccountStatus
  readonly statusDetail?: string
  readonly bindingKind: BindingKind | 'unknown'
  readonly activeScope: ActiveScope
  readonly selected: boolean
  readonly activeKnown: boolean
  readonly active?: boolean
  readonly nextUp: boolean
  readonly inUseBySessions: number
  readonly checkedAt: number | null
  readonly stale: boolean
  readonly readOnlyReason?: string
  readonly actions: PublicAccountActions
  readonly identity?: PublicAccountIdentity
  readonly quota?: PublicAccountQuota
}

export interface PublicOperationInstruction {
  readonly url?: string
  readonly code?: string
  readonly note?: string
}

/**
 * One manager-owned operation. Instructions exist only in `starting`/`pending`;
 * terminal states retain no URL, code or secret.
 */
export interface PublicOperation {
  readonly id: string
  readonly provider: ProviderId
  readonly accountId?: string
  readonly action: OperationAction
  readonly state: OperationState
  readonly expiresAt: number
  readonly instruction?: PublicOperationInstruction
  readonly error?: PublicError
}

export interface AccountsProvider {
  readonly id: ProviderId
  readonly installed: boolean
  readonly status: ProviderStatus
  readonly checkedAt: number | null
  readonly stale: boolean
  readonly capabilities: PublicCapabilities
  readonly accounts: readonly PublicAccount[]
  readonly notes: readonly PublicNote[]
  readonly errors: readonly PublicError[]
  readonly pending: readonly PublicOperation[]
}

/**
 * `GET /llm-cli/accounts.json`.
 *
 * `actionToken` is the dedicated action header value for the owner GET. It is
 * held in memory only and must never enter logs, storage or a summary payload.
 */
export interface AccountsInventory {
  readonly version: 1
  readonly revision: string
  readonly generatedAt: number
  readonly remote: boolean
  readonly canManage: boolean
  readonly canEnterSecrets: boolean
  readonly actionToken: string
  readonly registry: AccountsRegistryState
  readonly providers: readonly AccountsProvider[]
}

/** `GET /llm-cli/accounts.json?operationId=...`. */
export interface AccountsOperationResponse {
  readonly version: 1
  readonly operation: PublicOperation
}
