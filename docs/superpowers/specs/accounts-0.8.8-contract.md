# Accounts 0.8.8 frozen contract (WP01)

**Status:** frozen for Wave 1 (WP01-WP14). Change control is at the end of this
document. This file is the authoritative contract for the accounts slice; the
master plan remains the source for work-package scope and sequencing.

**Pinned baseline:** `b377db4` (merge PR #70), package `0.8.7`, Node `>=20.11`.
WP01 branch `feat/accounts-wp01` is cut from that exact commit. No runtime or
feature file was changed by WP01 except `test/run.mjs` (the folded suite
watchdog required by the addendum).

**Fresh baseline result:** `node test/run.mjs` on 2026-12-07, Windows, Node
`v24.19.0`, clean tree: **85/85 suites passed**. This is a measured result, not
the supplied planning claim. After WP01 adds the runner self-test the discovered
count becomes 86; the pinned baseline count remains 85.

**Scope of this contract:** module ownership, exact public HTTP schemas,
spawn-binding and persistence semantics, mutation lifecycle, error/status
enums, privacy projections, and the test-runner watchdog. Provider command
lists are frozen only where a capability is advertised; provider research
documents remain authoritative for command syntax.

---

## 1. Decision ledger

These decisions override the two design documents and any older draft where
they conflict. They are not reopened by an implementer; a needed change is
reported to the coordinator (PROTOCOL rule 4).

| # | Decision | Consequence / supersedes |
|---|---|---|
| D1 | Keep the existing `src/accounts/*-accounts.js` layout and `create<Provider>Accounts` factory names. Do not move adapters into a second taxonomy. | Provider agents edit one adapter plus one mutation helper, never a new adapter framework. |
| D2 | The accounts endpoint is owner-only. Direct, unforwarded loopback is trusted local-host owner context; otherwise a live Harness `peer.principal.kind === 'owner'` peer is required. A dashboard token alone is refused for both list and action. | Supersedes token-enabled account reads in `glm-design.md` / `deepseek-design.md`. |
| D3 | Canonical routes are `GET/POST /llm-cli/accounts.json`; `POST /llm-cli/accounts` is a documented alias to the identical handler. No mutation via GET. | Alias parity and 405/`Allow` behavior are explicit acceptance cases. |
| D4 | The action header is a dedicated `x-llm-cli-accounts` token, cryptographically random per plugin lifetime, compared timing-safely. It never reuses the setup/update token. | The accounts token must not appear in usage HTML, boot payload, logs, ETags, or non-owner errors. |
| D5 | Existing users' implicit/default execution is **legacy passthrough**. Legacy launches never call `bindingEnv({kind:'default'})` and never strip ambient selectors or ambient API keys. Explicit managed selection uses the launch resolver. | Preserves ambient `CODEX_HOME`, `GROK_HOME`, `OMP_PROFILE`, `HERMES_HOME`, custom bins/shims/args byte-for-byte. |
| D6 | Persist non-secret binding identity on durable CLI-session refs (`CliSessionRef.accountBinding`). An in-memory-only association cannot prevent cross-account resume after restart. | Corrects the original in-memory-only design. Extension is additive to session-map schema. |
| D7 | Selection is not proof of provider credential use. OMP/Hermes bind a profile and observed pool hints; never claim an immutable credential was pinned. | OMP credential Use stays `NOT_SUPPORTED` in 0.8.8. |
| D8 | No new model-callable account mutation tool. Existing setup/link/tools participate in the same store locks when they affect managed stores. | `provider_signout` keeps owner-question approval; no silent model path. |
| D9 | Removing credentials and deleting local data are separate actions. Removal keeps a signed-out managed-home row so it can be re-authenticated or explicitly deleted later; native store rows disappear on relist. | No action may recursively delete a home as a side effect of logout. |
| D10 | `manager.js` owns reads; `manager-actions.js` owns mutation orchestration. The WP12 owner (or captain) applies the `manager-actions` import patch after WP41; WP41 does not edit `manager.js`. | Prevents two G-wave agents editing `manager.js`. |
| D11 | Runtime adapter capabilities are authoritative for readiness and for `PublicAccount.actions`. The aspirational table in `types.js` is descriptive only. | A read-only adapter must serialize `actions.* = false` even if the type table says otherwise. |
| D12 | The state enums are closed. `limited` is a first-class account status, never an error, never `signed-out`, and never auto-starts login. | UI tone is amber "Rate limited" with the reported reset only. |
| D13 | Physical-store and session-map writes use the WP04/WP14 lease and a unique per-writer temp name. A same-process promise lock is not cross-process safety. | WP10/14 must add the registry discipline to session-map commits or document a single-manager fallback. |
| D14 | Stale-lock reclamation requires process-identity proof (PID + creation time/nonce, re-verified), not bare PID liveness. | Applies to WP04 store locks; unknown/live owner is 409. |
| D15 | Local-browser Origin rule: when a request already passes `isLoopbackRequest`, accept `Origin` equal to the validated request origin or the bound server origin; for remote requests require the exact configured trusted origin with no fallback. | Resolves the local-POST vs DNS-rebinding gap; tested in WP21. |
| D16 | Every suite has a bounded watchdog and tree kill. One hang fails the run; it cannot freeze CI. | Implemented by WP01 in `test/run.mjs`, not WP64. |
| D17 | HTTP cannot introduce arbitrary scopes. Trusted host config may name profiles/roots; request bodies carry opaque server-issued ids only. | No body field for `bin`, `args`, `home`, `binding`, raw native ids, endpoint URLs or profile names. |
| D18 | Registry schema stays v1. Session refs gain only the additive `accountBinding` allowlist. No second database. | Registry remains the sole durable alias/binding/selection document; pending/identity/quota never enter it. |
| D19 | Unsupported capabilities ship as visible false capabilities with a reason or CLI guidance. "All five mutable" is not a release condition. | See §7.4. No invented CLI flag. |
| D20 | Browser code never imports Node account modules. `src/accounts-ui/*` is bundled into `client.js`/`dist/standalone.js`; only WP57 commits generated artifacts. | Build seam is WP27; host-client/dashboard/standalone source edits are serialized. |

---

## 2. Architecture and module ownership

### 2.1 Existing modules (retained)

| Module | Owner | Responsibility | Consumers |
|---|---|---|---|
| `src/accounts/types.js` | WP01/03 | Enums, provider capability table, `AccountError`, error-to-HTTP map, timeout constants, public JSDoc schemas. | every accounts module |
| `src/accounts/registry.js` | WP14 | Durable v1 registry: aliases, non-secret locators, `selection`; atomic unique-temp rename, same-process lock, reload signature, degraded write refusal, explicit reset/quarantine. No identity/quota/pending. | WP05, 08, 09, 10, 12, 14, 31, 41 |
| `src/accounts/adapter.js` | WP02 | `bindingEnv` delta helper, `redactAccountText`, `projectAccountView`, ambient-env constants. | all five adapters, public view, launch |
| `src/accounts/codex-accounts.js` | WP15/42/48 | Read and supported operations for Codex homes. | manager, mutations |
| `src/accounts/grok-accounts.js` | WP17/43/48 | Read and supported operations for Grok homes. | manager, mutations |
| `src/accounts/opencode-accounts.js` | WP16/44/49 | Read and supported operations for OpenCode credentials/profile. | manager, mutations |
| `src/accounts/omp-accounts.js` | WP18/45/49 | Read and supported operations for OMP credential rows. | manager, mutations |
| `src/accounts/hermes-accounts.js` | WP19/46/49 | Read and supported operations for Hermes pool entries. | manager, mutations |
| `src/command-bridge/session-map.js` | WP10 | Shared DSH-session -> CLI-session ref map; gains the additive `accountBinding` allowlist and cross-process-safe writes. | turn/command adapters, session bindings |
| `index.js` | WP05 -> 31 -> 51 -> 55 (serialized) | Thin composition only: config normalization, manager construction, route registration, spawn call sites, sign-in/quota/bridge integration. | host runtime |

### 2.2 New modules (frozen ownership)

| Module | Owner | Exported interface (summary) | Consumers |
|---|---|---|---|
| `src/accounts/manager.js` | WP12 | `createAccountsManager({config,registry,adapters,locks,bindings,pending,setup,onChanged,logger}) -> {list(options), status(options), resolveLaunch(input), resolveAccount(id), dispose()}`. Read orchestration; server-only scoped ID directory; no mutating GET. | WP21/23/31, UI via API |
| `src/accounts/manager-actions.js` | WP41 | `createAccountActions({manager,registry,adapters,locks,pending,cache,onChanged,logger}) -> {command(action,context) -> MutationResult|PendingAdmission}`. Sole mutation orchestrator and capability gate. WP12 owner integrates the import. | WP50/51 |
| `src/accounts/wiring.js` | WP05/31/51/55 (serialized hotspot) | `wireAccounts({normalized,setup,signIn,adapter,transport,logger,platform}) -> {manager,actions,api,dispose()}`. Lazy construction; injected transports; no top-level probe. Never imports `index.js`. | `index.js` |
| `src/accounts/normalize.js` | WP03 | `normalizeList(provider,result,context) -> ListResult`, `normalizeStatus(provider,result,context) -> StatusResult`; epoch-ms `checkedAt`; preserve typed errors; validate `limited`; never trust an adapter-supplied view/WeakMap as a mutation locator. | WP12/23/41 |
| `src/accounts/public-view.js` | WP02 | `projectAccountsPayload(snapshot,{remote,canManage,canEnterSecrets}) -> InventoryPayload`, `projectPublicAccount(row,options)`, `projectPublicOperation(op)`, `projectSafeUrl(value)`, `projectNote`, `projectError`. Final recursive allowlist. | WP21/23/24/26 |
| `src/accounts/cache.js` | WP11 | Generation-aware, bounded, single-flight TTL cache and probe admission. See §2.3. | WP12/23/33/41 |
| `src/accounts/locks.js` | WP04 | `withStoreMutation(scope,fn,{signal})`, `acquireStoreUse(scope,metadata) -> release`, `withRegistryWrite(file,fn,options)`; file-based exclusive owner token with PID+identity proof; 5s bound. | WP09/10/12/14/20/41 |
| `src/accounts/launch.js` | WP07 | Pure `resolveLaunchContext({provider,route,account,mode,baseEnv,platform}) -> LaunchContext`; `applyAccountLaunch(route,args,options,context) -> {route,args,options}`; pure key helpers `bindingKeyOf(account,options)`, `scopeKeyOf(account,options)`. | WP08/09/31-40 |
| `src/accounts/session-bindings.js` | WP09 | Sticky association vs active process leases. See §2.3. | WP10/12/31/32/34/35 |
| `src/accounts/paths.js` | WP08 | `allocateHome(provider,{registryFile,randomUUID})`, `validateManagedHome(row,{operation})`, `accountPaths(context,overrides)`, `effectiveDefaultPaths(provider,{route,env,platform})`. Random UUID directories under `<registry-parent>/llm-cli-accounts/<provider>/`; no label interpolation. | WP07/08/12/31/33/47 |
| `src/accounts/pending.js` | WP20 | Manager-owned cancellable operation state, idempotency, bounded maps, instruction lifetime. See §2.3. | WP20/23/26/41/50/54 |
| `src/accounts/api.js` | WP21 | `registerAccountsApi({webServer,manager,actions,read,action,owner,local,origin,logger}) -> dispose[]`; exact route/method/auth descriptors with injected owner/local/origin helpers; dedicated action token. | WP23/31/50 |
| `src/accounts/api-validation.js` | WP22 | `parseAccountsQuery(request,limits) -> ValidationResult`, `parseAccountsAction(request,limits) -> ValidationResult`, `normalizeActionBody(value)`, `ACTION_SCHEMAS`, `assertAllowedKeys`, `mapErrorToHttp(code,{inherited})`. Strict action union, 8192-byte streamed limit, prototype/unknown-key rejection. `api.js` delegates parsing to this module. | WP21/23/50 |
| `src/accounts/api-read.js` | WP23 | `createAccountsRead({manager,cache,pending,publicView,now}) -> {inventory(request,principal), operation(request,principal,operationId)}`. Implements GET inventory and GET operation polling, 12s soft snapshot, `no-store`/revision; never logs in. | WP21/23/26 |
| `src/accounts/api-action.js` | WP50 | `createAccountsAction({managerActions,pending,validation,publicView,auth,now}) -> {post(request,principal)}`. Schema -> manager command, confirmation/revision checks, 200/202/error mapping, idempotent replay. | WP21/50/56 |
| `src/accounts/sources.js` | WP33 | `createSourceResolver({paths,registry,config,now}) -> {resolve({provider,route,accountId,scopeKey}) -> SourceContext, cacheKey(context), invalidate(scopeKey)}`. Supplies the same effective home/profile/config+data roots to model catalogs, quota, usage and route facts; never retrospectively assigns global history to a selected account. | WP31/33/55, provider readers |
| `src/accounts/mutations/{codex,grok,opencode,omp,hermes}.js` | WP42-46 | Provider-specific mutation helpers consumed by the matching adapter. Each receives trusted resolved locators, never an HTTP binding object. | WP48/49 |
| `src/accounts/mutations/delete-data.js` | WP47 | Safe explicit local deletion of plugin-created homes only; manifest proof, typed consent, reparse/realpath revalidation. | WP41/47 |
| `src/accounts/transport.js` | WP13 | `runCapture`, `rpc`, `fetch` interfaces with finite budgets, abort body+process tree, output caps and encoded id segments. No general shell or arbitrary RPC endpoint. | WP15-19/41-46 |
| `src/accounts-ui/{types.ts,use-accounts.ts,account-list.tsx,account-row.tsx,account-actions.tsx,account-dialogs.tsx,account-pending.tsx,account-quota.tsx,index.ts}` | WP24-28/53/54/56 | Shared React account state/rendering. Must not import Node modules. | dashboard/standalone bundles |

### 2.3 Frozen foundation signatures

These three modules are consumed by five or more packages. Implementers may add
private helpers but must not change these names, input shapes or output keys
without a contract revision.

#### `src/accounts/session-bindings.js` (WP09)

```js
/**
 * @typedef {Object} ResolvedBinding
 * @property {'legacy'|'selection'|'bound'|'conflict'} kind
 * @property {'session'|'selection'|'legacy'} source
 * @property {string|null} accountId
 * @property {string} bindingKey        // opaque digest; 'default:<provider>' for host default
 * @property {string} scopeKey          // opaque digest of the physical store scope
 * @property {number} generation        // >= 0; current store generation observed at resolve
 * @property {'legacy'|'home'|'profile'|'global'|'provider-managed'} proof
 * @property {{code:string,message:string}} [warning]
 * @property {{code:string,message:string}} [error]   // present only for kind:'conflict'
 */

createSessionBindings({
  sessionMap,                 // createSessionMap-compatible {get,set,remove,removeForSession}
  registry,                   // createAccountRegistry-compatible {get,selection,degraded}
  launch,                     // resolveLaunchContext/bindingKeyOf/scopeKeyOf from launch.js
  stores,                     // createStoreLocks-compatible {acquire(scope,metadata),release(lease)}
  generationOf = () => 0,     // (scopeKey) => number
  now = Date.now,
  logger,
}) -> {
  resolve({dshSessionId, provider, route, selection}) -> ResolvedBinding,   // synchronous
  commit({dshSessionId, provider, resolved, ref?}) -> Promise<ResolvedBinding>,
  releaseSession(dshSessionId) -> Promise<{released:number}>,
  acquire({dshSessionId, provider, resolved, metadata}) -> Promise<SessionLease>,
  countActive({scopeKey?, bindingKey?}) -> number,
  listInUse({provider?}) -> Array<{provider,accountId,bindingKey,scopeKey,count}>,
  dispose() -> Promise<void>,
}

/** @typedef {Object} SessionLease
 *  @property {string|null} accountId
 *  @property {string} bindingKey
 *  @property {string} scopeKey
 *  @property {number} generation
 *  @property {'legacy'|'home'|'profile'|'global'|'provider-managed'} proof
 *  @property {AbortSignal} signal
 *  @property {() => Promise<void>} release   // idempotent; safe after dispose
 */
```

Resolution precedence (must match §3.1):

1. Persisted `sessionMap.get(dshSessionId, provider).accountBinding` -> `kind:'bound'`.
2. Registry `selection[provider]` -> `kind:'selection'` (or `kind:'legacy'` for
   the synthesized `<provider>:default`, with `source:'selection'`).
3. Otherwise -> `kind:'legacy'` with no error.

Fail-closed rules:

- A persisted binding whose account row is gone, whose recomputed
  `bindingKey` differs, or whose registry is degraded returns
  `kind:'conflict'` with `error.code` `CONFLICT` or `REGISTRY_DEGRADED`.
  Callers must refuse the launch; they must not fall back to another account.
- A dangling selection on an *unbound* session returns `kind:'legacy'` plus a
  value-free `warning` (`CONFLICT`); it must not silently select another row.
- For `PROVIDERS[provider].activeScope === 'profile-global'` (OpenCode), a
  persisted `generation` below the current generation is `kind:'conflict'`
  (`CONFLICT`, stale generation). Home/profile providers keep generation as
  diagnostic data and validate the fingerprint, not the generation.
- `commit` writes only `{accountId,bindingKey,generation,proof}` through
  `sessionMap.set`, preserving every other ref field. It never persists env,
  paths, profile names, labels, identity or secrets. It throws `CONFLICT` if a
  different valid binding already exists and `replace` was not explicitly
  authorized by the manager.
- `acquire` always takes the physical store-use lease before spawn/session
  planning, including legacy launches (`bindingKey: 'legacy:<provider>'`,
  provider-default scope). `release`/`dispose` decrement exactly once.
- `dispose` releases all leases and leaves sticky bindings intact (they are
  durable by design).

#### `src/accounts/pending.js` (WP20)

```js
/**
 * @typedef {Object} PublicOperation
 * @property {string} id
 * @property {'codex'|'grok'|'opencode'|'omp'|'hermes'} provider
 * @property {string} [accountId]
 * @property {'add'|'use'|'remove'|'reauth'|'rename'|'cancel'|'complete'|'deleteData'|'resetRegistry'} action
 * @property {'starting'|'pending'|'verifying'|'succeeded'|'failed'|'cancelled'|'expired'} state
 * @property {number} expiresAt
 * @property {{url?:string,code?:string,note?:string}} [instruction]
 * @property {{code:string,message:string}} [error]
 */

createPendingManager({
  now = Date.now,
  ttlMs = PENDING_TTL_MS,              // 600_000 from start
  completedRetentionMs = 600_000,     // sanitized terminal result reuse window
  maxPending = 5,                     // per manager instance
  maxCompleted = 32,
  idFactory = () => randomUUID(),
  sanitizeInstruction,                // from public-view; returns undefined or safe instruction
  logger,
}) -> {
  /** @returns {{status:'started',operation:PublicOperation}
   *          | {status:'replay',operation:PublicOperation,result?:MutationResult}
   *          | {status:'conflict',code:'CONFLICT',message:string}
   *          | {status:'rate_limited',code:'RATE_LIMITED',retryAfterMs:number}} */
  reserve({requestId, action, provider, accountId, subject}) -> ReserveResult,
  get(operationId) -> PublicOperation|undefined,
  list({provider?, accountId?, state?}) -> PublicOperation[],
  setInstruction(operationId, {url?,code?,note?}) -> PublicOperation|undefined,
  clearInstruction(operationId) -> PublicOperation|undefined,
  transition(operationId, 'pending'|'verifying') -> PublicOperation|undefined,
  complete(operationId, {state:'succeeded'|'failed'|'cancelled'|'expired',
                         code, accountId?, warnings?, error?, result?}) -> PublicOperation,
  cancel(operationId, {reason?}) -> PublicOperation|undefined,
  sweep(now?) -> number,
  counts({provider?, subject?}) -> {pending:number,total:number},
  dispose() -> Promise<void>,
}
```

Semantics:

- `reserve` is synchronous admission. Same `requestId` + same
  action/provider/account/subject replays the existing operation (and its
  sanitized terminal result within the retention window) without re-execution.
  A mismatched reuse is `CONFLICT`. Secret material is never stored or hashed;
  reusing a request id with a different secret returns the original result.
- State transitions are monotonic: `starting -> pending -> verifying ->
  succeeded|failed|cancelled|expired`. Terminal state is immutable; a second
  completion is ignored and the first truthful result is preserved.
- `instruction` may exist only in `starting`/`pending`, never in `verifying` or
  a terminal state. It is cleared on completion, cancellation, expiry, dispose
  and terminal retention. URLs/codes are never written to logs, the registry or
  the session map.
- `dispose` cancels (not fails) pending operations, erases instructions, and
  never restarts work. 202-accepted work is manager-owned after acceptance.
- The manager, not the API layer, owns the `pending` map. A polling GET only
  reads projected operation state; it never triggers a CLI relist or login.

#### `src/accounts/cache.js` (WP11)

```js
/**
 * @typedef {Object} CacheResult
 * @property {*} value
 * @property {boolean} hit        // fresh cache hit
 * @property {boolean} shared     // joined an in-flight loader
 * @property {boolean} stale      // last-good value served after error/generation change
 * @property {number} checkedAt   // epoch ms of the value; 0 when never checked
 * @property {number} generation
 * @property {{code:string,message:string}} [error]
 */

createAccountsCache({
  now = Date.now,
  ttlMs = 30_000,                 // list/status outer TTL
  maxEntries = 128,
  maxProbesPerProvider = 2,
  maxProbesHost = 4,
  queueTimeoutMs = 12_000,        // soft snapshot deadline for queued probes
  logger,
}) -> {
  load({key, provider, generation, loader, ttlMs?, force?, signal}) -> Promise<CacheResult>,
  peek({key, generation}) -> {value,checkedAt,stale,generation}|undefined,
  invalidate({key?, prefix?, provider?, generation?}) -> number,
  bumpGeneration(scope) -> number,
  generationOf(scope) -> number,
  stats() -> {entries,inflight,waiters,probesByProvider,probesHost},
  clear() -> void,
  dispose() -> Promise<void>,
}

/** Pure stable key: JSON-free, delimiter-safe, no secret/PII. */
accountsCacheKey({provider, op, scopeKey, accountId, linkId}) -> string
```

Semantics:

- A fresh hit requires the same key, the same generation and `force !== true`.
- Concurrent `load` calls for one key share one loader. `signal` aborts only
  that waiter; the loader is aborted only when the last waiter leaves or the
  cache is disposed. An aborted waiter rejects with
  `AccountError('CANCELLED', ...)`.
- Probe admission is at most two concurrent loaders per provider and four
  host-wide. Excess waiters queue; a queue timeout surfaces `TIMEOUT` without
  spawning more probes. Never fan out 64 homes or every OMP provider at once.
- A loader result whose generation no longer matches is discarded: it must not
  enter the cache. The waiting caller receives `stale:true` plus the current
  last-good value when one exists, otherwise no value and `CONFLICT`.
- `checkedAt` is epoch milliseconds from adapter completion. A failed refresh
  preserves the previous `checkedAt`/value and marks `stale:true`; it never
  invents a new timestamp or zeroes a quota.
- TTLs: list/status 30s per effective scope; quota 60s per actual account;
  OpenCode active-map keeps its existing 5s TTL inside the adapter. `force`
  bypasses freshness but still coalesces an in-flight request and honors the
  provider's minimum active-fetch cadence (5s).

### 2.4 Import direction

Allowed: `types -> adapter/registry/launch/paths/cache/pending/session-bindings/
normalize/public-view/manager/manager-actions/api-*/wiring`, then `index.js`.

Forbidden:

- `src/accounts/**` importing `index.js` (cycle).
- `src/accounts-ui/**` importing any `node:*` module or `src/accounts/**`.
- API read/action modules editing the registry, providers or CLI stores.
- Provider adapters importing `manager.js`, `api*.js`, `wiring.js` or
  `index.js`.
- Any module reading a credential store except the owning adapter/mutation
  helper.

### 2.5 Hotspot ownership (serialized)

| File | Order |
|---|---|
| `index.js`, `src/accounts/wiring.js` | WP05 -> WP31 -> WP51 -> WP55 |
| `src/host-client.js` | WP29 -> WP56 |
| `src/dashboard.tsx` | WP28 -> WP56 |
| `src/standalone.tsx` | WP30 -> WP56 |
| `scripts/build.mjs` | WP27 only |
| `client.js`, `dist/*` | WP57 only (WP27 seam; per-PR regeneration is an explicit coordinator exception) |
| `test/browser.mjs` | WP61 only |
| `test/_harness.mjs` | WP06 only |
| `src/command-bridge/types.ts` | WP10 first, then WP35 |

---

## 3. Spawn-binding contract

### 3.1 Selection precedence

1. A durable `(DSH session ID, CLI)` `accountBinding` from the session map,
   after fingerprint validation.
2. The explicit `selection[provider]` registry row for a fresh session/spawn.
3. Missing or dangling selection on an *unbound* session -> legacy default,
   plus a value-free warning code. Never silently pick another account.

A selected row that is now invalid/unreadable, or a bound row that was removed
or whose fingerprint changed, fails closed with an actionable `CONFLICT`. A
registry-degraded unbound legacy launch uses the unchanged legacy default and
warns; a managed-bound session refuses to launch.

The effective host-default display row is always synthesized for Codex/Grok,
even when explicit rows exist. Its status must come from the actual inherited
home/profile, not from an unrelated cleared default probe.

### 3.2 `LaunchContext`

```js
/**
 * @typedef {Object} LaunchContext
 * @property {'codex'|'grok'|'opencode'|'omp'|'hermes'} provider
 * @property {string|null} accountId
 * @property {string} bindingKey       // opaque digest, never secret-derived
 * @property {string} scopeKey         // opaque digest of canonical locator/config
 * @property {'legacy'|'managed'} mode
 * @property {{env:Record<string,string>,clear:string[]}} envDelta
 * @property {string[]} argsPrefix     // inserted after executable/shim prefix, before CLI verbs
 * @property {string|null} effectiveProfile
 * @property {{home?:string,configRoot?:string,dataRoot?:string,sessions?:string}} paths
 * @property {'legacy'|'home'|'profile'|'global'|'provider-managed'} proof
 * @property {{code:string,message:string}} [warning]
 */
```

Keys are opaque lowercase digests of canonical non-secret locators/config
(provider, binding kind, canonical home, provider id, credential id, profile).
They never include a token, key, email, label or raw CLI body. `paths`, `env`
and `args` are internal and never cross the public projection.

### 3.3 Apply-once rules

- Legacy context returns the original `route`, `args` and `options`
  byte-for-byte. Do not call `bindingEnv({kind:'default'})`; do not strip
  ambient selectors/API keys; do not create registry/session records merely to
  mount.
- Managed context copies the base environment, removes every `clear` name
  case-insensitively on Windows, sets the canonical variable once, and
  prepends profile args after the executable/shim prefix and before CLI verbs.
- Never mutate `process.env`, global `route.profile`, or factory-captured shared
  env between requests.
- `spawnCommand` currently prepends `-p` for any route with `profile`
  (`index.js:3281-3285`). The resolver owns provider-specific prefixing and
  strips the route's copied profile only in managed mode. The existing Hermes
  bridge duplicate-shim removal is preserved exactly.

| Context | Env / args |
|---|---|
| Managed Grok home | set `GROK_HOME`; clear `XAI_API_KEY`, `GROK_CODE_XAI_API_KEY`, `GROK_AUTH`, `GROK_DEPLOYMENT_KEY` unless a trusted explicit API-key source. Managed ACP uses `grok agent --no-leader stdio`; legacy path unchanged. |
| Managed Codex home | set `CODEX_HOME`; preserve the documented delta (no invented `--account`/credential `--profile`). Ambient key precedence must be verified before advertising OAuth isolation; otherwise expose "isolation unverified" or block managed launch. |
| OMP credential/profile | `--profile <name>`; clear `OMP_PROFILE` case-insensitively for an explicit managed profile/root. No credential-id flag. `proof:'provider-managed'`; only profile can be bound. |
| Hermes credential/profile | exactly one `-p <name>`; explicit managed profile/root clears the helper's Hermes selector list (`HERMES_HOME`, `HERMES_PROFILE`, `HERMES_CONFIG`, `HERMES_CONFIG_DIR`). Do not apply that clearing to a legacy custom `HERMES_HOME`. |
| OpenCode native credential | no new env selector; activation via the supported API. Physical profile identity includes the actual config **and** data roots. Selection is a global generation check, not a per-process pin. |
| Read-only probes | existing filtered probe base plus a trusted account delta; no ambient API keys beyond documented provider-required ones. Effective legacy default keeps required home/profile roots without inheriting secrets. |

### 3.4 Persistence and lifecycle

- Persist `accountBinding` at the same commit point as the session id and
  watermark. Do not advance the binding on a failed spawn.
- A new managed session commits the binding before exposing a resumable ref; a
  failure taints/removes that new ref, never another provider's ref.
- Old refs without `accountBinding` are legacy. If the user has not opted into
  managed selection, resume unchanged. If a new managed selection would consume
  an old ref, refuse with "Start a new conversation" instead of attaching it to
  another store.
- An existing logical CLI session is not a new spawn just because its transport
  restarted. Selecting another row affects only fresh sessions; conversation A
  keeps its binding on resume.
- OpenCode cannot keep an old session's credential across a profile-global
  switch. Block activation/add-autoactivation while active uses exist. Idle old
  sessions carry their prior generation; a later request gets a user-facing
  `CONFLICT` requiring a new session. Never claim per-session OpenCode
  isolation.
- OMP/Hermes persist a profile binding, not a claim about the exact credential
  serving every turn. A conservative whole-pool lease covers removal, priority
  and re-authentication. OMP "active in session" requires a real mapped
  `--resume <id>` and session directory; an arbitrary DSH id is not proof.
- Managed PTY is `NOT_SUPPORTED` unless the host provides a verified
  env/argv-capable masked-input transport. Preserve legacy PTY unchanged; never
  set env by typing shell exports.

### 3.5 Required call-site audit (baseline anchors)

Binding only `spawnCommand` is insufficient: bridge spawns and the terminal
facade bypass it, and it lacks session identity.

| Site (baseline `b377db4`) | Required context |
|---|---|
| `index.js:3097` Codex quota app-server | account-scoped read context; same home |
| `index.js:3703` Codex durable thread creator | bound home before thread resume |
| `index.js:5082` turn spawn | bound home/profile supplied before CLI-session plan/resume |
| `index.js:5964` OMP RPC | optional trusted profile context; default legacy unchanged |
| `index.js:7039` SignInManager login start | optional trusted context; old overloads unchanged |
| `index.js:7547` install | host-only; never remote implicit install |
| `index.js:9326/9361/9439/9460` bridge factories | per-operation resolver, not a mount-time env snapshot |
| `runCapture` ~20 probe/quota/model/sign-out sites + `providers/*` | same effective home/profile; cache key includes scope/fingerprint |
| `opencode-{host,server}.js` provider | authenticated same-store lease; data-root scope proof |
| `bridge.js` facades, `pty-runner.js`, custom terminals | propagate binding only with a verified env/args host contract; else fail closed |
| plugin subagents | snapshot applicable parent binding; fresh CLI session; host-owned Codex subagent outside capability |

Also covered: model catalogs/default-model/config readers, usage/quota/route
facts, and `apply` bridge factories (`index.js:9320-9482`). Historical global
totals keep their source scope; they are never retrospectively assigned to a
selected account.

### 3.6 Equality proof

WP59 captures baseline and candidate launches with deterministic spawn
intercepts and a portable env/argv stub for all five turn routes, Codex
thread/quota, status/login/logout legacy overloads, model readers, bridge
commands, PTY unsupported/degraded paths and plugin subagents. Compare canonical
serialized `{bin,args,cwd,env,stdio,windowsHide,windowsVerbatimArguments}`
exactly. On Windows, normalize only the paired shim UUID percent placeholder
bijection; all real bytes stay equal. The test must fail against a deliberately
mutated default-env implementation.

---

## 4. Exact HTTP API

### 4.1 Routes and methods

| Method / route | Behavior |
|---|---|
| `GET /llm-cli/accounts.json` | Owner inventory. Optional allowlisted `provider`, `force=1`, `operationId`. Never mutates or starts sign-in. |
| `POST /llm-cli/accounts.json` | Canonical action endpoint. |
| `POST /llm-cli/accounts` | Alias: identical handler, schema and security. UI uses the canonical route. |
| Any other method on these routes | 405 JSON. `Allow: GET, POST` on `.json`; `Allow: POST` on the alias. No work started. HEAD is intentionally not implemented. |
| Any GET on the alias | 405; no mutation via GET. |

Authorization happens before body parsing or probing.

- Local = existing `isLoopbackRequest` semantics: forwarded headers make the
  request remote; loopback `Host` is validated.
- Remote = `peer.principal.kind === 'owner'` **and**
  `peer.signal.aborted === false`. An absent/aborted peer or a
  dashboard-token-only reader gets 403 with no inventory, token or pending code.
- The handler enforces auth independently of the host `auth:'required'`
  registration flag, so a fake host cannot bypass it.
- A successful owner GET returns a per-plugin-lifetime crypto-random action
  token. POST requires a timing-safe comparison of `x-llm-cli-accounts`.
  The token is never accepted from URL/body/cookie and never embedded in usage
  payload, boot HTML, ETag, logs or a non-owner error.
- A live owner peer is required remotely even when the action token is valid.

Common headers on all reads/actions: `Cache-Control: no-store, private`,
`Content-Type: application/json; charset=utf-8` (errors may be JSON),
`X-Content-Type-Options: nosniff`, `Vary: Cookie, Origin` (set directly by the
accounts handler). No CORS opt-in. No conditional HTTP caching or 304 in 0.8.8;
the internal snapshot `revision` handles UI freshness.

CSRF:

- Reject `Sec-Fetch-Site: cross-site` for POST and forced GET.
- POST requires `Content-Type: application/json` (UTF-8 parameter accepted), the
  custom action header, and an exact same-origin `Origin` when present.
- Compare against the trusted host-configured public origin (remote) or, for a
  request that already passed `isLoopbackRequest`, the validated request/bound
  server origin (local). `Origin: null`, contradictory `Host`, invalid origin,
  and cross-origin are refused. Missing Origin is allowed only for
  non-browser/loopback calls with valid owner+action token.
- No preflight permission is granted.

### 4.2 GET query schema

| Parameter | Rule |
|---|---|
| `provider` | One enabled CLI id from `PROVIDERS`. |
| `force` | Absent or exactly `"1"`. Bypasses outer freshness, still coalesces and honors the 5s active cadence. |
| `operationId` | UUID issued by this manager. Returns only operation state; no CLI relist. Unauthorized callers cannot test existence. |

Unknown query parameters are 400 (`INVALID_INPUT`), including `token`, `home`,
`sessionId`, `env`. Scope comes from server config/registry, never a query
profile.

### 4.3 POST request envelope

Unknown object keys are rejected at every level. Arrays/null/prototype keys are
rejected. Body limit is 8192 bytes counted from the stream (not trusted
`Content-Length`).

```json
{
  "action": "add|use|remove|reauth|rename|cancel|complete|deleteData|resetRegistry",
  "provider": "codex|grok|opencode|omp|hermes",
  "accountId": "server-issued, <=200, provider-scoped",
  "link": "known curated link id; required for add except a singleton native link",
  "requestId": "UUID idempotency key, required for every action",
  "input": {
    "label": "1..200, no control chars; required for managed-home add",
    "method": "offered capability/method id; never an arbitrary CLI verb",
    "apiKey": "local only, supported provider/method; 1..4096 bytes",
    "code": "complete action only; 1..4096 bytes; never persisted"
  },
  "operationId": "cancel/complete only",
  "confirmation": {
    "accountId": "must match the target",
    "label": "must match the current label",
    "acknowledgeEffects": true,
    "typed": "exact typed phrase"
  }
}
```

Action-dependent allowlist:

- `add`: `provider`, optional/default-resolved `link`, `input.label`,
  `input.method`, optional local supported `input.apiKey`. No `accountId` or
  confirmation unless replacing the singleton Nous row, which requires explicit
  effects acknowledgment.
- `use`: `provider` + `accountId`; no `input`. OMP credential Use returns
  `NOT_SUPPORTED`; profile selection stays configuration-scoped.
- `remove`: `provider` + `accountId` + matching
  `{accountId,label,acknowledgeEffects:true}`. A signed-out managed home removes
  credentials idempotently and keeps the locator.
- `reauth`: `provider`/`accountId`/`method`, optional local Codex key, explicit
  effects confirmation (login may replace credentials/revoke sibling grants).
- `rename`: `provider`/`accountId`/`input.label`; registry alias only, never
  arbitrary native remote metadata mutation.
- `cancel`: `operationId`; `provider` optional but if present must match.
- `complete`: `operationId`/`input.code` only; only an OpenCode advertised
  paste-code attempt accepts it.
- `deleteData`: local only, `provider`/`accountId`, typed exact
  `DELETE <current label>` plus effects acknowledgment; plugin-created
  Codex/Grok home only.
- `resetRegistry`: local only, no provider, typed exact `RESET ACCOUNTS`;
  quarantine, never delete CLI stores. No automatic repair on a failed read.

Body fields `bin`, `args`, `home`, `binding`, raw native ids, endpoint URLs and
profile names are never writable. Trusted host config may name profiles; HTTP
cannot introduce scopes.

### 4.4 GET inventory response

```json
{
  "version": 1,
  "revision": "opaque string",
  "generatedAt": 0,
  "remote": false,
  "canManage": true,
  "canEnterSecrets": true,
  "actionToken": "per-plugin-lifetime token",
  "registry": { "degraded": false },
  "providers": [
    {
      "id": "codex",
      "installed": true,
      "status": "ok|empty|error",
      "checkedAt": 0,
      "stale": false,
      "capabilities": {
        "list": true,
        "add": false,
        "use": false,
        "remove": false,
        "reAuth": false,
        "deleteData": false
      },
      "accounts": [],
      "notes": [{ "code": "STRING", "message": "safe text" }],
      "errors": [{ "code": "STRING", "message": "safe text" }],
      "pending": []
    }
  ]
}
```

`registry` may be `{degraded:true, code:'REGISTRY_DEGRADED'}`; no other registry
fields are exposed. `capabilities.add` is `false` or an array of supported
method ids/strings. `capabilities.use` is `false`, `"home"`, `"activate"`, or
`"priority"`. `checkedAt` is `null` when never probed.

GET with `?operationId=` returns:

```json
{ "version": 1, "operation": { /* PublicOperation */ } }
```

No action token is required to read the polled operation; the normal owner GET
authorization still applies.

### 4.5 `PublicAccount`

Exact keys (additional keys are a bug):

```json
{
  "id": "provider:opaque",
  "provider": "codex|grok|opencode|omp|hermes",
  "label": "scrubbed display alias",
  "linkIds": ["known curated link id"],
  "authType": "oauth|api_key|env|unknown",
  "status": "signed-in|limited|signed-out|expired|api-key|unreadable|policy-blocked|unknown",
  "statusDetail": "safe detail, optional",
  "bindingKind": "default|grokHome|codexHome|ompCredential|opencodeCredential|hermesCredential|unknown",
  "activeScope": "spawn|profile-global|session-sticky|pool-next-up|none",
  "selected": false,
  "activeKnown": false,
  "active": false,
  "nextUp": false,
  "inUseBySessions": 0,
  "checkedAt": 0,
  "stale": false,
  "readOnlyReason": "safe reason, optional",
  "actions": {
    "add": false,
    "use": false,
    "remove": false,
    "reAuth": false,
    "deleteData": false,
    "rename": false
  },
  "identity": {
    "email": "local-only",
    "planType": "local-only",
    "workspaceName": "local-only",
    "principalType": "local-only"
  },
  "quota": {
    "checkedAt": 0,
    "stale": false,
    "limits": [
      { "id": "string", "label": "string", "usedPercent": 0, "resetsAt": 0, "windowMinutes": 0 }
    ],
    "note": "safe text",
    "error": { "code": "STRING", "message": "safe text" }
  }
}
```

`active`, `identity` and `quota` are optional; when absent the keys are absent,
not `null`. `identity` is present only for a direct local (non-remote)
projection. `nextUp` is Hermes-only in 0.8.8. `actions` is derived from runtime
adapter capability ∩ row state ∩ requester privilege; a read-only adapter
serializes every value false.

### 4.6 `PublicOperation`

Exact keys:

```json
{
  "id": "opaque",
  "provider": "codex|grok|opencode|omp|hermes",
  "accountId": "optional",
  "action": "add|use|remove|reauth|rename|cancel|complete|deleteData|resetRegistry",
  "state": "starting|pending|verifying|succeeded|failed|cancelled|expired",
  "expiresAt": 0,
  "instruction": { "url": "verified https URL", "code": "transient code", "note": "safe text" },
  "error": { "code": "STRING", "message": "safe text" }
}
```

`instruction` exists only while `starting`/`pending`; it is absent in
`verifying` and every terminal state. A terminal operation retains no code,
URL or secret. `error` is absent unless failed/expired with a safe code.

### 4.7 POST responses

Completed action (HTTP 200):

```json
{
  "ok": true,
  "status": "ok|partial",
  "code": "OK|PARTIAL",
  "accountId": "optional",
  "warnings": [{ "code": "STRING", "message": "safe text" }],
  "revision": "opaque"
}
```

Pending action (HTTP 202):

```json
{
  "ok": true,
  "status": "pending",
  "code": "OK",
  "operation": { /* PublicOperation */ },
  "revision": "opaque"
}
```

Failure:

```json
{
  "ok": false,
  "status": "error",
  "code": "STRING",
  "error": { "code": "STRING", "message": "safe text" },
  "retryAfterMs": 0
}
```

`ok:false` must be honored even if an inherited taxonomy maps the code to HTTP
200.

### 4.8 Error/status mapping

`ERROR_HTTP_STATUS` (existing) is preserved:

| Code | HTTP |
|---|---|
| `INVALID_INPUT`, `CANCELLED` | 400 |
| `CLI_MISSING`, `CONFLICT`, `REGISTRY_DEGRADED` | 409 |
| `SPAWN_FAILED` | 502 |
| `TIMEOUT` | 504 |
| `NOT_SUPPORTED`, `AUTH_FAILED`, `POLICY_BLOCKED`, `PARSE_CHANGED` | 200 with `ok:false` |
| `PARTIAL` | 200 with warning |
| `OK`, `EMPTY` | 200 |

Transport-only additions (not rewrites of the inherited table):

| Code | HTTP |
|---|---|
| `FORBIDDEN` | 403 |
| `NOT_FOUND` | 404 (authorized unknown operation/account) |
| `METHOD_NOT_ALLOWED` | 405 |
| `PAYLOAD_TOO_LARGE` | 413 |
| `UNSUPPORTED_MEDIA_TYPE` | 415 |
| `RATE_LIMITED` | 429 (`Retry-After`) |
| `INTERNAL` | 500 |
| `UNAVAILABLE` | 503 (sanitized fatal manager initialization) |

A GET with partial provider failures remains 200 with per-provider errors and
honest stale markers. Never return 424/499 for these cases.

### 4.9 Budgets, rate limits, caching, cancellation

- List/status TTL 30s per effective scope; quota 60s per actual
  account/profile; OpenCode active map 5s. `force` bypasses outer caches but
  coalesces in-flight work and honors the 5s active cadence.
- At most two simultaneous read probes per CLI, four host-wide. GET has a 12s
  soft snapshot deadline: return completed/last-good rows; shared work remains
  bounded by adapter deadlines. First-load unresolved scopes have
  `checkedAt:null`, `stale:true`, status `unknown`, not empty.
- Read/force limits per authenticated principal + plugin instance (local shares
  one bucket): 60 reads/min burst 10; 6 forced refreshes/min burst 2. Mutation:
  10 starts/min burst 3; at most one credential-changing operation/store and 5
  pending operations/instance. Poll 30/min/operation. Cancel bypasses the start
  budget but is capped at 60/min. Excess is 429 + `Retry-After`.
- Idempotency `requestId` retains a sanitized terminal result for 10 minutes.
  Same id/same action replays without re-execution; mismatched reuse is 409.
  Never hash/store API-key content.
- A reader cancellation detaches that waiter; the shared probe stops only when
  the last waiter leaves or the manager disposes. Before mutation acceptance a
  disconnect cancels; after 202 the operation is manager-owned until explicit
  cancel, 600s TTL, observable peer revocation, or disposal. All spawns kill
  the process tree; HTTP aborts include body reads; settle once; clean
  listeners/timers.
- Default list/status 30s; Codex quota 8s; simple mutation 30s; OMP transport
  60s; targeted OMP removal <=90s; instructions <=15s; device/OAuth TTL 600s
  (stricter than Codex upstream 15min). OpenCode individual HTTP <=10s; internal
  OAuth poll 2s; UI poll 5s. A conflicting store mutation fails 409 rather than
  queueing indefinitely behind a human login.

---

## 5. Mutation contract

### 5.1 Shared lifecycle

1. Resolve enabled CLI/link/method from server registry; assert installed
   (the accounts endpoint never installs).
2. Require the strict schema, confirmation and idempotency `requestId`.
3. Acquire the physical-store write lease before destructive effects.
4. Fresh relist to resolve the opaque id to a current locator.
5. Verify no active use for the target scope.
6. Execute the provider-native operation.
7. Verify/relist the outcome.
8. Commit registry/selection in a short transaction, then invalidate
   generations and publish.
9. Return exactly one truthful admit/complete result, including
   `partial`/`error` when verification is uncertain.

The registry lock is never held during a human login. A store-mutation
reservation is held logically for the login so same-store reauth/remove cannot
race. Unrelated homes may continue.

New-home add: allocate a private random directory, reserve provisional
non-secret operation state, log in, verify status, then upsert. Success does not
automatically select the home. Failure/cancel removes only a truly empty
plugin-created directory; if the CLI created credentials/config, retain the
private orphan with a sanitized local recovery instruction. Never recursive
delete under cancellation. A registry commit failure after a successful login
reports `PARTIAL` with a recoverable operation id and does not repeat login or
pretend rollback.

Remove credential is confirmed, idempotent for an already signed-out managed
home, and keeps data. A native stale row is relisted before clearing only the
matching registry alias/selection; never target another row after an index
shift. A timeout/cancel after a side effect is uncertain until verified: report
partial/unknown and re-probe.

### 5.2 `MutationResult`

```js
/**
 * @typedef {Object} MutationResult
 * @property {'ok'|'pending'|'partial'|'error'} status
 * @property {string} code
 * @property {string} [accountId]
 * @property {string} [operationId]
 * @property {Array<{code:string,message:string}>} warnings
 * @property {{code:string,message:string}} [error]
 */
```

`pending` is returned only through the manager's 202 admission, never as a
fake synchronous success. `partial` is HTTP 200 with a warning and a truthful
`ok:false`/`ok:true` interpretation (`status:'partial'`). Exactly one result per
operation.

### 5.3 Confirmation matrix

| Action | Required confirmation |
|---|---|
| `add` | `input.label`; `link` except singleton native; explicit effects ack only when replacing Nous. |
| `use` | none beyond `provider`/`accountId`. |
| `remove` | `{accountId, label, acknowledgeEffects:true}` matching the current row. |
| `reauth` | `{accountId,label,acknowledgeEffects:true}`; warn replacement/revocation. |
| `rename` | `input.label` only; alias change. |
| `cancel` | `operationId`; provider, if supplied, must match. |
| `complete` | `operationId` + `input.code`; OpenCode paste-code attempts only. |
| `deleteData` | local only; `{accountId,label,acknowledgeEffects:true,typed:"DELETE <label>"}`. |
| `resetRegistry` | local only; `{typed:"RESET ACCOUNTS"}`; quarantines, never deletes CLI stores. |

### 5.4 Capability matrix (runtime authoritative)

| Provider | Add | Use | Remove | Re-auth | Delete data | Proof / notes |
|---|---|---|---|---|---|---|
| Codex | device; local key (stdin) | home selection | targeted `logout` | same-home device/key | plugin-created home | keyring isolation unproven -> disable that capability honestly |
| Grok | device; OAuth only with verified interactive transport | home selection | targeted `logout` | same-home device | plugin-created home | API-key profiles read-only in 0.8.8 |
| OpenCode | OAuth/paste-code; local key (autoactivates) | `activate` (global) | native credential id | OAuth reconnect (may create new id) | false | block activation while active uses exist; generation conflict on resume |
| OMP | login provider mapping | **false** (profile config only) | exact RPC `{providerId,credentialId}` | login provider mapping | false | profile binding, not credential pin; `signOutError` -> partial |
| Hermes | OAuth device-ish add; key input only with safe masked PTY | `auth priority ... 0` ("Move to front") | `auth remove <provider> <sixHexId>` | `auth refresh` | false | source-aware removal; inherited/unproven rows read-only; no argv key fallback |

Adapters may ship a subset while a transport/proof is unmerged: they must
serialize exact `false` capabilities and a `readOnlyReason`, never import a
missing module or silently return `NOT_SUPPORTED` behind an enabled control.

### 5.5 Explicitly unsupported in 0.8.8

OMP credential Use; per-session Hermes/OpenCode pin; Grok API-key creation/
persistence; unverified Codex keyring isolation; Hermes API-key entry without a
safe masked PTY; external/broker credential writes; interactive OAuth methods
without an account-aware transport; any undocumented CLI flag. These are
deliverable capability gaps with a reason/CLI guidance, not TODOs and not a
release blocker by themselves.

---

## 6. Error, status and enum freeze

### 6.1 Account status (closed, includes `limited`)

`signed-in` | `limited` | `signed-out` | `expired` | `api-key` | `unreadable` |
`policy-blocked` | `unknown`

- `limited` means the provider reported a rate/quota limit with a usable
  credential. It is not `signed-out`; it never auto-starts a login.
- `api-key` means a key is configured, not "validated".
- `expired` means re-authentication is needed.
- `unreadable`/`unknown` preserve the last-good `checkedAt` when available and
  show a repair hint.
- `policy-blocked` is a provider policy decision; the implementation must not
  bypass it.

### 6.2 Account auth type / binding / scope

- `authType`: `oauth`, `api_key`, `env`, `unknown`.
- `bindingKind`: `default`, `grokHome`, `codexHome`, `ompCredential`,
  `opencodeCredential`, `hermesCredential`; projection falls back to `unknown`.
- `activeScope`: `spawn`, `profile-global`, `session-sticky`, `pool-next-up`,
  `none`.
- `proof`: `legacy`, `home`, `profile`, `global`, `provider-managed`.
- `source`: `manual`, `discovered`, `imported`.

### 6.3 Operation state (closed)

`starting` -> `pending` -> `verifying` -> `succeeded` | `failed` | `cancelled`
| `expired`.

### 6.4 Error codes (closed)

Internal/registry: `OK`, `EMPTY`, `NOT_SUPPORTED`, `CLI_MISSING`,
`SPAWN_FAILED`, `TIMEOUT`, `CANCELLED`, `PARSE_CHANGED`, `AUTH_FAILED`,
`PARTIAL`, `CONFLICT`, `POLICY_BLOCKED`, `INVALID_INPUT`, `REGISTRY_DEGRADED`.

Transport/HTTP additions: `FORBIDDEN`, `NOT_FOUND`, `METHOD_NOT_ALLOWED`,
`PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `RATE_LIMITED`, `INTERNAL`,
`UNAVAILABLE`.

`AccountError.code` remains the only value safe to log/return; messages are
pre-redacted and value-free.

---

## 7. Privacy projections

### 7.1 `projectAccountsPayload` allowlist

`projectAccountsPayload(snapshot,{remote,canManage,canEnterSecrets})` is the
final recursive allowlist. No caller may stringify a manager snapshot directly.
It emits exactly the §4.4 keys and the §4.5/4.6 row/operation keys. Groups and
notes may not smuggle raw row copies: every nested account goes through the
same projection.

### 7.2 Never public (local or remote)

- A `binding` object, home path, managed-home directory, sessions directory,
  config root, data root or profile name.
- Native credential ids (OpenCode `cred_*`, OMP integer ids, Hermes six-hex
  entry ids), RPC/CLI frames, raw stdout/stderr/cause/stack, argv/env.
- API keys, bearer/basic values, JWTs, `sk-` tokens, device/token codes,
  OAuth URLs after terminal state, or any secret-derived preview.
- `actionToken` outside the authorized owner GET response (and its in-memory UI
  state), including error paths, ETags, logs, boot HTML and usage payload.
- `accountBinding` internals (only the four allowlisted fields may be
  persisted; they are never public).

### 7.3 Remote-specific projection

Remote owner may list, add via an installed CLI, use, remove credential,
re-auth, cancel, complete an OAuth code, and rename registry aliases.

Remote owner never: enters API keys, supplies paths/env/argv, installs
binaries, deletes directories, resets the registry, or edits profiles.

Remote projection omits `identity` entirely. The alias remains after
secret-pattern scrubbing (an operator-entered email alias is the explicit
residual PII choice). Pending instructions (URL/code) are shown only to a live
owner peer while pending, never after terminal state.

### 7.4 Safe text

- `redactAccountText` applies ANSI, JSON/dict secret fields (including
  OpenCode `value`), authorization/bearer/basic, `sk-`/JWT, `KEY=value`,
  space-form device codes and hyphenated device codes, then drops email
  addresses unless an OMP label explicitly opts in.
- Labels are control-char-stripped, whitespace-collapsed and capped at 200
  characters. Identity text is capped at 200. Quota values are bounded to depth
  4, 50 array entries and 200-character strings; secret-named quota keys are
  dropped recursively.
- Errors/warnings carry a closed `code` and a safe message. Raw causes never
  cross the projection.
- Logs record provider/action/classified code and opaque operation id only:
  never an alias, native id, path, email, argv, env, URL, code or credential.

---

## 8. Test-runner watchdog (WP01, folded from WP64)

`test/run.mjs` now runs suites sequentially with a per-suite wall-clock
watchdog.

- Default budget: **300000 ms** per suite. Override with
  `DSH_TEST_SUITE_TIMEOUT_MS`; `0` disables the watchdog for debugging. The
  larger default accommodates installed-CLI smoke/signin suites under heavy
  parallel CI load; the self-test pins a short override.
- `node test/run.mjs --dir <dir>` (or `DSH_TEST_SUITE_DIR`) runs suites from
  another directory. A relative path resolves against the caller's cwd. The
  default remains `test/`.
- On timeout the runner prints a clear line:
  `!!! <file> did not finish within <N>ms; killed its process tree`, records
  the suite as failed, and exits non-zero. The summary repeats
  `timed out after <N>ms: <files>`.
- Tree kill: Windows uses `taskkill /pid <pid> /T /F`; POSIX starts the suite in
  its own process group (`detached`) and sends `SIGKILL` to the negative pid,
  with a direct-child fallback. The runner waits for `close`, with a 5s
  force-settle guard if the handle is wedged.
- Normal suites and sequential behavior are unchanged; output remains
  inherited so existing expectations hold.
- Self-test: `test/accounts-runner-watchdog.test.mjs` runs a fixture
  (`test/fixtures/runner/hanging-suite/hang.test.mjs`) with a 1s inner budget.
  It asserts non-zero exit, the clear timeout message, a bounded elapsed time,
  and that the fixture's grandchild process is dead. The outer test has its own
  20s guard, so a watchdog regression fails rather than hangs.
- The fixture lives under `test/fixtures/`, so normal discovery never runs it.

---

## 9. Source and import inventory (baseline)

### 9.1 `src/accounts` (existing at `b377db4`)

| Module | Imports | Public exports / entry points |
|---|---|---|
| `types.js` | none | `REGISTRY_VERSION`, `MAX_ACCOUNTS_PER_PROVIDER`, `MAX_LABEL_LENGTH`, `MAX_ID_LENGTH`, `BINDING_KINDS`, `AUTH_TYPES`, `SOURCES`, `ACTIVE_SCOPES`, `BINDING_SCOPES`, `ACCOUNT_STATUS` (incl. `limited`), `ADD_KINDS`, `USE_KINDS`, `ERROR_CODES`, `ERROR_HTTP_STATUS`, `TIMEOUT_MS` and per-timeout constants, `PROVIDERS`, `PROVIDER_IDS`, `isProviderId`, `AccountError`, `isAccountError`, typedefs (`AccountRow`, `RegistryDocument`, `AccountView`, `BindingEnv`, etc.). |
| `adapter.js` | `node:path`; `types.js` | `GROK_API_KEY_ENV`, `OMP_PROFILE_ENV`, `HERMES_PROFILE_ENV`, `AMBIENT_PROFILE_ENV`, `bindingEnv`, `redactAccountText`, `projectAccountView`. |
| `registry.js` | `node:crypto`, `node:fs`, `node:os`, `node:path`; `types.js` | `defaultAccountRegistryFile`, `validateBindingPath`, `normalizeRegistry`, `createAccountRegistry` -> `{file,degraded,degradedReason,reset,load,list,get,upsert,remove,select,selection,synthesizeDefaults}`. |
| `codex-accounts.js` | `node:os`, `node:path`; `adapter.js`; `types.js` | `CODEX_PROVIDER`, `CODEX_DEFAULT_ACCOUNT_ID`, `CODEX_STATUS_ARGS`, `createCodexAccounts` -> `{provider,capabilities,listAccounts,statusAccount,addAccount,useAccount,removeAccount,reAuthAccount,deleteAccountData}`. |
| `grok-accounts.js` | `node:fs`, `node:os`, `node:path`; `adapter.js`; `types.js` | `createGrokAccounts` -> long and short aliases (`list/status/add/use/remove/reAuth`, `deleteData`), frozen descriptor with `capabilities`. |
| `opencode-accounts.js` | `node:crypto`; `adapter.js`; `types.js` | `createOpencodeAccounts` -> long/short aliases plus `deleteAccountData`/`deleteData`; `readOnlyReason`. |
| `omp-accounts.js` | `adapter.js`; `types.js` | `OMP_PROVIDER`, `OMP_READ_ONLY_REASON`, `OMP_AUTH_ONLY_NOTE`, `createOmpAccounts` -> long/short aliases; read-only. |
| `hermes-accounts.js` | `adapter.js`; `types.js` | `HERMES_PROVIDER`, `HERMES_LIST_ARGS`, `parseHermesAuthList`, `createHermesAccounts` -> long/short aliases; read-only. |

### 9.2 Host integration points (baseline `index.js`)

- `normalizeConfig` `index.js:8715`; `opencodeServerProfileKey` `index.js:8881`;
  `apply` `index.js:8904`. There is **no** accounts import or `/llm-cli/accounts`
  route at baseline.
- `spawnCommand` `index.js:3269`, `runCapture` `index.js:3309`.
- Turn spawn `index.js:5082`; Codex thread creator `index.js:3703`; Codex quota
  `index.js:3097`; OMP RPC `index.js:5964`; sign-in start `index.js:7039`;
  install `index.js:7547`; bridge factories `index.js:9326/9361/9439/9460`.
- `isLoopbackRequest` `index.js:7701`; `authorizeDashboard` `index.js:7746`;
  `readRequestBody` `index.js:7782`; dashboard guard `index.js:9028`;
  `/llm-cli/setup.json` + `/llm-cli/setup` `index.js:9066-9140`;
  usage route `index.js:9141+`.
- `src/command-bridge/session-map.js` refs are spread from unknown fields
  (`normalizeRef`), so additive `accountBinding` survives reload; the fixed
  `.tmp` name and lock-free load->save are the known WP10/14 gap (D13).

### 9.3 Packaging

`package.json` `files` already includes `src/accounts` and
`src/command-bridge`. New runtime subdirectories under `src/accounts` ship
automatically; `src/accounts-ui` is build-time bundled into `client.js` /
`dist/standalone.js` and needs no `files` entry. Do not ship test fixtures,
plans, operations/locks or secrets.

---

## 10. Change control

- WP02-WP14 implement against this document. If an interface must change,
  record the reason and proposed delta in the package report and stop; the
  coordinator publishes a revision and notifies dependent owners.
- Frozen names/shapes in §2.3 may not be silently renamed. Adding a private
  helper is fine.
- The master plan and the addendum override this document only where they are
  more specific; this document overrides older design drafts and any
  implementer's local assumption.
- No provider, registry, adapter, `index.js` feature or UI change belongs to
  WP01. The only runtime-adjacent change is `test/run.mjs`.
