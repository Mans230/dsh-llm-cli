/**
 * Per-link provider quota: pure normalizers for the usage shapes each CLI
 * publishes, plus the secret-safe OpenCode Go probe. Nothing here touches the
 * network or a child process by itself except the two documented helpers, which
 * take their transport as an argument so tests can drive them without an
 * account.
 *
 * The public shape every normalizer returns is the route-facts contract:
 *
 *   {
 *     source, checkedAt, plan?,
 *     limits: [{ id, label, usedPercent, resetsAt, windowMinutes, status, note? }],
 *     note?, error?
 *   }
 *
 * `status` is always one of ok/warning/exhausted/unknown, `usedPercent` is
 * clamped to 0-100 and `resetsAt` is epoch milliseconds. Provider account ids,
 * emails, org ids and raw credentials never leave this module.
 */

/** How long a link quota answer is reused before another probe. */
export const QUOTA_TTL_MS = 60 * 1000

const OPENCODE_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'
const OPENCODE_ZEN_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'

/** One status vocabulary for every provider. */
export function quotaStatus(usedPercent, { exhausted = false, unknown = false } = {}) {
  if (exhausted) return 'exhausted'
  if (unknown) return 'unknown'
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return 'unknown'
  if (usedPercent >= 100) return 'exhausted'
  if (usedPercent >= 80) return 'warning'
  return 'ok'
}

/** Clamp a percent; non-numbers stay undefined rather than becoming zero. */
export function clampPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, value))
}

/** Normalize seconds, milliseconds, numeric strings and ISO strings to epoch ms. */
export function normalizeResetsAt(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value < 1e12 ? value * 1000 : value)
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const numeric = Number(value)
    if (Number.isFinite(numeric) && numeric > 0) return normalizeResetsAt(numeric)
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** Minutes from a duration in milliseconds, when the source provides one. */
export function windowMinutesFrom(durationMs) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return undefined
  return Math.max(1, Math.round(durationMs / 60000))
}

/**
 * Flatten a note to one safe line. Quotes and paths can leak a home directory,
 * an email can leak an account identity and a token can leak a credential, so
 * all three are reduced before the note reaches route facts.
 */
export function sanitizeQuotaText(value, max = 300) {
  if (value === undefined || value === null) return undefined
  const text = String(value)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<account>')
    .replace(/\b(?:sk|pk|rk|key)-[A-Za-z0-9_-]{6,}\b/gi, '<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
    .replace(/\b[A-Za-z]:\\[^\s]+/g, '<path>')
    .replace(/(?:~|\/home|\/Users|\/root)\/[^\s]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 0 ? text.slice(0, max) : undefined
}

/** Normalize one limit to the contract, dropping provider account metadata. */
function contractLimit(limit, fallbackLabel = 'usage limit') {
  if (!limit || typeof limit !== 'object') return undefined
  const usedPercent = clampPercent(
    typeof limit.usedPercent === 'number' ? limit.usedPercent : limit.used_percent,
  )
  const resetsAt = normalizeResetsAt(limit.resetsAt ?? limit.resets_at ?? limit.resetAt)
  const windowMinutes = typeof limit.windowMinutes === 'number' && Number.isFinite(limit.windowMinutes) && limit.windowMinutes > 0
    ? Math.round(limit.windowMinutes)
    : windowMinutesFrom(limit.durationMs)
  const note = sanitizeQuotaText(limit.note)
  const label = sanitizeQuotaText(limit.label) ?? fallbackLabel
  const id = sanitizeQuotaText(limit.id) ?? 'limit'
  return {
    id: id.slice(0, 120),
    label: label.slice(0, 120),
    usedPercent,
    resetsAt,
    windowMinutes,
    status: quotaStatus(usedPercent, {
      exhausted: limit.exhausted === true || /exhaust|rate.?limit|blocked|denied/i.test(String(limit.status ?? '')),
    }),
    ...(note ? { note } : {}),
  }
}

/**
 * Build the exact route-facts quota contract. Every producer goes through here
 * so a missing field cannot leak an account object or a raw credential.
 */
export function buildQuota({ source, checkedAt = Date.now(), plan, limits = [], note, error } = {}) {
  const normalizedLimits = []
  for (const [index, limit] of (Array.isArray(limits) ? limits : []).entries()) {
    const normalized = contractLimit(limit, `limit ${index + 1}`)
    if (normalized) normalizedLimits.push(normalized)
  }
  const safePlan = sanitizeQuotaText(plan)
  const safeNote = sanitizeQuotaText(note)
  const safeError = sanitizeQuotaText(error)
  // The host UI reads `unavailableReason`; the older surface reads `note` /
  // `error`. Emit all three for an unavailable quota so every consumer can
  // explain why instead of showing only "Quota unavailable".
  const unavailableReason = normalizedLimits.length === 0
    ? (safeNote ?? safeError ?? 'Quota unavailable')
    : undefined
  return {
    source: typeof source === 'string' && source.length > 0 ? source : 'unknown',
    checkedAt: Number.isFinite(checkedAt) ? checkedAt : Date.now(),
    ...(safePlan ? { plan: safePlan.slice(0, 120) } : {}),
    limits: normalizedLimits,
    ...(safeNote ? { note: safeNote } : {}),
    ...(safeError ? { error: safeError } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
  }
}

/** A quota that is intentionally unavailable, never a fake zero. */
export function unavailableQuota(source, note, { checkedAt, error } = {}) {
  return buildQuota({ source, checkedAt, limits: [], note, error })
}

/**
 * Codex `account/rateLimits/read`: primary is the short (5-hour) window and
 * secondary the weekly one. `resetsAt` arrives in seconds.
 */
export function normalizeCodexLimits(result, { now = Date.now(), source = 'codex' } = {}) {
  if (result?.signedOut === true) {
    return unavailableQuota(source, result.note ?? 'ChatGPT sign-in required for Codex quota', { checkedAt: now })
  }
  const windows = [
    ['primary', '5h', '5-hour window', 300],
    ['secondary', '7d', '7-day window', 10080],
  ]
  const limits = []
  for (const [key, id, label, fallbackMinutes] of windows) {
    const window = result?.[key]
    if (!window || typeof window !== 'object') continue
    const usedPercent = clampPercent(
      typeof window.usedPercent === 'number' ? window.usedPercent : window.used_percent,
    )
    if (usedPercent === undefined) continue
    limits.push({
      id,
      label,
      usedPercent,
      resetsAt: normalizeResetsAt(window.resetsAt),
      windowMinutes: Number.isFinite(window.windowDurationMins) && window.windowDurationMins > 0
        ? Math.round(window.windowDurationMins)
        : fallbackMinutes,
      status: quotaStatus(usedPercent),
    })
  }
  if (limits.length === 0) {
    return unavailableQuota(source, 'Codex returned no account quota windows', { checkedAt: now })
  }
  return buildQuota({ source, checkedAt: now, limits })
}

/** Read one OMP report's limits, ignoring account identity. */
function ompReportLimits(report, provider) {
  const limits = []
  for (const [index, limit] of (Array.isArray(report?.limits) ? report.limits : []).entries()) {
    const amount = limit?.amount ?? {}
    const usedFraction = firstFinite(amount.usedFraction)
    const remainingFraction = firstFinite(amount.remainingFraction)
    const used = firstFinite(amount.used)
    const total = firstFinite(amount.limit)
    const usedPercent = usedFraction !== undefined
      ? Math.round(clampPercent(usedFraction * 100) ?? 0)
      : remainingFraction !== undefined
        ? Math.round(clampPercent(100 - remainingFraction * 100) ?? 0)
        : amount.unit === 'percent' && used !== undefined
          ? Math.round(clampPercent(used) ?? 0)
          : used !== undefined && total > 0
            ? Math.round(clampPercent((used / total) * 100) ?? 0)
            : undefined
    const notes = Array.isArray(limit?.notes)
      ? limit.notes.filter((item) => typeof item === 'string').join(' ')
      : typeof limit?.notes === 'string' ? limit.notes : undefined
    limits.push({
      id: typeof limit?.id === 'string' && limit.id.length > 0 ? limit.id : `${provider}:${index + 1}`,
      label: typeof limit?.label === 'string' && limit.label.length > 0 ? limit.label : 'usage limit',
      usedPercent,
      resetsAt: normalizeResetsAt(limit?.window?.resetsAt),
      windowMinutes: windowMinutesFrom(firstFinite(limit?.window?.durationMs)),
      status: quotaStatus(usedPercent, {
        exhausted: /exhaust|rate.?limit|blocked|denied/i.test(String(limit?.status ?? '')),
      }),
      ...(notes ? { note: notes } : {}),
    })
  }
  return limits
}

function firstFinite(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

function sameProvider(value, provider) {
  return typeof value === 'string' && typeof provider === 'string'
    && value.trim().toLowerCase() === provider.trim().toLowerCase()
}

function mentionsProvider(entry, provider) {
  if (typeof entry === 'string') return sameProvider(entry, provider)
  if (!entry || typeof entry !== 'object') return false
  return sameProvider(entry.provider, provider)
    || sameProvider(entry.providerId, provider)
    || sameProvider(entry.id, provider)
    || sameProvider(entry.name, provider)
}

function maxUsedPercent(limits) {
  let max = -1
  for (const limit of limits) {
    if (typeof limit.usedPercent === 'number' && limit.usedPercent > max) max = limit.usedPercent
  }
  return max
}

/**
 * OMP `usage --json`: `reports[]` carries one report per authenticated account.
 * Filter to the link's provider; with several accounts pick the most consumed
 * and say how many there are. `accountsWithoutUsage` / `disabledCredentials`
 * are absence reasons, not a reason to print zero.
 */
export function normalizeOmpUsage(payload, provider, { now = Date.now(), source = 'omp' } = {}) {
  const reports = (Array.isArray(payload?.reports) ? payload.reports : [])
    .filter((report) => sameProvider(report?.provider, provider))
  if (reports.length === 0) {
    const missing = [
      ...(Array.isArray(payload?.accountsWithoutUsage) ? payload.accountsWithoutUsage : []),
      ...(Array.isArray(payload?.disabledCredentials) ? payload.disabledCredentials : []),
    ].filter((entry) => mentionsProvider(entry, provider))
    if (missing.length > 0) {
      return unavailableQuota(source, `omp has ${missing.length} ${provider} account${missing.length === 1 ? '' : 's'} with no usage report`, { checkedAt: now })
    }
    return unavailableQuota(source, `omp reported no ${provider} usage`, { checkedAt: now })
  }

  let best = null
  let bestScore = -1
  for (const report of reports) {
    const limits = ompReportLimits(report, provider)
    const score = maxUsedPercent(limits)
    if (score > bestScore) {
      bestScore = score
      best = { report, limits }
    }
  }
  if (!best) return unavailableQuota(source, `omp reported no ${provider} usage`, { checkedAt: now })

  const plan = typeof best.report?.metadata?.planType === 'string' && best.report.metadata.planType.length > 0
    ? best.report.metadata.planType
    : typeof best.report?.metadata?.subscriptionPlan === 'string' ? best.report.metadata.subscriptionPlan : undefined
  const note = reports.length > 1 ? `${reports.length} accounts` : undefined
  if (best.limits.length === 0) {
    return unavailableQuota(source, `omp reported no ${provider} quota windows`, { checkedAt: now })
  }
  return buildQuota({ source, checkedAt: now, plan, limits: best.limits, note })
}

/**
 * A `hermes usage --json` details object may carry credits instead of windows.
 * Only known numeric/string credit fields are read; the rest of the object is
 * discarded so an account email or token cannot ride along.
 */
function hermesDetailsNote(details) {
  if (details === undefined || details === null) return undefined
  if (typeof details === 'string') return sanitizeQuotaText(details)
  if (typeof details !== 'object' || Array.isArray(details)) return undefined
  const credits = details.credits
  if (typeof credits === 'number' && Number.isFinite(credits)) return `Credits remaining: ${credits}`
  if (typeof credits === 'string' && credits.trim().length > 0) return sanitizeQuotaText(`Credits remaining: ${credits}`)
  for (const key of ['remaining', 'balance', 'remainingCredits', 'remainingUsd']) {
    const value = details[key]
    if (typeof value === 'number' && Number.isFinite(value)) return sanitizeQuotaText(`Credits remaining: ${value}`)
    if (typeof value === 'string' && value.trim().length > 0) return sanitizeQuotaText(`Credits remaining: ${value}`)
  }
  if (typeof details.reason === 'string') return sanitizeQuotaText(details.reason)
  return undefined
}

/**
 * Hermes `usage --json`: one provider report with `windows[]` or an
 * `unavailable_reason`. API-key auth has no windows; the reason is the answer,
 * never a zeroed gauge.
 */
export function normalizeHermesUsage(payload, provider, { now = Date.now(), source = 'hermes' } = {}) {
  if (!payload || typeof payload !== 'object') {
    return unavailableQuota(source, `Hermes returned no ${provider} usage report`, { checkedAt: now })
  }
  // The CLI must name the provider it answered for. A provider-less payload is
  // not evidence about this link, so it is never attributed to it.
  if (typeof payload.provider !== 'string' || payload.provider.length === 0) {
    return unavailableQuota(source, `Hermes returned no provider id for the ${provider} link`, { checkedAt: now })
  }
  if (!sameProvider(payload.provider, provider)) {
    return unavailableQuota(source, `Hermes reported ${payload.provider}, not ${provider}`, { checkedAt: now })
  }
  const plan = typeof payload.plan === 'string' && payload.plan.length > 0 ? payload.plan : undefined
  const title = typeof payload.title === 'string' && payload.title.length > 0 ? payload.title : undefined
  const windows = Array.isArray(payload.windows) ? payload.windows : []
  const limits = []
  for (const [index, window] of windows.entries()) {
    if (!window || typeof window !== 'object') continue
    const usedPercent = clampPercent(firstFinite(window.used_percent, window.usedPercent, window.percent))
    const detail = sanitizeQuotaText(window.detail)
    limits.push({
      id: typeof window.id === 'string' && window.id.length > 0
        ? window.id
        : `${provider}:${typeof window.label === 'string' && window.label.length > 0 ? window.label : index + 1}`,
      label: typeof window.label === 'string' && window.label.length > 0
        ? window.label
        : title ?? 'usage window',
      usedPercent,
      resetsAt: normalizeResetsAt(window.resets_at ?? window.resetsAt),
      windowMinutes: typeof window.windowMinutes === 'number' && Number.isFinite(window.windowMinutes)
        ? Math.round(window.windowMinutes)
        : windowMinutesFrom(firstFinite(window.window?.durationMs, window.durationMs)),
      status: quotaStatus(usedPercent, {
        exhausted: /exhaust|rate.?limit|blocked|denied/i.test(String(window.detail ?? '')),
      }),
      ...(detail ? { note: detail } : {}),
    })
  }
  const reason = typeof payload.unavailable_reason === 'string' && payload.unavailable_reason.length > 0
    ? payload.unavailable_reason
    : typeof payload.unavailableReason === 'string' && payload.unavailableReason.length > 0
      ? payload.unavailableReason
      : undefined
  const detailsNote = limits.length === 0 ? hermesDetailsNote(payload.details) : undefined
  const note = reason ?? (limits.length === 0 ? detailsNote ?? `No ${provider} quota windows reported` : undefined)
  if (limits.length === 0) {
    return unavailableQuota(source, note, { checkedAt: now })
  }
  return buildQuota({ source, checkedAt: now, plan, limits })
}

/** A Go meter may carry a used fraction, a remaining fraction or a total. */
function opencodeMeterPercent(meter) {
  if (!meter || typeof meter !== 'object') return undefined
  const usedFraction = firstFinite(meter.usedFraction, meter.used_fraction)
  if (usedFraction !== undefined) return Math.round(clampPercent(usedFraction * 100) ?? 0)
  const remainingFraction = firstFinite(meter.remainingFraction, meter.remaining_fraction)
  if (remainingFraction !== undefined) return Math.round(clampPercent(100 - remainingFraction * 100) ?? 0)
  const percent = firstFinite(meter.usedPercent, meter.used_percent, meter.percent)
  if (percent !== undefined) return Math.round(clampPercent(percent) ?? 0)
  const used = firstFinite(meter.used, meter.requests)
  const total = firstFinite(meter.limit, meter.total)
  if (used !== undefined && total > 0) return Math.round(clampPercent((used / total) * 100) ?? 0)
  return undefined
}

/**
 * OpenCode Go usage: `rolling` is the 5-hour meter, `weekly` the 7-day meter
 * and `monthly` has no documented duration. There is no plan/tier field, so the
 * result never claims "Plus".
 */
export function normalizeOpencodeGoUsage(payload, { now = Date.now(), source = 'opencode-go' } = {}) {
  const usage = payload?.usage && typeof payload.usage === 'object' ? payload.usage : payload
  if (!usage || typeof usage !== 'object') {
    throw new Error('OpenCode Go returned an unreadable usage report')
  }
  const meters = [
    ['rolling', '5h', '5-hour window', 300],
    ['weekly', '7d', '7-day window', 10080],
    ['monthly', 'monthly', 'Monthly window', undefined],
  ]
  const limits = []
  for (const [key, id, label, windowMinutes] of meters) {
    const meter = usage[key]
    if (!meter || typeof meter !== 'object') continue
    const usedPercent = opencodeMeterPercent(meter)
    if (usedPercent === undefined) continue
    const meterStatus = String(meter.status ?? '')
    const rateLimited = /rate.?limit|exhaust|blocked|denied/i.test(meterStatus)
    limits.push({
      id,
      label,
      usedPercent,
      resetsAt: normalizeResetsAt(meter.resetsAt ?? meter.resets_at ?? meter.resetAt),
      windowMinutes: typeof meter.windowMinutes === 'number' && Number.isFinite(meter.windowMinutes)
        ? Math.round(meter.windowMinutes)
        : windowMinutes,
      status: quotaStatus(usedPercent, { exhausted: rateLimited }),
      ...(typeof meter.note === 'string' && meter.note.length > 0 ? { note: meter.note } : {}),
    })
  }
  if (limits.length === 0) {
    return unavailableQuota(source, 'OpenCode Go returned no usage meters', { checkedAt: now })
  }
  return buildQuota({ source, checkedAt: now, limits })
}

/**
 * The Grok CLI publishes no account quota. An operator-configured weekly
 * premium limit (or a plan already derived by `computePlans`) is the only
 * honest gauge; label it configured.
 */
export function normalizeGrokBudget(weekly, { now = Date.now(), source = 'grok-budget' } = {}) {
  if (weekly === false) {
    return unavailableQuota(source, 'Grok weekly quota is disabled in the configuration', { checkedAt: now })
  }
  if (!weekly || typeof weekly !== 'object') {
    return unavailableQuota(source, 'Grok quota is not configured — the Grok CLI publishes no account quota', { checkedAt: now })
  }
  const usedPercent = clampPercent(firstFinite(weekly.usedPercent, weekly.used_percent, weekly.percent))
  const resetsAt = normalizeResetsAt(weekly.resetsAt ?? weekly.resets_at ?? weekly.resetAt)
  if (usedPercent === undefined && resetsAt === undefined) {
    return unavailableQuota(source, 'Grok quota is not configured — the Grok CLI publishes no account quota', { checkedAt: now })
  }
  const windowMinutes = typeof weekly.windowMinutes === 'number' && Number.isFinite(weekly.windowMinutes) && weekly.windowMinutes > 0
    ? Math.round(weekly.windowMinutes)
    : 10080
  return buildQuota({
    source,
    checkedAt: now,
    note: 'configured — the Grok CLI publishes no quota',
    limits: [{
      id: 'weekly',
      label: 'Weekly premium limit',
      usedPercent,
      resetsAt,
      windowMinutes,
      // A configured reset time without a usage number is not 0% used; it is
      // an unreported gauge.
      status: quotaStatus(usedPercent, { unknown: usedPercent === undefined }),
    }],
  })
}

/**
 * `opencode auth list --format json` is secret-free. Find the Go (or Console)
 * integration's key connection. The export step is the only place a secret is
 * read, and it is done by `extractOpencodeKey`, never by this selector.
 */
export function selectOpencodeKeyConnection(payload, { source } = {}) {
  const integrations = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.integrations) ? payload.integrations : []
  // Console and Go are separate integrations with independent keys. A link may
  // only use the integration that matches its own `quota` source: OpenCode Go
  // must never borrow the Console credential (or vice versa).
  const wanted = source === 'opencode' ? ['opencode'] : ['opencode-go']
  for (const target of wanted) {
    for (const integration of integrations) {
      if (!integration || typeof integration !== 'object') continue
      const id = typeof integration.id === 'string' ? integration.id : ''
      const name = typeof integration.name === 'string' ? integration.name : ''
      if (!sameProvider(id, target) && !(target === 'opencode' && /^opencode$/i.test(name))) continue
      for (const connection of (Array.isArray(integration.connections) ? integration.connections : [])) {
        if (!connection || typeof connection !== 'object') continue
        if (connection.type === 'env') continue
        if (String(connection.method ?? '').toLowerCase() !== 'key') continue
        if (typeof connection.id !== 'string' || connection.id.length === 0) continue
        return { integrationId: id || target, connectionId: connection.id }
      }
    }
  }
  return undefined
}

function parseJsonText(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function keyFromExportRows(rows, { integrationId } = {}) {
  if (!Array.isArray(rows)) return undefined
  const candidates = rows.filter((row) => row && typeof row === 'object'
    && row.active === true && row.value && typeof row.value === 'object' && row.value.type === 'key')
  // An export target may be ignored by an older CLI. Never send another
  // integration's key to the Go endpoint: the row must name the Go/Console
  // integration when the caller knows it.
  const matching = typeof integrationId === 'string' && integrationId.length > 0
    ? candidates.filter((row) => typeof row.integrationID === 'string'
      && row.integrationID.toLowerCase() === integrationId.toLowerCase())
    : candidates
  const row = matching[0]
  const key = row?.value?.key
  return typeof key === 'string' && key.trim().length > 0 ? key.trim() : undefined
}

/**
 * Resolve an OpenCode Go key without ever returning the export row to a caller.
 * Order: `OPENCODE_API_KEY` locally, then the Go/Console integration from
 * `auth list --format json`, then `auth export <connection>` parsed in memory.
 * The returned object contains either `{ key }` or a safe reason.
 */
export async function extractOpencodeKey({ env = process.env, run, source } = {}) {
  // The ambient environment key is a Go key by convention; never spend it on
  // the Console link, where it would attribute another account's meters.
  const ambient = source !== 'opencode' && typeof env?.OPENCODE_API_KEY === 'string'
    ? env.OPENCODE_API_KEY.trim()
    : ''
  if (ambient.length > 0) return { key: ambient }
  if (typeof run !== 'function') return { note: 'Quota needs an OpenCode API key' }

  let listed
  try {
    listed = await run(['auth', 'list', '--format', 'json'])
  } catch {
    return { note: 'Quota needs an OpenCode API key' }
  }
  if (!listed || listed.code !== 0) return { note: 'Quota needs an OpenCode API key' }
  const connection = selectOpencodeKeyConnection(parseJsonText(listed.stdout), { source })
  if (!connection) return { note: 'Quota needs an OpenCode API key' }

  for (const target of [connection.connectionId, connection.integrationId]) {
    if (!target) continue
    let exported
    try {
      exported = await run(['auth', 'export', target])
    } catch {
      continue
    }
    if (!exported || exported.code !== 0) continue
    const key = keyFromExportRows(parseJsonText(exported.stdout), { integrationId: connection.integrationId })
    if (key) return { key }
  }
  return { note: 'Quota needs an OpenCode API key' }
}

function meterResponseError(status, { source }) {
  if (status === 403) return unavailableQuota(source, 'No active OpenCode Go subscription for this key')
  if (status === 401) return unavailableQuota(source, undefined, { error: 'OpenCode Go rejected the API key (401)' })
  if (status === 404) return unavailableQuota(source, undefined, { error: 'OpenCode Go usage endpoint was not found (404)' })
  throw new Error(`OpenCode Go usage request failed (HTTP ${status})`)
}

async function readUsageResponse(response) {
  const text = await response.text()
  if (typeof text !== 'string' || text.length === 0 || text.length > 1024 * 1024) {
    throw new Error('OpenCode Go returned an unreadable usage report')
  }
  const payload = parseJsonText(text)
  if (!payload) throw new Error('OpenCode Go returned an unreadable usage report')
  return payload
}

/**
 * GET the documented Go usage endpoint with a key. A 404 retries the
 * `/zen/go` spelling once; 401/403 are answers, while 429, 5xx, a timeout and
 * malformed JSON throw so the caller can keep its last good snapshot.
 */
export async function probeOpencodeGoUsage({
  key,
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  timeoutMs = 10000,
  source = 'opencode-go',
} = {}) {
  if (typeof key !== 'string' || key.trim().length === 0) {
    return unavailableQuota(source, 'Quota needs an OpenCode API key', { checkedAt: now })
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('OpenCode Go usage probe has no fetch implementation')
  }
  const request = async (url) => {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
    return fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${key.trim()}`, accept: 'application/json' },
      ...(signal ? { signal } : {}),
    })
  }
  let response
  try {
    response = await request(OPENCODE_USAGE_URL)
  } catch {
    throw new Error('OpenCode Go usage request timed out')
  }
  if (response?.status === 404) {
    try {
      response = await request(OPENCODE_ZEN_USAGE_URL)
    } catch {
      throw new Error('OpenCode Go usage request timed out')
    }
  }
  const status = Number(response?.status)
  if (status !== 200) return meterResponseError(status, { source })
  return normalizeOpencodeGoUsage(await readUsageResponse(response), { now, source })
}
