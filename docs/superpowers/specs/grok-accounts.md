# Grok provider accounts

Date: 2026-12-06
Status: Research complete
CLI: `grok 1.0.62 (1474f9cbdd91)`, Windows x64
Binary: `<home>\.dsh\clis\grok\grok.exe`
Home: `<home>\.grok` (override with `GROK_HOME`)
Inputs: `grok --help`, `grok login --help`, `grok logout --help`,
`grok models`, `grok inspect`, `grok sessions`, `grok leader`,
`<home>\.grok\auth.json` (metadata only), the installed user guide, the
Grok session probe (`grok-session-probe.md`), and read-only string inspection
of the CLI binary.

This is read-only research. No account was signed in, signed out, added or
removed, and no credential file was modified.

## 1. Bottom line

- **Grok has no first-class multi-account support.** A `GROK_HOME` holds one
  active credential set for the xAI/Grok provider. `grok login` replaces the
  cached session; there is no `grok account` command, no account selector, and
  no per-command account flag.
- **Multiple accounts are separate profiles, not entries in one account list.**
  Give each account its own `GROK_HOME` directory (for example
  `<home>\.grok-profiles\work` and `<home>\.grok-profiles\personal`), sign in
  once per directory, and choose the directory when launching Grok.
- **The CLI labels accounts poorly.** `grok models` reports only
  `You are logged in with grok.com.`, `You are using XAI_API_KEY.`, or
  `You are not authenticated.` It does not print the email. The email, user id,
  principal type, team id and token expiry are in `<GROK_HOME>\auth.json`.
  The plugin should label a row with its own profile name plus the email from
  that file, and must never display the tokens from it.
- **There is no load balancing.** One Grok process resolves one credential.
  The documented order is model-level `api_key`/`env_key`, then the signed-in
  session token, then `XAI_API_KEY`; it is a precedence chain, not a pool.
- **Account pinning is process-level.** Set `GROK_HOME` (and clear API-key
  variables) before starting the ACP process. An ACP session has no account
  parameter and cannot switch accounts mid-session.
- **Only xAI/Grok is an account provider.** ChatGPT/Codex and Claude accounts
  cannot be linked. OpenAI-, Anthropic-, Nous- or other models can be added as
  BYOK custom model endpoints in `config.toml`, but they are models with keys,
  not linked accounts.

## 2. What the CLI exposes

### 2.1 Top-level surface

`grok --help` has no `account`, `accounts`, `auth` or `profile` subcommand.
The relevant commands are:

| Command | Purpose |
| --- | --- |
| `grok login` | Sign in to Grok, replacing the cached session. |
| `grok login --oauth` | Browser OAuth via `auth.x.ai` (default). |
| `grok login --device-auth` (alias `--device-code`) | Device-code flow for headless hosts. |
| `grok logout` | Sign out and clear cached credentials. Takes no flags and no account name. |
| `grok models` | Print login state, default model and available models. |
| `grok inspect` | Print discovered config, including the login policy. |
| `grok agent --reauth` | Run authentication before starting the agent. |
| `grok sessions list/search/delete` | Session operations, not account operations. |
| `grok usage <session-id>` | Persisted token/cost usage for a session. |

`grok logout --help` confirms there is no `--all`, `--account`, or `--profile`
option. `grok login --help` has no profile option; the only profile mechanism
is the `GROK_HOME` environment variable.

### 2.2 `grok models`: the only account status probe

Verified on 2026-12-06 with three controlled environments.

Signed-in default home:

```text
You are logged in with grok.com.

Default model: grok-4.7

Available models:
  * grok-4.7 (default)
```

Empty `GROK_HOME` directory:

```text
You are not authenticated.

Default model: grok-4.6

Available models:
  * grok-4.6 (default)
  - grok-4.5
```

Empty `GROK_HOME` with a dummy `XAI_API_KEY`:

```text
You are using XAI_API_KEY.

Default model: grok-4.6

Available models:
  * grok-4.6 (default)
  - grok-4.5
```

Properties the plugin must account for:

- Exit code is `0` in all three states. Do not use the exit code to decide
  whether the profile is signed in.
- The first line is the state marker. Match these forms:
  - `You are logged in with <method>.` — a stored session token.
  - `You are using XAI_API_KEY.` — API-key authentication.
  - `You are not authenticated.` — no usable credential.
- The model catalog is profile-aware. The signed-in account listed `grok-4.7`
  only; the unauthenticated and key-only homes listed `grok-4.6`/`grok-4.5`.
  Do not infer auth state from the model list, and fetch models per profile.
- **`XAI_API_KEY` changes the status line even in a signed-in home.** With the
  real `~/.grok` home and a dummy `XAI_API_KEY`, `grok models` printed
  `You are using XAI_API_KEY.` while still listing `grok-4.7`. That contradicts
  the authentication guide's stated precedence (session token over
  `XAI_API_KEY`) for this surface. The status probe must run with
  `XAI_API_KEY` and `GROK_CODE_XAI_API_KEY` removed from the environment.

No `--json` option is offered for `grok models`; the output is plain text.

### 2.3 `grok inspect`: login policy, not identity

`grok inspect` prints a `Login Policy` block:

```text
Login Policy
  └ disable_api_key_auth: (unset)
  └ force_login_team_uuid: (none)
  └ api_key_auth_disabled: false
```

This is useful for explaining why an add/reauth fails:

- `disable_api_key_auth = true` / `GROK_DISABLE_API_KEY_AUTH` — API-key
  profiles are refused.
- `force_login_team_uuid` / `GROK_FORCE_LOGIN_TEAM_ID` — login must be to a
  named team; a different account is rejected by policy.
- The `Config Sources` section shows which layer supplied the policy.

`grok inspect` does not print the signed-in email, user id, or token state.

### 2.4 ACP surface

From the probe and the binary's ACP structs:

- `initialize` advertises `authMethods`; this build returned
  `{id:"cached_token"}`, `{id:"grok.com"}`.
- `session/new` returns `sessionId`, `models`, `configOptions` and `_meta`.
  There is no account id, email, or account selector in that response.
- The protocol has `authenticate` and a logout capability, but this build's
  `initialize` result did not advertise an account list. Do not build account
  UI on ACP account enumeration; it does not exist.
- `/login` and `/logout` are pager builtins, not ACP commands. The probe
  established that sending an unadvertised slash command over ACP forwards it
  to the model as a normal paid turn. Never send `/login` or `/logout` through
  `session/prompt`.

## 3. Where accounts live

### 3.1 One home, one account

`GROK_HOME` overrides the config directory (default `~/.grok`; on this Windows
install `<home>\.grok`). Everything account-scoped lives under it:

```text
<GROK_HOME>\
  auth.json                 credentials (auto-managed)
  auth.json.lock            cross-process auth lock
  config.toml               CLI config, model definitions, auth policy
  settings_cache.json       server settings, account-scoped identity hash
  models_cache.json         model catalog cache, auth_method and identity hash
  sessions\                 sessions for this home only
  memory-v2\, installed-plugins\, logs\, ...
```

Because sessions, model caches, settings caches, skills and credentials are all
under `GROK_HOME`, separate homes are genuinely separate accounts. `grok
logout` in one home cannot affect another home.

The session probe found `grok_home` recorded in `summary.json`, and session
paths are under `<GROK_HOME>\sessions\<url-encoded-cwd>\<session-id>\`.
Switching homes therefore also switches the visible session store.

### 3.2 `auth.json` shape

The file is a JSON object keyed by credential scope. This install had one
session-token scope whose key was `https://auth.x.ai::<principal_id>`. The
README's older example uses `https://accounts.x.ai/sign-in`; do not hardcode
either key.

Sanitized observed shape (values replaced):

```json
{
  "<issuer>::<principal_id>": {
    "key": "<access token - never display>",
    "auth_mode": "oidc",
    "create_time": "<timestamp>",
    "user_id": "<id>",
    "email": "<email>",
    "first_name": "<name>",
    "last_name": "<name>",
    "profile_image_asset_id": "<id>",
    "principal_type": "User",
    "principal_id": "<id>",
    "team_id": "<id>",
    "coding_data_retention_opt_out": false,
    "refresh_token": "<refresh token - never display>",
    "expires_at": "<ISO-8601 timestamp>",
    "oidc_issuer": "https://auth.x.ai",
    "oidc_client_id": "<id>"
  }
}
```

Notes:

- `key` is the access token and `refresh_token` is the refresh token. Both are
  secrets.
- `email`, `user_id`, `principal_type`, `team_id`, `expires_at`,
  `auth_mode`, `oidc_issuer` are metadata the UI may use. `team_id` can be
  present for a non-team principal, so do not call an account a team account
  from `team_id` alone.
- The guide says the CLI hot-reloads `auth.json` and watches the file. Do not
  write it from the plugin; let `grok login`/`grok logout` own it, and never
  remove `auth.json.lock`.
- The file is documented as owner-only (`0600`) on Unix. On this Windows
  install `icacls` showed only the local Administrator account with full
  control. The plugin should not copy it to shared locations.

### 3.3 Authentication modes

Documented and observed methods:

| Mode | Entry point | Stored in `auth.json` |
| --- | --- | --- |
| Browser OAuth (default) | `grok login`, `grok login --oauth` | session token + refresh token |
| Device code | `grok login --device-auth` | session token + refresh token |
| Enterprise OIDC / SSO | `[grok_com_config.oidc]` or `GROK_OIDC_*` | OIDC token + refresh token |
| External auth provider | `auth_provider_command` in trusted config | token produced by the helper |
| API key | `XAI_API_KEY` / per-model `api_key` / `env_key` | not necessarily in `auth.json`; environment or config |
| Devbox service account | hidden `grok login --devbox` path | session token |

`auth_mode` observed as `oidc`. The telemetry guide names the account modes
`personal`, `team`, `deployment`, and `unknown`; do not treat those as
`auth.json` values without checking.

## 4. Listing accounts for the plugin

### 4.1 There is no account-list command

`grok` cannot enumerate its own accounts. Any account list the plugin shows is
a list of **profiles the plugin knows about**, not a CLI query.

Recommended profile model:

```text
{
  id: "work",                       // stable plugin id
  name: "Work",                     // user-visible label
  grokHome: "C:\\Users\\me\\.grok-profiles\\work",
  kind: "grok",                     // provider
  auth: "browser" | "device" | "oidc" | "external" | "api-key",
  createdAt: "...",
}
```

The default profile is `grokHome: null` and means "do not set `GROK_HOME`".
Never manufacture a profile by editing `auth.json`.

### 4.2 Per-profile status probe

For each profile:

1. Build a clean environment: remove `XAI_API_KEY`,
   `GROK_CODE_XAI_API_KEY`, and `GROK_AUTH` unless this is an explicit API-key
   profile. Keep the user's `PATH`.
2. If `grokHome` is set, set `GROK_HOME` to it; otherwise remove `GROK_HOME`.
3. Run `grok models` with a short timeout (10 s was enough here; it reports
   status immediately and may serve the model catalog from cache).
4. Parse only the first non-empty line with the three patterns in §2.2.
5. Read metadata from `<home>\auth.json` separately, discarding `key` and
   `refresh_token` immediately. If the file is missing, unreadable, or has no
   session scope, the row is "Not signed in".
6. Do not use `settings_cache.json` or `models_cache.json` as the account
   label. Their `identity` is a 64-hex hash, not an email.

Suggested row state:

```text
{
  id: "work",
  provider: "Grok (xAI)",
  label: "Work",
  identity: "alice@example.com",     // from auth.json email, optional
  principalType: "User",              // optional
  teamId: "…",                        // optional; show only as a short suffix
  authMethod: "session",              // "session" | "api-key" | "none"
  status: "signed-in" | "expired" | "api-key" | "not-signed-in" | "unreadable" | "policy-blocked",
  expiresAt: "2026-12-06T21:12:44Z",  // optional
  active: true
}
```

`expires_at` is advisory: the CLI refreshes automatically when it has a
refresh token. A past `expires_at` should show "refreshing/expired" rather
than immediately deleting the row.

### 4.3 Exact status text is not localized

The three status lines were observed in English. If the CLI is run under a
different locale, prefer the stable exit behavior plus `auth.json` metadata
rather than matching prose. There is no JSON status surface.

## 5. Add, switch, re-authenticate and remove

All examples use a profile directory outside the default home. Keep profile
directories private to the user.

### 5.1 Add a browser-login profile

PowerShell:

```powershell
$home = Join-Path $env:USERPROFILE '.grok-profiles\work'
New-Item -ItemType Directory -Force -Path $home | Out-Null

$env:GROK_HOME = $home
& "$env:USERPROFILE\.dsh\clis\grok\grok.exe" login
Remove-Item Env:GROK_HOME

# verify
$env:GROK_HOME = $home
& "$env:USERPROFILE\.dsh\clis\grok\grok.exe" models
Remove-Item Env:GROK_HOME
```

POSIX:

```bash
GROK_HOME="$HOME/.grok-profiles/work" grok login
GROK_HOME="$HOME/.grok-profiles/work" grok models
```

### 5.2 Add a headless profile

```powershell
$env:GROK_HOME = "$env:USERPROFILE\.grok-profiles\ci"
& "$env:USERPROFILE\.dsh\clis\grok\grok.exe" login --device-auth
Remove-Item Env:GROK_HOME
```

The device-code flow prints a URL and code to the terminal. The plugin may
surface that text, but must not persist the code or write it to logs. If the
flow needs a PTY, return "Open in CLI" rather than driving it blind.

### 5.3 Add an API-key profile

API-key auth is not a stored Grok account. Use one of:

- an environment-only profile: set `XAI_API_KEY` for that launch and leave
  `GROK_HOME` unset or dedicated;
- a per-model `api_key`/`env_key` in `config.toml`.

`grok models` then reports `You are using XAI_API_KEY.` There is no email to
display; label it "API key" and never show the key or a prefix of it.

### 5.4 Switch the active account

Switch by changing `GROK_HOME` for the next Grok process. Do not run
`grok login` in the default home to "switch": that replaces the default
account's cached session.

```text
new ACP process:
  env.GROK_HOME = profile.grokHome
  env.XAI_API_KEY removed
  grok agent --no-leader stdio
```

`GROK_HOME` is read at process start. An already-running ACP session keeps the
credential and home it started with; a switch takes effect on the next session
or process. Do not attempt to switch an existing conversation mid-turn.

### 5.5 Re-authenticate

Run `grok login` again with the same `GROK_HOME`. It replaces that home's
cached session. For a mid-session refresh, the installed guide documents
`/login` in the TUI; the ACP structs include an `authenticate` request but the
probe did not exercise it. Prefer running `grok login` out of band and then
starting a fresh agent process.

### 5.6 Remove one account without touching the others

```powershell
$home = "$env:USERPROFILE\.grok-profiles\work"
$env:GROK_HOME = $home
& "$env:USERPROFILE\.dsh\clis\grok\grok.exe" logout
Remove-Item Env:GROK_HOME

# optional, after explicit confirmation:
Remove-Item -Recurse -Force $home
```

- `grok logout` clears cached credentials. The docs do not claim it revokes the
  refresh token server-side, so treat it as a local sign-out.
- Deleting the profile directory also deletes its sessions, memory, skills,
  plugins and config. Warn about this before deleting.
- Removing a profile cannot affect another profile because homes do not share
  `auth.json` or `sessions`.
- Protect the default home: require an extra confirmation before deleting
  `<home>\.grok`, and prefer `grok logout` without deleting the directory.
- There is no supported way to remove one of several entries from a single
  `auth.json`. Do not hand-edit that file.

## 6. Providers supported by this CLI

| Provider / plan | Linked account? | How it is used |
| --- | --- | --- |
| xAI Grok / grok.com | Yes | Browser OAuth, device code, OIDC/SSO, external auth provider, `XAI_API_KEY`, devbox service account. |
| ChatGPT / Codex | No | No account linking. The bundled `resume-codex` skill imports Codex sessions only. |
| Claude / Anthropic | No | Not an account. A Claude model can be a BYOK custom model: `api_backend = "messages"`, `base_url = "https://api.anthropic.com/v1"`, `x-api-key` in `extra_headers`. |
| OpenCode Zen / Go / Plus | No | Not modeled by `grok`. Only reachable if the user manually defines an OpenAI-compatible custom model endpoint; that is not an account integration. |
| Nous Research | No | Same as above: custom OpenAI-compatible endpoint with its own key. |
| OpenAI | No | Custom model with `api_backend = "chat_completions"` or `"responses"` and `OPENAI_API_KEY`. |
| Bedrock, Ollama, Together, local servers | No | Custom models with `base_url`, `env_key`/`api_key`, optional `auth_provider`. |
| Team / deployment SSO | Yes | OIDC or external auth provider, optionally pinned by `force_login_team_uuid`. |

The important product distinction: only the xAI/Grok row belongs in an
"Accounts" list. The other rows are model/provider configuration, not linked
accounts. Do not mix BYOK model keys into the account list.

## 7. How the plugin should display accounts

One row per **profile**, not one row per `auth.json` scope.

```text
Grok (xAI)
  ● Work          alice@example.com    Signed in · expires 21:12Z   [Re-auth] [Remove]
  ○ Personal      bob@example.com      Signed in                    [Use] [Re-auth] [Remove]
  ○ CI            —                    API key from environment     [Use] [Remove]
  ○ Laptop        —                    Not signed in                [Sign in] [Remove]
  + Add Grok account
```

Recommended behavior:

- **Provider label:** "Grok (xAI)" in the section header or per row.
- **Label:** user-supplied profile name first; append the email from
  `auth.json` when available. If no email, use "API key" or "Not signed in".
  Never use the token, user id, or a hash as the label.
- **Active marker:** mark the profile currently bound to the DSH route/session.
  The default profile is active only when `GROK_HOME` is unset for that route.
  If two concurrent sessions use different profiles, show "in use by 2
  sessions" on both rather than pretending there is one global active account.
- **Status:** signed in, API key, not signed in, expired/refreshing, unreadable,
  blocked by login policy. Include the auth method from `grok models` and the
  expiry from `auth.json` when present.
- **Add:** opens a small dialog for name and method (browser, device code, API
  key). Browser/device login should be launched in the CLI/PTY; show the
  device URL/code but do not store it. On success, refresh the row from
  `grok models` + `auth.json` metadata.
- **Remove:** confirm, run `grok logout` with that `GROK_HOME`, then offer to
  delete the profile directory. Explain that deletion removes local sessions
  and memory. Disable deletion while a session from that profile is running.
- **Re-auth:** run `grok login` in the same home; do not create a new profile.
- **Open in CLI:** for interactive login screens, device-code prompts and
  `/usage` modals that are not safely automatable.
- **Errors:** show policy failures from `grok inspect` ("API-key auth disabled",
  "team pinned") and unreadable/missing `auth.json` distinctly from "not signed
  in". Do not silently fall back to `XAI_API_KEY`.

Do not display `key`, `refresh_token`, `auth.json.lock`, OAuth device codes, or
the full `auth.json` in the UI, in logs, or in copied diagnostics.

## 8. Session and account interaction

- **No per-command pin.** There is no `--account`, `--profile` or `--auth`
  option on `grok` or `grok agent`. The credential is resolved from the
  process environment and `GROK_HOME`.
- **No load balancing.** The documented resolver is a precedence chain:
  per-model `api_key`/`env_key` > stored session token > `XAI_API_KEY`.
  A named `auth_provider` can mint tokens, but it is one provider for one
  model, not an account pool.
- **Sessions are home-scoped.** `summary.json` records `grok_home`; session
  directories are under that home. A session created under profile A is not
  visible under profile B's `grok sessions list`/`--resume` store.
- **ACP has no account field.** `session/new` returns the session id, models
  and config options, not an account. `initialize` supplies auth *methods*,
  not account identities.
- **Leader mode can cross accounts.** `grok agent stdio` may attach to a
  shared leader; the leader runs under whatever home/credential started it.
  For deterministic account pinning use `grok agent --no-leader stdio` with the
  profile's `GROK_HOME`. If a leader is required, give each profile its own
  `--leader-socket` path.
- **`/usage` is account-level; `grok usage` is session-level.** The TUI
  `/usage` modal shows the account allowance. `grok usage <session-id>` only
  prints persisted turn totals. Neither lists accounts.
- **Docs vs observation for `/session-info`:** the guide says `/status` shows
  the auth method; the probe capture showed session id, cwd, model, turn and
  context but no auth line. Do not depend on `/status` for account identity.

## 9. Security

### 9.1 Credential locations

| Path | Contents | Handling |
| --- | --- | --- |
| `<GROK_HOME>\auth.json` | access token, refresh token, email, user id, team id, issuer, expiry | Read metadata only; never log or render secrets. |
| `<GROK_HOME>\auth.json.lock` | cross-process lock | Do not delete or truncate; do not race CLI writes. |
| `<GROK_HOME>\mcp_credentials.json` | MCP OAuth tokens | Never read for account UI. |
| `<GROK_HOME>\settings_cache.json` | server settings, 64-hex account-scoped `identity` | Not an account label; do not expose. |
| `<GROK_HOME>\models_cache.json` | model catalog, `auth_method`, identity hash | Model data only. |
| Environment | `XAI_API_KEY`, `GROK_CODE_XAI_API_KEY`, `GROK_AUTH`, `GROK_DEPLOYMENT_KEY` | Clear for status probes; never log. |

The guide documents `0600` permissions on Unix. On Windows, verify the profile
directory and `auth.json` ACL remain owner-only; do not copy a profile to a
shared folder.

### 9.2 Never log

- `key` and `refresh_token` from `auth.json`
- `Authorization` headers, bearer tokens, `XAI_API_KEY`,
  `GROK_CODE_XAI_API_KEY`, `GROK_AUTH`, `GROK_DEPLOYMENT_KEY`
- `mcp_credentials.json` contents
- OAuth/device `user_code` and full sign-in URLs with embedded codes
- the full raw output of `auth.json` (even a "sanitized" copy can leak)

Log only profile id, status, auth method, email (if the user chose to show it),
expiry, and a non-secret error class.

### 9.3 Mutation safety

- Use `grok login` / `grok logout` for changes. Do not write `auth.json`.
- ACP `authenticate`/`logout` mutate credentials; gate them behind an explicit
  user action. Do not send `/login` or `/logout` over `session/prompt`; the
  probe proved unknown slash commands become paid model turns.
- External auth providers execute code and are honored only from trusted
  config layers. The plugin must never set `auth_provider_command` from a
  project config or from remote input.
- A profile's `config.toml` and `auth.json` are both writable by tools running
  in that profile. Treat a profile as a trust boundary; a tool can alter the
  account used by later sessions.
- Deleting a profile is destructive to its sessions and memory. Require
  confirmation and never delete the default home as part of "remove account".

## 10. Recommended plugin implementation (no production code here)

1. Add an accounts collection keyed by plugin profile id. Store only
   `{id,name,grokHome,authMethod,createdAt}`; do not store credentials.
2. Always show the default profile, even when it is not signed in, so the user
   can add their first account without losing the existing home.
3. On open and on an explicit refresh, probe all profiles in parallel with
   `grok models` and a clean environment. Cache metadata for a short TTL
   (30-60 s); do not probe on every keystroke.
4. Read `auth.json` only in the main process, extract the non-secret fields,
   and discard the parsed object before returning to the renderer. If the file
   is unreadable, show "credentials unreadable", not "not signed in".
5. Bind the selected profile id to the DSH route/session record. When the Grok
   driver starts, set `GROK_HOME`, clear API-key variables, and use
   `--no-leader` unless a per-profile leader socket is configured.
6. Never switch a live ACP session's account. Start a new session/process for a
   different profile.
7. Add a "Remove" flow that distinguishes logout (keep profile and sessions)
   from delete profile (destroys local sessions, memory and config).
8. Surface a clear "Open in CLI" result for device login, browser login and
   interactive auth errors.

## 11. Open questions and concerns

- **`auth.json` multi-scope semantics are not documented.** The file is a
  scope-keyed object (`<issuer>::<principal_id>`, `xai::api_key`) and this
  install held one entry. The CLI has no selector, and `grok login` replaces
  the cached session, so treat it as single-account. Do not experiment by
  hand-writing a second entry.
- **`XAI_API_KEY` wins the `grok models` status line even with a signed-in
  home.** This is verified and conflicts with the guide's stated inference
  precedence. Status probes must clear it. The turn path was not exercised;
  do not assume the status line and the turn credential always agree.
- **No CLI account label.** Email is only available by reading `auth.json`.
  If the product wants zero credential-file reads, the account list can only
  show profile names and `grok models` status, not emails.
- **Windows ACL differs from the documented Unix `0600`.** This install's
  `auth.json` ACL was owner-only, but the plugin should not assume a
  cross-platform mode check.
- **Leader default socket under a custom `GROK_HOME` was not verified.** No
  leader was running. Use `--no-leader` for account pinning rather than
  assuming the socket follows `GROK_HOME`.
- **Login replacement was not exercised live.** The docs state `grok login`
  replaces the cached session; no account was signed in during this research.
- **Token lifetime docs disagree.** The authentication guide says a 30-day
  fallback and automatic refresh; the bundled README says 7 days. Use
  `expires_at` from `auth.json` and treat it as advisory.
- **Device-code output shape was not captured.** The guide documents a URL and
  code; the plugin should treat it as opaque stderr text and not parse secrets.
- **`/session-info` auth line mismatch.** The guide says it includes the auth
  method; the probe's captured output did not. Do not use it as the only
  account indicator.
