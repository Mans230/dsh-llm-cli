/**
 * Shared read-only accounts seam.
 *
 * This barrel is the single browser-facing import surface for the account row,
 * list and owner inventory hook. Hosted and standalone entry points re-export
 * these names through the dashboard bundle; the modules themselves stay
 * independent of Node, the server account runtime and either renderer.
 *
 * The seam is additive: importing a component does not start a probe, read a
 * token or touch browser storage.
 */

export { AccountRow, ACCOUNT_STATUS_COPY, isAccountReadOnly } from './account-row'
export type { AccountRowProps, AccountStatusCopy, AccountStatusTone } from './account-row'

export { AccountList, PROVIDER_LABELS } from './account-list'
export type { AccountListProps, AccountSlotRenderer } from './account-list'

export {
  useAccounts,
  accountsInventoryUrl,
  ACCOUNTS_INVENTORY_PATH,
  ACCOUNTS_POLL_MS,
} from './use-accounts'
export type {
  AccountsActionRequest,
  AccountsActionResult,
  AccountsClientError,
  AccountsClientStatus,
  UseAccountsOptions,
  UseAccountsResult,
} from './use-accounts'

export * from './types'
