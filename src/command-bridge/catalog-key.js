/**
 * Cache keys for provider command catalogs.
 *
 * Most providers expose a single catalog, so the provider name is a complete
 * key. Some providers — Grok over ACP — build their catalog per session from
 * cwd, trust and loaded skills; those bridges declare `catalogScope: 'session'`
 * and the key gains a `:<sessionId>` suffix so two sessions never share a
 * catalog. A bridge can override either rule with `catalogKey(provider,
 * context)`.
 *
 * A key is never empty: an empty provider, a session-scoped bridge with no
 * session id, or a hook returning an empty string throws, because an empty key
 * would collide in the cache.
 *
 * `sessionId` is the DSH session id, and it is the only id this key uses. Some
 * bridges also pass `cliSessionId`, the provider/CLI's own session id (for
 * example an ACP `ses_...`), so a provider can validate a session-scoped
 * payload against the CLI session it came from. That id is for payload
 * validation only and never changes the key: two contexts that differ only in
 * `cliSessionId` map to the same DSH-session key.
 */

/**
 * @typedef {object} CatalogContext
 * @property {unknown} [agent] Opaque host agent, for hooks that need it.
 * @property {string} [sessionId] DSH session id; required when session-scoped,
 * and the id this key is built from.
 * @property {string} [cliSessionId] Provider/CLI session id (e.g. ACP `ses_...`);
 * used for payload validation only, never for the cache key.
 * @property {string} [cwd] Working directory the catalog was built for.
 */

/**
 * @typedef {object} CatalogKeyBridge
 * @property {'provider' | 'session'} [catalogScope] Default keying rule.
 * @property {(provider: string, context?: CatalogContext) => string} [catalogKey] Custom key hook.
 */

/**
 * Build the cache key for one provider's catalog in a given context.
 *
 * @param {CatalogKeyBridge} bridge Bridge whose scope/hook selects the rule.
 * @param {string} provider Selected provider name.
 * @param {CatalogContext} [context] Session context the catalog belongs to.
 * @returns {string} A non-empty cache key.
 */
export function catalogCacheKey(bridge, provider, context = {}) {
  if (bridge === null || typeof bridge !== 'object') {
    throw new TypeError('command bridge: a bridge object is required to build a catalog key')
  }
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('command bridge: provider must be a non-empty string')
  }

  const ctx = context ?? {}
  let key
  if (typeof bridge.catalogKey === 'function') {
    key = bridge.catalogKey(provider, ctx)
  } else if (bridge.catalogScope === 'session') {
    const sessionId = ctx.sessionId
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new Error(
        `command bridge: the ${provider} catalog is session-scoped but context.sessionId is missing`,
      )
    }
    key = `${provider}:${sessionId}`
  } else {
    key = provider
  }

  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error(`command bridge: catalog cache key for "${provider}" must be a non-empty string`)
  }
  return key
}
