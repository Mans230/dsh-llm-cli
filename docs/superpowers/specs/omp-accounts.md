# OMP provider accounts

Date: 2026-12-06
Status: Research complete
CLI: `omp 19.4.5` (`%LOCALAPPDATA%\omp\omp.exe`), Windows Server 2022
Home: `<home>\.omp` (`agent.db`, `profiles/<name>/agent/agent.db`)
Inputs: `omp --help`, `omp auth --help`, `omp login --help`, `omp token --help`,
`omp usage --help`, `omp dry-balance --help`, `omp auth-broker --help`,
`omp auth-broker list --json`, the RPC `get_login_providers` /
`get_logout_accounts` surface, the OMP session probe
(`omp-session-probe.md`), and read-only inspection of the bundled sources
inside `omp.exe`.

This is read-only research. No account was signed in, signed out, added or
removed, and no credential file was modified.

## 1. Bottom line

- **OMP is a true multi-account, multi-provider client.** Its credential store
  can hold more than one credential per provider, both OAuth logins and API
  keys. `get_login_providers` reported **102 login providers** on this build.
- **Accounts are not numbered per provider.** The RPC labels each row with the
  account's email, account id, project id, enterprise URL, or `API key #<id>`.
  Only `omp token <provider> --list` adds a 1-based ordinal.
- **The RPC account list is the right plugin surface.** `get_logout_accounts`
  returns `credentialId`, `provider`, `label`, `detail`, `type`, `active`, and
  an optional `connection` object. It is the same list the TUI's `/logout`
  picker uses.
- **There is no `omp logout` CLI verb.** Removal is the RPC pair
  `get_logout_accounts` + `logout`, or `/logout` in the TUI. Removing one
  credential is addressed by `credentialId` and leaves the others alone.
- **Selection is session-sticky, not simple round-robin.** One session keeps
  the same OAuth account across turns (a 30-day sticky affinity), and OMP
  rotates to another account only when that one is blocked, expired, or out of
  quota. Different sessions can use different accounts. There is no user-facing
  or RPC "pin this session to account N" command.
- **"Active" is session-relative.** A standalone `omp --mode rpc --no-session`
  list marks the first OAuth account as active when no affinity exists, and
  marks an API-key row active when that key is the active source. To display the
  account a DSH session will actually use, open the RPC account probe against
  that session (`--resume <id>` with its session dir).

## 2. What the CLI exposes

### 2.1 Top-level account commands

`omp --help` has no `accounts` or `logout` command. The account-related
surface is:

| Command | Purpose |
| --- | --- |
| `omp login [PROVIDER]` | Log in to a provider. Browser/device flow, or a provider-specific prompt; omit the provider for an interactive picker. |
| `omp token PROVIDER --list` | List the provider's OAuth accounts as `N. <identity>` (1-based, stored order). Exits 1 when the provider has no OAuth accounts. |
| `omp token PROVIDER --account N` | Get the Nth OAuth account's token instead of the default selection. |
| `omp token PROVIDER [--force-refresh] [--raw]` | Print an access token or raw credential. **Never log this output.** |
| `omp usage` / `omp usage --json` | Live per-account usage limits across all authenticated accounts. |
| `omp usage accounts [--json]` | Print OAuth identity keys for `task.agentAccountPools`; no tokens. |
| `omp usage reset` | List saved Codex/Claude resets with each account's credential id. |
| `omp auth export` / `import` | Export every stored credential as JSON, or merge an export into this store. |
| `omp auth key` | Print the master key that encrypts `agent.db`. **Never log it.** |
| `omp auth-broker ...` | Optional credential vault: `serve`, `token`, `login`, `logout`, `import`, `status`, `list`. |
| `omp dry-balance [--json]` | Dry-run OAuth account balancing across random session ids. |

`omp models`, `omp models --json`, and `omp usage --json` are useful for model
and quota inventory but are not account-management commands.

### 2.2 RPC: provider catalog

Start `omp --mode rpc --no-session` and send one JSON object per line. The
first frame is `{"type":"ready","protocolVersion":1,"supportedProtocolVersions":[1,2],...}`.
A request is correlated by `id`; the answer is:

```
{"type":"response","id":"lp","command":"get_login_providers","success":true,
 "data":{"providers":[{"id":"openai-codex","name":"ChatGPT Plus/Pro (Codex Subscription)","available":true,"authenticated":false}, ...]}}
```

- Shape: `{ id, name, available, authenticated }`.
- `id` is the provider id used by `login`, `get_logout_accounts`, `logout`,
  `omp token`, and `omp usage --provider`.
- `name` is the human label to show in the plugin.
- `available` is platform/provider availability for this build.
- `authenticated` only says a credential source exists; it is **not** an
  account count. Use `get_logout_accounts` for rows.
- Ignore unrelated `extension_ui_request` frames; OMP may emit them even with
  `--no-session`.
- On this host all 102 entries were `available: true`; exactly one
  (`opencode-zen`) was `authenticated: true`, backed by the stored API key.

### 2.3 RPC: account list

`get_logout_accounts` requires a provider id:

```
{"type":"get_logout_accounts","id":"la","providerId":"openai-codex"}
```

Without `providerId` it fails with `providerId must be a string`. With a
provider id it succeeds even when the list is empty:

```
{"id":"la","type":"response","command":"get_logout_accounts","success":true,
 "data":{"accounts":[]}}
```

Observed live row for the stored OpenCode key:

```json
{
  "credentialId": 3,
  "provider": "opencode-zen",
  "label": "API key #3",
  "detail": "stored API key #3",
  "type": "api_key",
  "active": true
}
```

Declared `LogoutAccount` shape (from the bundled RPC wire types):

```
credentialId: integer
provider: string
label: string
detail: string
type: "api_key" | "oauth"
active: boolean
connection?: {
  disconnectLabel: string
  manage?: { label: string, url: string }
}
```

Semantics:

- `credentialId` is the stable id used by `logout` and `omp usage reset`.
  It is not a secret, but it is an internal id.
- `label` is the primary row label. Rules (from
  `packages/coding-agent/src/slash-commands/helpers/logout.ts`):
  - API key: `API key #<credentialId>`.
  - OAuth generic: `email ?? accountId ?? projectId ?? enterpriseUrl ??
    "OAuth credential #<id>"`, with ` (<orgName-or-orgId>)` appended when an
    org is present and differs from that label.
  - OAuth for providers that declare a disconnect action: `email ?? "Account"`
    and a `connection` object with `disconnectLabel` and optional `manage`.
- `detail` is the secondary line: `stored API key #<id>` for API keys; for
  OAuth it is a ` · `-joined set such as
  `<provider> off · user@example.com · account <id> · project <id> · oauth #<id>`,
  or `Connected` (plus a plan-off note) for providers with a disconnect action.
- `active` is "the credential this session would use", not "the credential that
  last served a request". It is session-relative.
- Rows are sorted active first, then `label` (locale compare), then
  `credentialId`.
- The list includes API keys as well as OAuth accounts. It is keyed by provider
  id, so an API-key-only provider still produces rows even though it has no
  OAuth login flow.

### 2.4 RPC: remove one credential

```
{"type":"logout","id":"lo","providerId":"openai-codex","credentialId":7}
```

Result:

```
{"id":"lo","type":"response","command":"logout","success":true,
 "data":{"remainingSource":"env","signOutError":"..."}}
```

- Both fields are optional. `remainingSource` names auth that still applies
  after removal (for example an environment key or a models.yml key).
- `signOutError` means the provider-side revocation failed; the local credential
  is removed regardless. Surface it as a warning, not a failed removal.
- Errors: non-string `providerId` or non-integer `credentialId` is rejected;
  a credential that is no longer stored fails with
  `Credential <id> is not stored for <provider>`.
- Only the named `credentialId` is removed. Other accounts for the same
  provider, and all other providers, are untouched.

### 2.5 RPC: add an account

An RPC `login` exists:

```
{"type":"login","id":"li","providerId":"openai-codex"}
```

It returns `{providerId}` after the flow and emits `extension_ui_request`
frames for `open_url` and non-secret `input`. Important limits:

- Secret input is refused in RPC mode: a provider that requires a secret prompt
  returns an error telling the caller to use the terminal UI.
- The browser/device flow is long-running (the RPC timeout is 600 s) and needs a
  host that can open a URL or answer the prompts.
- For the plugin, the normal add path is the CLI's existing login command
  (`omp login <provider>`), not RPC login. RPC login is only useful if the host
  already has a URL/device-code presenter.

### 2.6 CLI list alternatives

`omp token <provider> --list` (OAuth only):

```text
1. user@example.com
2. second@example.com (Example Org)
```

- Identity order: email, account id, project id, enterprise URL, then
  `credential #<id>`; org name/id is appended in parentheses.
- It does **not** list API keys and exits 1 when no OAuth account is stored.

`omp usage accounts --json` (OAuth only, no tokens):

```json
{
  "accounts": [
    { "provider": "anthropic", "identityKey": "email:user@example.com|org:<org-id>", "orgName": "Example Org" },
    { "provider": "openai-codex", "identityKey": "account:<account-id>" }
  ]
}
```

- `identityKey` is the pool key used by `task.agentAccountPools` and
  `auth-gateway` client `accounts` grants. It can be `null`, which means no pool
  can name that account.
- `--redact` is explicitly rejected for this subcommand because the keys are
  meant to be copied into configuration. Treat the output as PII.
- Empty `--json` output is `{"accounts":[]}` with exit 0; the human output
  prints "No OAuth accounts found" and exits 1.

## 3. Where accounts live

- Default store: `<home>\.omp\agent\agent.db` (SQLite), plus
  `agent.db-wal` and `agent.db-shm`. It holds the encrypted credential rows,
  change revisions, and credential blocks.
- Profiles isolate the whole store:
  - `omp --profile <name> ...`
  - `OMP_PROFILE=<name>`
  - `<home>\.omp\profiles\<name>\agent\agent.db`
  - `omp --profile work --alias omp-work` creates a shell shortcut.
- `omp auth key` prints the master key that encrypts `agent.db`. `omp auth
  export` serializes every stored API key and OAuth login as JSON; `omp auth
  import` merges such an export into the current store. These are
  secret-bearing operations.
- OMP encrypts `agent.db` with a master key; the `secrets` command can use the
  OS keychain when available and otherwise reports
  `storage: agent.db (OS keychain unavailable)`. Do not assume keychain storage
  for provider credentials; treat `agent.db` and its WAL as encrypted-but-secret.
- Environment variables are a separate credential source, not stored account
  rows. Examples on this build: `OPENCODE_API_KEY`, `OPENAI_API_KEY`,
  `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`. `--api-key` is a
  runtime override, and `models.yml` can configure a provider `apiKey`.
- Optional remote vault: `omp auth-broker` (`OMP_AUTH_BROKER_URL`,
  `OMP_AUTH_BROKER_TOKEN`, token file). `omp auth-broker status --json` reports
  `{"ok":false,"reason":"not_configured"}` when unused. `omp auth-broker list`
  returns the same 102 provider `{id,name}` rows.
- Custom providers are configured in `models.yml` in the agent directory
  (default `<home>\.omp\agent\models.yml`; profile equivalent under
  `profiles/<name>/agent/`). A custom provider's key is a config/env secret, not
  a linked OAuth account.

## 4. Listing accounts for the plugin

Recommended shape:

1. Start `omp --mode rpc --no-session` (or with `--resume <session-id>` and the
   DSH session's `--session-dir` when an accurate active marker is needed).
2. Send `get_login_providers`; keep `id`, `name`, `available`, `authenticated`.
3. For each provider of interest (at minimum every `authenticated` provider,
   plus providers the user is adding), send
   `get_logout_accounts` with that `providerId`.
4. Merge `providerName` from step 2 into each row and flatten to one row per
   `{provider, credentialId}`.
5. Sort by provider display name, then `active` first, then `label`.

Why this order:

- `get_login_providers` gives the display name but not rows.
- `get_logout_accounts` gives the exact labels, types, active state, credential
  ids, and remove target.
- `omp token --list` omits API keys and numbers rows differently.
- `omp usage accounts` gives only OAuth identity keys, not labels or active
  state, and is PII-heavy.
- `omp usage --json` may hit provider APIs and is too heavy for a settings
  panel; use it only for quota display, not for the account list.

Provider catalog handling:

- Show `name` from `get_login_providers`; keep `id` for the action.
- `available: false` providers should not be offered for add.
- `authenticated: true` with zero `get_logout_accounts` rows generally means
  auth comes from an environment variable, `models.yml`, or a broker source,
  not a removable stored account. Show that as a provider-level credential
  source, not as a fake account row.
- A provider can be present only in `get_logout_accounts` (an API-key-only
  provider); label its group by the raw provider id if the catalog has no name.

## 5. Add, remove, and switch

### Add

- OAuth: `omp login <provider>`; omit the provider for the picker. The terminal
  command handles browser or device flows. `openai-codex-device` is the
  headless/device variant. Repeating the command with a *different* account
  adds another credential.
- API key / secret prompt: use the TUI `/login` flow, or import an existing
  credential with `omp auth import`. RPC `login` refuses secret input.
- Re-adding the same OAuth identity appears to be deduplicated/updated by
  identity key rather than creating a second row. Use a genuinely different
  account for a second row.
- Broker: `omp auth-broker login <provider>` on the broker host; the client
  points at it with `OMP_AUTH_BROKER_URL` and a token.

### Remove

- Use the RPC pair in §2.4: list with `get_logout_accounts`, then
  `logout {providerId, credentialId}` for exactly one row.
- TUI `/logout` offers the same picker; there is no `omp logout` command.
- Treat `signOutError` as a warning. Treat `remainingSource` as an explanation
  of why the provider may still work after the local credential is gone.
- Never remove by provider name alone; a provider may hold several accounts.

### Switch / pin

- There is no main-CLI `--account` flag and no RPC command to select an account
  for a session.
- `omp token <provider> --account N` is a one-off token retrieval for scripts;
  it does not change the account a session uses.
- A session's account is chosen by OMP's sticky affinity and selection policy.
  The plugin should present accounts as read-only plus add/remove, not as a
  radio-button switcher, unless it controls the whole session launch and uses a
  separate profile per account.
- Profiles (`--profile`) are the only supported way to hard-separate accounts
  at process level.

## 6. Providers supported by this CLI

`get_login_providers` returned 102 available providers. The requested families:

| Family | Provider ids | Notes |
| --- | --- | --- |
| ChatGPT / Codex | `openai-codex`, `openai-codex-device` | ChatGPT Plus/Pro (Codex subscription); device variant for headless. |
| Claude / Anthropic | `anthropic`, `anthropic-long-lived` | Claude Pro/Max; 1-year-token variant. |
| OpenCode plans | `opencode-zen` ("OpenCode Console"), `opencode-go` ("OpenCode Go") | No `opencode-plus` id on 19.4.5. `opencode-zen` was authenticated here with a stored API key (`credentialId: 3`). |
| Nous Research | none | No `nous` / `nousresearch` login provider. Reach it as a custom provider in `models.yml` (base URL + key), or via an extension; that is a model/key, not a linked account row. |
| Other first-class providers | `github-copilot`, `cursor`, `xai`, `xai-oauth`, `google`, `openrouter`, `deepseek`, `kimi-code-global`, `kimi-code`, `moonshot`, `zai`, `zai-coding-plan`, `zhipu-coding-plan`, `minimax-code`, `minimax-code-cn`, `alibaba-coding-plan`, `alibaba-token-plan`, `qwen-portal`, `umans`, `mistral`, `cerebras`, local `ollama`, `ollama-cloud`, `lm-studio`, `llama.cpp`, `vllm`, and many gateways | 102 total; see `get_login_providers` for the authoritative list. |
| Environment-only sources | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, etc. | Not account rows; `get_login_providers.authenticated` may still be true. |

Cautions:

- `umans` is Umans AI, not Nous Research. Do not map it to Nous.
- `opencode-zen` here is an OMP provider id, distinct from the separate
  OpenCode CLI's provider/account model.
- Custom `models.yml` providers are not in `get_login_providers`; they have no
  OAuth account row and cannot be removed with `logout`.

## 7. How the plugin should display linked accounts

Recommended panel:

```text
OMP accounts                                    [Add account]
──────────────────────────────────────────────────────────────
openai-codex  ChatGPT Plus/Pro (Codex Subscription)
  ● user@example.com                 OAuth    Active   [Remove]
  ○ second@example.com (Org)         OAuth             [Remove]
anthropic  Anthropic (Claude Pro/Max)
  ○ user@example.com                 OAuth             [Remove]
opencode-zen  OpenCode Console
  ● API key #3                       API key  Active   [Remove]
```

Rules:

- **One row per credential**, grouped under the provider `name` (or provider
  id when unknown). Do not collapse multiple accounts into one provider row.
- **Primary label** = `label` from `get_logout_accounts`. **Secondary line** =
  `detail`, truncated; show the full value on hover. Do not invent `codex 1` /
  `codex 2` names.
- **Type badge** = `OAuth` or `API key`.
- **Active marker** = `active`, but label it "Active in this session" when the
  probe was session-scoped. A no-session probe can mark the first OAuth account
  active before any turn; do not present that as proof of use.
- **Add action** per provider (or one global Add that opens the provider
  picker). It must run the CLI login flow in a terminal-capable context. If the
  host can present the `open_url` / device code, RPC `login` can be used for
  non-secret providers; otherwise fall back to `omp login <provider>`.
- **Remove action** per row: confirm, then `logout` with that row's
  `credentialId`; refresh the list. If `signOutError` is present, keep the row
  removed but show the provider-side warning. If `remainingSource` is present,
  show "still using <source>" so the user is not surprised.
- **Connection action**: when `connection.manage` exists, render a "Manage
  access" link; when `connection.disconnectLabel` exists, use that wording on
  the remove button instead of a generic "Remove".
- **Provider-level auth-only state**: `authenticated: true` with no rows means
  an env/config/broker credential. Show a read-only note such as
  "Authenticated by environment or models.yml; not a stored account", with no
  remove action.
- **Empty state**: if the catalog has no authenticated providers, show
  "No OMP accounts linked" and an Add action. Do not show an empty table for
  each of 102 providers.
- **Add list**: filter to `available`; use the catalog `name`; search by id and
  name. Keep `openai-codex` and `anthropic` at the top for this product.
- **Never display** `credentialId` as the primary label; it is an internal id
  for actions.

## 8. Session and account interaction

- **Sticky per session.** OMP records a `session:sticky:<provider>:<sessionId>`
  affinity with `credentialId`, `lastUsedAtMs`, `explicit`, and
  `pinGeneration`. It is persisted in the agent cache for 30 days, so a resumed
  session keeps the same account when possible.
- **One account at a time per session.** Within a turn/session, OMP resolves one
  OAuth credential. It does not round-robin every request across accounts.
- **Rotation on failure.** If the sticky account is blocked, expired, out of
  quota, or rejected, selection ranks the remaining allowed accounts using
  usage, plan/reserve policy, and priority. The sticky account is restored when
  it becomes healthy again.
- **Across sessions, accounts spread.** `omp dry-balance` exists precisely to
  dry-run "OAuth account balancing across random session ids"; its JSON reports
  per-account success/failure. This is session-id affinity distribution, not
  per-request load balancing.
- **No public pin.** The internal `sessions.pin` / `sessions.restrict` APIs can
  pin or restrict a credential, and `task.agentAccountPools` restricts subagent
  providers to a list of OAuth identity keys. Neither is exposed as an RPC or
  CLI command for a normal session. There is no `--account` on `omp` itself and
  no account argument on `prompt`.
- **Policies, not pins.** `auth.accountPolicies` accepts provider/account
  entries with `priority`, `reservePct`, and `reclaimAbovePct`; these influence
  ranking/reserve, not a fixed pin.
- **Active marker recipe.** For a DSH session, run the RPC probe with the same
  `--session-dir` and `--resume <session-id>` so `get_logout_accounts` sees that
  session's affinity. A `--no-session` probe is suitable for listing rows but
  not for claiming which account the session used.
- **`--api-key` / config / env sources** are not stored account rows. When one
  is the active source, the account list cannot represent it as a removable
  row; show a provider-level note instead.

## 9. Security

- **Credential locations:** `<home>\.omp\agent\agent.db` (plus `-wal`/`-shm`),
  profile equivalents, `models.yml`/environment keys, the optional auth broker,
  and exported `omp auth export` files. Treat all of them as secret material.
- **Never log or display:**
  - OAuth access tokens, refresh tokens, authorization codes, or device codes.
  - API keys, including `OPENCODE_API_KEY`, `OPENAI_API_KEY`,
    `ANTHROPIC_API_KEY`, and any `models.yml` `apiKey`.
  - The output of `omp token ...`, `omp auth export`, `omp auth key`, and
    `omp auth-broker token`.
  - `Authorization` / bearer headers and full login URLs (they can contain
    state, PKCE, or callback secrets).
  - Raw RPC frames that may contain `get_state.systemPrompt` or extension UI
    payloads; filter to the fields the panel needs.
- **RPC account responses are safe but not anonymous.** `get_login_providers`
  and `get_logout_accounts` contain no tokens, but they do contain emails,
  account ids, project ids, org ids/names, and enterprise URLs. Treat them as
  PII: mask emails by default in screenshots/logs, keep full values only in the
  UI, and never send them to a third party.
- **`omp usage` is PII-heavy.** It prints account emails/ids and quotas;
  `omp usage --redact` shortens identifiers for screenshots, but
  `omp usage accounts` refuses `--redact` because its keys are for
  configuration. Do not log either at info level.
- **Removal is not always revocation.** `logout` removes the local credential
  even when provider-side revocation fails (`signOutError`). Do not claim the
  provider session was revoked when it was not.
- **Profiles are a security boundary.** `--profile`/`OMP_PROFILE` isolates the
  credential store; do not merge profiles or copy `agent.db` between users
  without treating it as a secret.
- **File permissions.** The plugin should not read `agent.db` directly; use the
  CLI/RPC so encryption, migrations, keychain, and broker behavior stay correct.

## 10. Recommended plugin behavior (research only)

- Add an OMP account source that:
  1. probes `get_login_providers` + `get_logout_accounts`;
  2. caches the merged rows briefly (accounts change slowly);
  3. invalidates the cache after a successful add/remove;
  4. exposes provider groups, account rows, and add/remove actions as in §7.
- Prefer a session-scoped probe for the active marker; fall back to a
  no-session probe for the list and mark active as "unknown" when no session is
  available.
- Reuse the existing OMP login route (`loginArgs`, default
  `['login','openai-codex-device']`) for add; do not invent a new login flow.
- Remove with the RPC pair and a per-row `credentialId`; never "logout all".
- Classify errors:
  - no credentials / empty list -> empty state, not an error;
  - `providerId must be a string` -> bug in the caller;
  - `signOutError` -> warning with local removal;
  - RPC spawn/timeout -> provider unavailable, keep the last list.
- Do not show quota numbers in the account list unless a separate usage fetch
  succeeds; account listing must work with no network and no model request.

## 11. Open questions and concerns

1. **No OAuth account existed on the probe host**, so the OAuth `label`,
   `detail`, `connection`, and active-marker shapes are taken from the bundled
   source, not from a live OAuth row. Verify with a real Codex/Claude login
   before freezing UI copy.
2. The no-session OAuth `active` value was not observed (only the API-key row
   was live). Confirm that a session-scoped probe marks the sticky account as
   expected; otherwise show active as unknown for OAuth.
3. `omp token --list` and `get_logout_accounts` use different orders (stored
   order vs active-first/label sort). Do not assume index N in one matches the
   other.
4. Re-adding an existing OAuth identity appears to dedupe/update by identity
   key; confirm whether a user can intentionally keep two rows for the same
   identity (for example two orgs on one email).
5. The RPC `login` path was not exercised end to end; secret-input providers
   are explicitly unsupported. The plugin should rely on the terminal login
   command unless it already presents `open_url`/device codes.
6. Broker-managed accounts (`OMP_AUTH_BROKER_URL`) were only checked for
   `status`/`list`; account rows from a broker may differ in source label and
   removability. Treat broker accounts as read-only until verified.
7. `authenticated` is a provider-level boolean and can be true with zero
   removable rows (env/config). The UI must distinguish that from a stored
   account, or Remove will fail.
