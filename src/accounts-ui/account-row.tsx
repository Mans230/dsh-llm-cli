/**
 * Shared read-only account row.
 *
 * The row is deliberately data-light: it renders only frozen public fields,
 * never the opaque account id, binding kind, link ids, homes, profiles or
 * action tokens. Actions, badges and quota are stable, caller-fillable slots so
 * the hosted dashboard and the standalone bundle cannot drift into two row
 * anatomies.
 *
 * Runtime imports are React and the existing `cn` utility only. This module is
 * bundled into both browser clients and must never import Node or server code.
 */
import * as React from 'react'
import { cn } from '../ui/utils'
import { ACCOUNT_ACTION_NAMES, type AccountStatus, type PublicAccount } from './types'

export type AccountStatusTone = 'positive' | 'neutral' | 'warning' | 'muted' | 'danger'

export interface AccountStatusCopy {
  readonly label: string
  readonly tone: AccountStatusTone
  /** Fixed explanation shown with the status; never colour-only signalling. */
  readonly help?: string
}

/**
 * C.2 status copy. `limited` is rate limited, never signed out, and an API key
 * is "configured" rather than falsely "validated".
 */
export const ACCOUNT_STATUS_COPY: Readonly<Record<AccountStatus, AccountStatusCopy>> = Object.freeze({
  'signed-in': Object.freeze({ label: 'Signed in', tone: 'positive' }),
  'limited': Object.freeze({ label: 'Rate limited', tone: 'warning' }),
  'signed-out': Object.freeze({ label: 'Signed out', tone: 'muted' }),
  'expired': Object.freeze({
    label: 'Re-authentication needed',
    tone: 'warning',
    help: 'The saved credential expired. Re-authentication is available where the host supports it.',
  }),
  'api-key': Object.freeze({ label: 'API key configured', tone: 'neutral' }),
  'unreadable': Object.freeze({
    label: 'Status unreadable',
    tone: 'muted',
    help: 'Re-check on the host to refresh this status and any repair options.',
  }),
  'policy-blocked': Object.freeze({
    label: 'Blocked by policy',
    tone: 'danger',
    help: 'The CLI reports this account is blocked by policy.',
  }),
  'unknown': Object.freeze({
    label: 'Status unknown',
    tone: 'muted',
    help: 'Re-check on the host to refresh this status and any repair options.',
  }),
})

/** True when no action is available, whether stated or implied by the payload. */
export function isAccountReadOnly(account: PublicAccount): boolean {
  if (Boolean(account.readOnlyReason)) return true
  return !ACCOUNT_ACTION_NAMES.some((name) => account.actions[name] === true)
}

export interface AccountRowProps extends Omit<React.ComponentProps<'li'>, 'children'> {
  account: PublicAccount
  /** Extra badges render inside the fixed badge slot. */
  badgeSlot?: React.ReactNode
  /** Mutation controls render inside the fixed trailing action slot. */
  actionSlot?: React.ReactNode
  /** Replaces the default quota summary inside the fixed quota slot. */
  quotaSlot?: React.ReactNode
  /** Host-only identity projection; remote payloads omit it anyway. */
  showIdentity?: boolean
  showQuota?: boolean
}

function formatWhen(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return new Date(value).toLocaleString()
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`
}

function reportedReset(account: PublicAccount): string | null {
  for (const limit of account.quota?.limits ?? []) {
    const reset = formatWhen(limit.resetsAt)
    if (reset !== null) return reset
  }
  return null
}

function scopeBadge(account: PublicAccount): { label: string; tone: 'positive' | 'muted' } | null {
  // Hermes exposes pool order, never an active credential.
  if (account.provider === 'hermes') {
    return account.nextUp ? { label: 'Next up', tone: 'positive' } : null
  }
  // OMP's adapter default `selected` is not a user pin.
  if (account.provider === 'omp') return null

  if (account.activeScope === 'profile-global') {
    if (account.activeKnown && account.active === true) {
      return { label: 'Active for this profile', tone: 'positive' }
    }
    if (account.selected) {
      return account.activeKnown
        ? { label: 'Selected for this profile', tone: 'muted' }
        : { label: 'Selected; active status unconfirmed', tone: 'muted' }
    }
    return null
  }
  if (account.activeScope === 'session-sticky') {
    if (account.activeKnown && account.active === true) {
      return { label: 'Active for this conversation', tone: 'positive' }
    }
    if (account.selected) return { label: 'Selected for this conversation', tone: 'muted' }
    return null
  }
  if (account.activeScope === 'spawn' && account.selected) {
    return { label: 'Selected for new sessions', tone: 'positive' }
  }
  return null
}

function scopeHelp(account: PublicAccount): string | null {
  if (account.provider === 'hermes') {
    return account.nextUp ? 'The pool strategy may still choose a different entry.' : null
  }
  if (account.provider === 'omp') {
    return account.selected || account.activeScope === 'profile-global'
      ? 'OMP chooses within this profile; this is not a per-session pin.'
      : null
  }
  if (account.provider === 'codex' || account.provider === 'grok') {
    return account.selected && account.activeScope === 'spawn'
      ? 'Existing conversations keep their current account until a new session starts.'
      : null
  }
  if (account.provider === 'opencode') {
    return account.selected || account.activeKnown ? 'A switch may require a new conversation.' : null
  }
  return null
}

function identityLine(account: PublicAccount): React.ReactNode {
  const identity = account.identity
  if (!identity) return null
  const parts: string[] = []
  if (identity.email) parts.push(identity.email)
  if (identity.workspaceName) parts.push(identity.workspaceName)
  if (identity.planType) parts.push(`${identity.planType} plan`)
  if (parts.length === 0) return null
  return (
    <p className="du-account-identity" data-slot="account-identity">
      {parts.join(' / ')}
    </p>
  )
}

function QuotaSummary({ account }: { account: PublicAccount }): React.ReactElement | null {
  const quota = account.quota
  if (!quota) return null
  if (quota.error) {
    return (
      <p className="du-account-quota-unavailable" data-slot="account-quota-unavailable" data-tone="muted">
        Quota unavailable{quota.stale ? ' (saved)' : ''}
      </p>
    )
  }
  if (quota.limits.length === 0) {
    return (
      <p className="du-account-quota-unavailable" data-slot="account-quota-unavailable" data-tone="muted">
        Quota not reported
      </p>
    )
  }
  return (
    <>
      {quota.stale ? (
        <p className="du-account-quota-stale" data-slot="account-quota-stale">
          Saved quota
        </p>
      ) : null}
      <ul className="du-account-quota-limits" data-slot="account-quota-limits">
        {quota.limits.map((limit) => {
          const reset = formatWhen(limit.resetsAt)
          const used =
            typeof limit.usedPercent === 'number' && Number.isFinite(limit.usedPercent)
              ? `${formatPercent(limit.usedPercent)} used`
              : 'Usage not reported'
          return (
            <li key={limit.id} data-slot="account-quota-limit">
              <span className="du-account-quota-label">{limit.label}</span>{' '}
              <span className="du-account-quota-used">{used}</span>
              {reset !== null ? <span className="du-account-quota-reset"> / resets {reset}</span> : null}
            </li>
          )
        })}
      </ul>
      {quota.note ? (
        <p className="du-account-quota-note" data-slot="account-quota-note">
          {quota.note}
        </p>
      ) : null}
    </>
  )
}

export function AccountRow({
  account,
  badgeSlot,
  actionSlot,
  quotaSlot,
  showIdentity = true,
  showQuota = true,
  className,
  ...rest
}: AccountRowProps): React.ReactElement {
  const copy = ACCOUNT_STATUS_COPY[account.status] ?? ACCOUNT_STATUS_COPY.unknown
  const readOnly = isAccountReadOnly(account)
  const readOnlyReason = readOnly
    ? account.readOnlyReason ?? 'Account actions are unavailable here.'
    : null
  const scope = scopeBadge(account)
  const scopeHelpText = scopeHelp(account)
  const reset = account.status === 'limited' ? reportedReset(account) : null
  const checkedAt = formatWhen(account.checkedAt)
  const quotaContent = showQuota ? quotaSlot ?? <QuotaSummary account={account} /> : null

  return (
    <li
      {...rest}
      className={cn('du-account-row', className)}
      data-slot="account-row"
      data-provider={account.provider}
      data-status={account.status}
      data-tone={copy.tone}
    >
      <span
        className="du-account-status-icon"
        data-slot="account-status-icon"
        data-tone={copy.tone}
        aria-hidden="true"
      />
      <div className="du-account-body" data-slot="account-body">
        <div className="du-account-heading" data-slot="account-heading">
          <span className="du-account-label" data-slot="account-label">
            {account.label}
          </span>
          <div className="du-account-badges" data-slot="account-badges">
            {readOnly ? (
              <span className="du-account-badge" data-tone="muted">
                Read-only
              </span>
            ) : null}
            {scope ? (
              <span className="du-account-badge" data-tone={scope.tone}>
                {scope.label}
              </span>
            ) : null}
            {badgeSlot}
          </div>
        </div>

        {showIdentity ? identityLine(account) : null}

        <p className="du-account-status" data-slot="account-status" data-tone={copy.tone}>
          <span className="du-sr-only">Status: </span>
          <span className="du-account-status-label">{copy.label}</span>
          {reset !== null ? <span className="du-account-status-reset"> Resets {reset}</span> : null}
        </p>
        {account.statusDetail ? (
          <p className="du-account-detail" data-slot="account-status-detail">
            {account.statusDetail}
          </p>
        ) : null}
        {copy.help ? (
          <p className="du-account-help" data-slot="account-status-help">
            {copy.help}
          </p>
        ) : null}
        {readOnlyReason ? (
          <p className="du-account-readonly" data-slot="account-readonly">
            {readOnlyReason}
          </p>
        ) : null}
        {scopeHelpText ? (
          <p className="du-account-help" data-slot="account-scope-help">
            {scopeHelpText}
          </p>
        ) : null}
        {account.inUseBySessions > 0 ? (
          <p className="du-account-in-use" data-slot="account-in-use">
            In use by {account.inUseBySessions}{' '}
            {account.inUseBySessions === 1 ? 'session' : 'sessions'}
          </p>
        ) : null}
        {account.stale ? (
          <p className="du-account-stale" data-slot="account-stale">
            Showing saved status
            {checkedAt !== null ? ` from ${checkedAt}` : ''}
          </p>
        ) : null}

        <div
          className="du-account-quota"
          data-slot="account-quota"
          {...(quotaContent
            ? { role: 'group', 'aria-label': `Quota for ${account.label}` }
            : {})}
        >
          {quotaContent}
        </div>
      </div>

      <div
        className="du-account-actions"
        data-slot="account-actions"
        {...(actionSlot
          ? { role: 'group', 'aria-label': `Actions for ${account.label}` }
          : {})}
      >
        {actionSlot}
      </div>
    </li>
  )
}
