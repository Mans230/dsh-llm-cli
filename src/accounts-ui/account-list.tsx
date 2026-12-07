/**
 * Shared read-only account list.
 *
 * Providers are grouped in payload order (or an explicit caller order), each
 * under its CLI heading. Missing CLIs, empty providers, saved provider errors,
 * a degraded registry and a remote/read-only view stay distinct. Pending
 * operations are intentionally not rendered here; WP54 owns that component.
 *
 * Runtime imports are React, the existing `cn` utility and the sibling row.
 * This module must never import Node or server code.
 */
import * as React from 'react'
import { cn } from '../ui/utils'
import { AccountRow } from './account-row'
import type {
  AccountsInventory,
  AccountsProvider,
  ProviderId,
  PublicAccount,
} from './types'

export const PROVIDER_LABELS: Readonly<Record<ProviderId, string>> = Object.freeze({
  codex: 'Codex',
  grok: 'Grok',
  opencode: 'OpenCode',
  omp: 'OMP',
  hermes: 'Hermes',
})

export type AccountSlotRenderer = (
  account: PublicAccount,
  provider: AccountsProvider,
) => React.ReactNode

export interface AccountListProps {
  inventory: AccountsInventory
  /** Optional caller order/filter. Unknown ids are ignored. */
  providers?: readonly ProviderId[]
  className?: string
  showIdentity?: boolean
  showQuota?: boolean
  /** Hosted cards already carry a CLI heading; callers may suppress this one. */
  showProviderHeader?: boolean
  /** Replacement copy for a completely empty inventory. */
  emptyMessage?: React.ReactNode
  badgeSlot?: AccountSlotRenderer
  actionSlot?: AccountSlotRenderer
  quotaSlot?: AccountSlotRenderer
}

function accountCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'account' : 'accounts'}`
}

function ProviderNotes({ provider }: { provider: AccountsProvider }): React.ReactElement | null {
  if (provider.notes.length === 0) return null
  return (
    <ul className="du-account-notes" data-slot="provider-notes">
      {provider.notes.map((note) => (
        <li key={`${note.code}:${note.message}`}>{note.message}</li>
      ))}
    </ul>
  )
}

function ProviderErrors({ provider }: { provider: AccountsProvider }): React.ReactElement | null {
  if (provider.errors.length === 0) return null
  return (
    <div className="du-account-provider-error" data-slot="provider-error" role="status">
      <p>Showing saved status because the last probe did not finish.</p>
      <ul>
        {provider.errors.map((error) => (
          <li key={`${error.code}:${error.message}`}>{error.message}</li>
        ))}
      </ul>
    </div>
  )
}

interface ProviderGroupProps {
  provider: AccountsProvider
  showIdentity: boolean
  showQuota: boolean
  showProviderHeader: boolean
  badgeSlot?: AccountSlotRenderer
  actionSlot?: AccountSlotRenderer
  quotaSlot?: AccountSlotRenderer
}

function ProviderGroup({
  provider,
  showIdentity,
  showQuota,
  showProviderHeader,
  badgeSlot,
  actionSlot,
  quotaSlot,
}: ProviderGroupProps): React.ReactElement {
  const label = PROVIDER_LABELS[provider.id] ?? provider.id
  // useId keeps the heading reference unique when a host renders more than one
  // account list for the same provider (for example one per CLI card).
  const instanceId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const headingId = `accounts-${provider.id}-${instanceId}`

  return (
    <section
      className="du-account-provider"
      data-slot="account-provider"
      data-provider={provider.id}
      aria-labelledby={showProviderHeader ? headingId : undefined}
      aria-label={showProviderHeader ? undefined : `${label} accounts`}
    >
      {showProviderHeader ? (
        <header className="du-account-provider-header" data-slot="account-provider-header">
          <h3 id={headingId}>{label}</h3>
          <span className="du-account-provider-meta">
            {provider.installed ? accountCountLabel(provider.accounts.length) : 'Not installed'}
          </span>
        </header>
      ) : null}

      {!provider.installed ? (
        <p className="du-account-provider-absent" data-slot="provider-absent">
          Install on host to manage {label} accounts.
        </p>
      ) : (
        <>
          <ProviderErrors provider={provider} />
          {provider.errors.length === 0 && (provider.status === 'error' || provider.stale) ? (
            <p className="du-account-provider-stale" data-slot="provider-stale">
              Showing saved status.
            </p>
          ) : null}

          {provider.accounts.length === 0 ? (
            <p className="du-account-provider-empty" data-slot="provider-empty">
              No accounts linked
            </p>
          ) : (
            <ul className="du-account-list" data-slot="account-list" role="list" aria-label={`${label} accounts`}>
              {provider.accounts.map((account) => (
                <AccountRow
                  key={account.id}
                  account={account}
                  showIdentity={showIdentity}
                  showQuota={showQuota}
                  badgeSlot={badgeSlot?.(account, provider)}
                  actionSlot={actionSlot?.(account, provider)}
                  quotaSlot={quotaSlot?.(account, provider)}
                />
              ))}
            </ul>
          )}

          <ProviderNotes provider={provider} />
        </>
      )}
    </section>
  )
}

export function AccountList({
  inventory,
  providers,
  className,
  showIdentity = true,
  showQuota = true,
  showProviderHeader = true,
  emptyMessage,
  badgeSlot,
  actionSlot,
  quotaSlot,
}: AccountListProps): React.ReactElement {
  const byId = new Map<ProviderId, AccountsProvider>(
    inventory.providers.map((provider) => [provider.id, provider]),
  )
  const order = providers ?? inventory.providers.map((provider) => provider.id)
  const seen = new Set<ProviderId>()
  const groups: AccountsProvider[] = []
  for (const id of order) {
    const provider = byId.get(id)
    if (!provider || seen.has(id)) continue
    seen.add(id)
    groups.push(provider)
  }

  return (
    <div
      className={cn('du-accounts', className)}
      data-slot="accounts"
      data-remote={inventory.remote ? 'true' : 'false'}
      data-can-manage={inventory.canManage ? 'true' : 'false'}
    >
      {inventory.registry.degraded ? (
        <p className="du-account-banner" data-slot="registry-degraded" role="status">
          The account registry needs repair. Saved rows are shown read-only until the CLI host repairs it.
        </p>
      ) : null}
      {inventory.remote || !inventory.canManage ? (
        <p className="du-account-banner" data-slot="accounts-readonly" role="status">
          {inventory.remote
            ? 'Remote view: account changes are managed on the CLI host.'
            : 'Read-only view: account changes are unavailable here.'}
        </p>
      ) : null}

      {groups.length === 0 ? (
        <p className="du-accounts-empty" data-slot="accounts-empty">
          {emptyMessage ?? 'No accounts linked yet.'}
        </p>
      ) : (
        <div className="du-account-groups" data-slot="account-groups">
          {groups.map((provider) => (
            <ProviderGroup
              key={provider.id}
              provider={provider}
              showIdentity={showIdentity}
              showQuota={showQuota}
              showProviderHeader={showProviderHeader}
              badgeSlot={badgeSlot}
              actionSlot={actionSlot}
              quotaSlot={quotaSlot}
            />
          ))}
        </div>
      )}
    </div>
  )
}
