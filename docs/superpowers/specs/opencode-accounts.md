# OpenCode provider accounts and plans

Date: 2026-12-06
CLI: OpenCode v2.4.2 (`@opencode/cli`, npm)
Scope: research for the DSH provider-account list. No production code.

This was a read-only probe of the live OpenCode data, plus isolated XDG trees for
add/switch/remove experiments. The live credential store was not modified. The
isolated trees contained only dummy keys and were deleted.

## Result

OpenCode supports **multiple named accounts per provider integration**.

- Accounts are stored as `credential` rows, not as separate config files.
- Every credential has a stable `cred_...` id, a human `label`, and an `active`
  flag.
- Only one credential per integration is active at a time. Other credentials
  stay stored but idle.
- The CLI can list, add, switch and remove accounts without touching the
  others.
- There is **no per-session account pin and no load balancing** across
  credentials. `auth switch` changes the active account for the whole OpenCode
  profile.
- OpenCode's plan surfaces are provider-level, not account-level:
  - `opencode` = OpenCode Console (the current name for what was Zen),
    pay-as-you-go.
  - `opencode-go` = OpenCode Go; Go Plus and Go Teams are plans on this same
    surface, not separate provider integrations.
- Credentials are stored in plaintext JSON inside OpenCode's SQLite database.
  The account UI must treat every credential value as a secret.

## 1. Multiple accounts for one provider

Yes. The live host had three OpenAI accounts and one OpenCode account, one
OpenCode Go account, and Z.AI accounts. `auth list --format json` returns them
as one integration object with a `connections` array:

```json
[
  {
    "id": "openai",
    "name": "OpenAI",
    "connections": [
      {
        "type": "credential",
        "id": "cred_...",
        "label": "OpenAI 4",
        "method": "oauth"
      },
      {
        "type": "credential",
        "id": "cred_...",
        "label": "OpenAI 3",
        "method": "oauth"
      }
    ]
  }
]
```

### Labels

- A credential has both an id (`cred_...`) and a label. The label is what the
  user sees.
- Labels are free-form and are **not unique**. Two credentials for the same
  integration can have the same label; the id is authoritative.
- The CLI's `auth login` has no `--label` flag. Labels observed on this host
  look auto-generated (`OpenAI`, `OpenAI 3`, `OpenAI 4`; `Z.AI Coding Plan 2`),
  consistent with repeated sign-ins being numbered by the CLI. A custom label is
  available through the server API or `auth import`.
- The server API's default label is the integration name when using
  `/connect/key`, and literally `default` when using `POST /api/credential`
  without a label.
- Email is not a label. For an OpenCode Console OAuth account, the credential
  metadata stores `email`, `orgID`, `orgName`, `accountID` and `server`. For an
  OpenAI ChatGPT OAuth account in v2.4.2, metadata stores only `accountID`; no
  email is exposed by the list API.
- Do not decode JWTs or `auth export` values just to obtain an email. That
  turns a list operation into secret handling.

There is no documented maximum number of credentials. The observed store
accepts any number of rows per integration.

## 2. Listing accounts

### CLI, human-readable

```powershell
opencode auth list
```

Output is three columns: integration name, credential label, and status.

```text
OpenCode Go       OpenCode Go                 stored
OpenAI            OpenAI 4                    stored
OpenAI            OpenAI 3                    stored
OpenAI            OpenAI                      stored
OpenCode          Personal                    stored
Z.AI              Z.AI                        stored
Z.AI Coding Plan  Z.AI Coding Plan 2          stored
```

The text output does **not** mark which account is active. Do not infer active
from row order.

### CLI, machine-readable

```powershell
opencode auth list --format json
```

Shape is the array shown in section 1. Important properties:

- It contains **no secrets**.
- It contains **no active flag**.
- It lists only integrations that have at least one connection. In the observed
  profile those were all stored credentials.
- `method` is `oauth`, `key`, or `external`.
- `connections` can also contain `type: "env"` entries when a provider is
  configured through an environment variable; those are not stored credentials.

### Server API

With a private server:

```http
GET /api/integration
GET /api/integration/<integrationID>
```

`GET /api/integration` returns:

```json
{
  "location": { "directory": "<cwd>" },
  "data": [
    {
      "id": "openai",
      "name": "OpenAI",
      "methods": [ { "type": "key" }, { "type": "env", "names": ["OPENAI_API_KEY"] } ],
      "connections": [
        { "type": "credential", "id": "cred_...", "label": "OpenAI 4", "method": "oauth" }
      ]
    }
  ]
}
```

This also has no secrets and no active flag. The full catalog contains thousands
of integrations; the CLI lists only enabled/configured ones, and the account UI
should not enumerate the whole catalog.

The only API that reports `active` is:

```http
GET /api/credential
```

```json
{
  "data": [
    {
      "id": "cred_...",
      "integrationID": "openai",
      "label": "OpenAI 4",
      "active": true,
      "value": {
        "type": "oauth",
        "methodID": "chatgpt-browser",
        "refresh": "<secret>",
        "access": "<secret>",
        "expires": 0,
        "metadata": { "accountID": "..." }
      }
    }
  ]
}
```

**`value` contains the full secret material**, including OAuth access and
refresh tokens or API keys. There is no redacted variant of this route in
v2.4.2. A caller must immediately reduce each row to `{id, integrationID,
label, active}` and discard `value` before logging, caching, serializing or
rendering it.

`opencode auth export` also reports `active`, but it prints every secret too.
It is not a list command for a UI.

Directly reading `opencode.db` is possible but not recommended: the schema is
private, WAL state must be handled, and the database contains secrets.

## 3. Adding, linking and removing accounts

### CLI

```powershell
opencode auth login [target] [--method <method-id>] [--answer key=value] [--standalone]
opencode auth switch [target] [credential]
opencode auth logout [target] [credential]
```

- `target` accepts an integration id, integration name, or well-known provider
  URL.
- `credential` accepts a credential id or label. Omitting it opens an
  interactive picker.
- `--answer` is for form-based methods. In v2.4.2, non-interactive key login can
  fail with `Unknown form field: key`; the form fields are method-specific. Do
  not build automation on `auth login --answer` for key providers.
- `--standalone` runs against a private server instead of the background
  service. Use it when the DSH plugin owns the OpenCode process.

Examples:

```powershell
# Interactive: choose the provider and method in the TUI
opencode auth login --standalone

# OpenCode Console account (device OAuth)
opencode auth login opencode --method device --standalone

# Explicitly switch one OpenAI account
opencode auth switch openai "OpenAI 3" --standalone

# Remove one account only
opencode auth logout openai "OpenAI 3" --standalone
```

`switch` and `logout` against a label work, but ids are safer when duplicate
labels exist.

### Programmatic add: API key

Preferred path for a key-based integration:

```http
POST /api/integration/<integrationID>/connect/key
Content-Type: application/json

{ "key": "<api-key>", "label": "Work account" }
```

It returns `204 No Content`. The new credential becomes active by default. If
`label` is omitted, it uses the integration name.

Lower-level alternative:

```http
POST /api/credential
Content-Type: application/json

{
  "integrationID": "openai",
  "label": "Work account",
  "value": { "type": "key", "key": "<api-key>" },
  "activate": false
}
```

This returns the created `Credential.Entry`, including the secret `value`, so
the response must be discarded or redacted immediately. If `label` is omitted,
the default is `default`; if `activate` is omitted, the credential is not
activated.

### Programmatic add: OAuth / device flow

```http
POST /api/integration/<integrationID>/connect/oauth
Content-Type: application/json

{ "methodID": "chatgpt-browser", "label": "Work ChatGPT" }
```

Response:

```json
{
  "location": { "directory": "<cwd>" },
  "data": {
    "attemptID": "con_...",
    "url": "<authorization URL>",
    "instructions": "Complete authorization in your browser. This window will close automatically.",
    "mode": "auto",
    "paste": true,
    "time": { "created": 0, "expires": 0 }
  }
}
```

Flow:

1. Open `data.url` for the user. Treat the URL as sensitive: it contains OAuth
   state/challenge material. Show it, do not persist it.
2. Poll `GET /api/integration/<integrationID>/connect/oauth/<attemptID>`.
   Status is `pending`, `complete`, `failed` or `expired`.
3. If the provider requires a pasted code or the status never completes on its
   own, submit it with
   `POST /api/integration/<integrationID>/connect/oauth/<attemptID>/complete`
   and body `{ "code": "<code>" }`.
4. Cancel with `DELETE /api/integration/<integrationID>/connect/oauth/<attemptID>`.

`mode` was `auto` and `paste` was `true` for the OpenAI ChatGPT OAuth attempt
observed in v2.4.2. The `label` field is accepted, so the account can be named
at creation time.

Other methods:

- `POST /api/integration/<integrationID>/connect/external` for external
  credentials, with `methodID`, optional `answer` and optional `label`.
- `POST /api/integration/<integrationID>/connect/command` for command-based
  methods; poll `/connect/command/<attemptID>` and cancel with `DELETE`.
- `POST /api/credential/<credentialID>/activate` to make an existing account
  active.
- `PATCH /api/credential/<credentialID>` with `{ "label": "..." }` to rename.
- `DELETE /api/credential/<credentialID>` to remove one account.

### Import / export

`opencode auth export [target]` prints a JSON array with secrets:

```json
[
  {
    "id": "cred_...",
    "integrationID": "openai",
    "label": "OpenAI 3",
    "active": false,
    "value": {
      "type": "oauth",
      "methodID": "chatgpt-browser",
      "refresh": "<secret>",
      "access": "<secret>",
      "expires": 0,
      "metadata": { "accountID": "..." }
    }
  }
]
```

`opencode auth import <file>` reads that shape (or stdin). Required fields are
`id`, `integrationID`, `label`, `active` and `value`. Import preserves labels
and active flags; it does not renumber. An export/import file is a full secret
backup: delete it after use, never commit it, and never pass it through logs or
chat.

### Removing one account without touching the others

- CLI: `opencode auth logout <integration> "<label>"` removes exactly that
  credential.
- API: `DELETE /api/credential/<credentialID>` removes exactly that credential.
- The other credentials, the provider configuration, sessions and transcripts
  are untouched.
- If the removed credential was active, OpenCode automatically makes another
  credential active. In the isolated probe it promoted the newest remaining
  credential. That choice is not a stable contract; if the next account matters,
  explicitly activate it after removal.
- Removing the last credential makes the integration disappear from
  `auth list`; the integration/provider config itself remains.
- Environment-backed connections cannot be removed with `auth logout`; unset the
  environment variable and restart the server.

## 4. Supported providers

The integration catalog is large. The ones relevant to this project, as exposed
by v2.4.2:

| Provider | Integration id | Methods | Provider id / models | Multiple accounts |
| --- | --- | --- | --- | --- |
| OpenAI / ChatGPT | `openai` | key, env `OPENAI_API_KEY`, OAuth `chatgpt-token-sharing` ("Sign in with ChatGPT"), `chatgpt-browser` ("Codex browser (legacy)"), `chatgpt-headless` ("Codex device code (legacy)") | `openai/*` | Yes; three accounts observed |
| Anthropic / Claude | `anthropic` | key, env `ANTHROPIC_API_KEY` | `anthropic/*` when enabled | Yes by API key; no Claude subscription OAuth observed |
| OpenCode Console (formerly Zen) | `opencode` | key ("API key (service account)"), env `OPENCODE_API_KEY`, OAuth `device` ("OpenCode account") | `opencode/*` | Yes |
| OpenCode Go / Go Plus / Go Teams | `opencode-go` | key, env `OPENCODE_API_KEY` | `opencode-go/*` | Yes; plan is account-side |
| Nous Research | `nousresearch` | key only | custom `nousresearch/*` or an enabled provider block | Yes, via credentials or separate provider ids |
| Z.AI | `zai` | key, env `ZHIPU_API_KEY` | `zai/*` | Yes |
| Z.AI Coding Plan | `zai-coding-plan` | key, env `ZHIPU_API_KEY` | `zai-coding-plan/*` | Yes |
| GitHub Copilot | `github-copilot` | env `COPILOT_GITHUB_TOKEN`, OAuth `device` | `github-copilot/*` when enabled | Yes |
| DeepSeek and others | catalog ids such as `deepseek` | mostly key + env | enabled provider id | Yes by key |

Notes:

- `opencode models` lists only models from providers that are currently enabled
  or configured. The observed provider set was `openai`, `opencode`,
  `opencode-go`, `nousresearch`, `zai`, `zai-coding-plan`, plus local custom
  providers (`crazyrouter`, `getvibe`).
- A provider can be enabled by a stored credential, an environment variable, or
  a custom `providers.<id>` block in `opencode.json`.
- Anthropic in v2.4.2 is API-key only. If the user expects Claude Pro/Max
  accounts to appear like ChatGPT accounts, they will not.
- Linking an account in OpenCode does not reuse another CLI's account store.
  A ChatGPT account linked here is an OpenCode credential, independent of a
  Codex CLI `auth.json`.

### OpenCode Console, Go and Plus

The marketing names and the CLI ids do not map one-to-one:

- **Console** is the current name for the pay-as-you-go OpenCode model gateway.
  Older material calls it **Zen**. CLI integration: `opencode`; provider:
  `opencode`; models: `opencode/<model>`.
- **Go** is the $10/month subscription. CLI integration: `opencode-go`;
  provider: `opencode-go`; models: `opencode-go/<model>`.
- **Go Plus** is the $40/month higher-limit plan on the same Go subscription.
  It is **not** a separate integration or provider. A Go Plus account is still
  an `opencode-go` credential.
- **Go Teams** is the per-member Go plan; same integration and provider.
- A Go key looks like a normal API key. In v2.4.2 the `opencode-go` integration
  advertises a key method and `OPENCODE_API_KEY`, not the `opencode` device
  OAuth. The public docs describe signing in through `/connect`; treat the CLI
  catalog as authoritative for this version and accept either the CLI's
  `opencode-go` key flow or the OpenCode account OAuth where it is offered.
- Plan status is not stored in credential metadata. `GET
  /api/experimental/usage/limits` returns the workspace, optional `go` meters
  (`rolling`, `weekly`, `monthly`) and budgets. On the observed profile it
  returned only the workspace and an empty budgets list, with no `go` object.
  Plan/limit display must therefore be best-effort. Do not label an account
  "Plus" unless the server reports it.
- The documented Go usage endpoint is
  `GET https://opencode.ai/inference/go/v1/usage` with the Go key. Calling it
  requires handling the key; if the account UI does not already have a
  secret-safe usage path, omit plan meters rather than reading the credential.

### Custom provider blocks are a second account surface

A custom provider in `opencode.json` carries its own `settings.apiKey`:

```jsonc
{
  "providers": {
    "nousresearch": {
      "name": "Nous Research",
      "settings": { "baseURL": "...", "apiKey": "<secret>" },
      "models": { "...": {} }
    }
  }
}
```

These do not appear in `auth list` and have no credential id or active flag.
They are selected by model prefix (`nousresearch/<model>`), so two accounts can
be represented as two custom provider ids. They cannot be switched with
`auth switch`; changing the key means editing config and reloading. If a vendor
is configured both as an integration credential and as a custom provider block,
the config block may shadow the credential for that model prefix. Show the two
surfaces separately; do not present the credential's "active" state as
controlling the config-backed models.

## 5. How the plugin should display accounts

The account list belongs inside each CLI route card, below the route name and
account count. It is a list of **credentials**, not a list of providers.

```text
OpenAI                                   3 accounts · 1 active   [Add account]
  ● OpenAI 4        ChatGPT · OAuth       Active        [Use] [Rename] [Remove]
  ○ OpenAI 3        ChatGPT · OAuth                     [Use] [Rename] [Remove]
  ○ OpenAI          ChatGPT · OAuth                     [Use] [Rename] [Remove]

OpenCode Go                              1 account · 1 active    [Add account]
  ● OpenCode Go     Go key · API key      Active        [Use] [Rename] [Remove]
```

### Row anatomy

- **Provider label**: integration `name` from `auth list` / `GET
  /api/integration` ("OpenAI", "OpenCode", "OpenCode Go", "Nous Research").
- **Account label**: credential `label` ("OpenAI 4", "Personal", user-renamed
  "Work ChatGPT").
- **Method**: `OAuth`, `API key`, `External`, or `Environment`.
- **Active marker**: a filled dot or radio plus the word "Active". Inactive
  rows show an outline dot and a "Use" action.
- **Secondary hint**: only if it is secret-free. For `opencode` OAuth, metadata
  may provide `orgName`/`email`; for other providers, do not extract it from
  tokens. Prefer no hint over handling a secret.
- **Status**: "stored" normally; "Needs sign-in" if the API returns
  `connection.status.status === "needs_auth"`. Expired OAuth tokens are not
  safely detectable from the list APIs; show a re-auth prompt only after a
  request fails with an auth error.
- **Actions**: "Use" (activate), optional "Rename", "Remove". Do not render the
  raw `cred_...` id; use it only as a React key and action target.

### Add flow

- The "Add account" button opens a provider/method picker for integrations that
  the route actually uses.
- OAuth methods show "Open sign-in page" and, when present, a device code or
  paste-code field. Poll status every few seconds while the flow is pending.
  Show "Cancel" and cancel the server attempt on dismissal.
- Key methods show a password field, a label field, and an "Add account" button.
  Clear the field after submit; never echo the key.
- On success, refresh the account list and select the new account only if the
  add call activated it (the `/connect/key` path does by default).
- For a Go account, allow a free-text label so the user can record "Go" vs
  "Go Plus" even when the server does not report the plan.

### Remove flow

- Confirm with the display label: "Remove OpenAI 3 from this host? Other
  accounts and existing sessions are not affected."
- If it is the last account, warn that the route will become signed out.
- If it is active, state that another account will be activated automatically;
  after removal, refresh and show which one is active.
- Never implement removal as "delete the auth file" or "export/import minus one".
  Use the per-credential CLI or API call.

### Environment and config rows

- An `env` connection is read-only in the UI: "From OPENAI_API_KEY · managed by
  the environment". No Remove or Use button.
- A custom provider block is read-only in the account list: "Configured in
  opencode.json". It may have an "Open config" link; changing it is a config
  edit, not an account action.
- These rows make the route look complete without implying they can be switched
  like credentials.

### Refresh

- Refresh on page open and after every add/switch/remove/rename.
- If the private server's event stream is available, listen for
  `credential.updated`, `credential.switched`, `integration.updated` and
  `provider.updated`, then debounce a refresh.
- Avoid frequent polling of `GET /api/credential`: every response contains
  secrets. Prefer a refresh after a known action or event.

### Ownership and safety

- Account management is owner-only, matching the existing setup/sign-in
  controls. A remote non-owner sees the account list as read-only, or not at
  all.
- The list must never show `value`, `auth export` output, OAuth URLs after the
  flow ends, device codes, API keys, refresh tokens or the server password.
- A failed authentication should show the provider's message, not the
  credential value.

## 6. Session and account interaction

- **No pin.** No `opencode run` flag selects a credential. `--model` selects a
  provider/model, and the provider's active credential is used.
- **No load balancing.** Stored credentials are not rotated or pooled. Only the
  active credential is used; a failure does not silently fail over to another
  account.
- **Global switch.** `auth switch` changes the active credential for the whole
  OpenCode profile. Subsequent requests from every session using that
  integration see the new account. In-flight requests are not re-routed.
- **Provider boundary.** `--model opencode-go/kimi-k3` uses the active
  `opencode-go` credential; `--model opencode/gpt-6.1-sol` uses the active
  `opencode` credential; `--model openai/gpt-5.5` uses the active `openai`
  credential. Two accounts for the same provider share the same model list.
- **Session identity.** A session id and history are independent of the active
  account. Switching accounts does not fork, rename or delete sessions. The DSH
  session mapping (`cliSessionId`, `cwd`, `profile`) does not need a credential
  field for the account list; active account is host/profile state.
- **Profiles.** Credentials live in the OpenCode data directory reported by
  `opencode debug paths` (`data`, `config`, `state`, `db`). A different profile
  or XDG data home has a different credential store. The account UI must read
  the same profile the turn adapter uses; showing accounts from the background
  service while sending turns through a private `--standalone` server is a bug.
- **Private server.** The recommended bridge path is one private
  `opencode serve` per profile. Read the `server password` line from its stdout
  and authenticate with HTTP Basic (`opencode:<password>`). Keep the password in
  memory; never put it in the session mapping, logs or the account list.
- **Workspace header.** The `opencode` provider can be pinned to an organization
  with an `x-opencode-org-id` header in config. If multiple OpenCode accounts
  belong to different orgs, switching the active account while that header is
  fixed can produce a mismatch or a 401/403. Treat org selection as part of the
  account's identity; do not offer a cross-org "Use" action without checking.
- **Future pinning.** If DSH ever needs a command pinned to a specific account,
  the only clean approach is a separate OpenCode profile/private server per
  account, or a serialized switch-and-restore around the command. v2.4.2 has no
  supported per-request credential parameter. Do not build an optimistic
  switch without serializing all writers to that profile.

## 7. Security

### Where credentials live

- Credential store:
  `%USERPROFILE%\.local\share\opencode\opencode.db` (or the profile's
  `data/opencode.db`).
  - Table `credential`: `id`, `integration_id`, `label`, `value`,
    `connector_id`, `method_id`, `active`, timestamps.
  - `value` is plaintext JSON: OAuth access/refresh tokens or an API key.
  - Tables `account` and `control_account` also hold OpenCode account tokens and
    are plaintext.
- Config: `%USERPROFILE%\.config\opencode\opencode.json`.
  - Custom provider `settings.apiKey` values are plaintext in the file.
  - Provider `headers` may contain identifiers or secrets.
  - `opencode debug config` masks `apiKey` as `***` in output; the raw file does
    not.
- Environment: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY`,
  `ZHIPU_API_KEY`, `DEEPSEEK_API_KEY`, `COPILOT_GITHUB_TOKEN`, etc. These are
  outside the credential table and must never be printed.
- Server password: `opencode serve` prints `server password <value>`; `opencode
  api --server` reads `OPENCODE_PASSWORD`. This is a secret and grants the full
  local API, including secret-bearing credential routes.

### What must never be logged or rendered

- `credential.value` from `GET /api/credential` (access, refresh, key,
  metadata).
- `opencode auth export` output and any import file.
- API keys entered in the add form, including on validation errors.
- OAuth authorization URLs and device codes after the flow is complete.
- `server password`, `OPENCODE_PASSWORD`, and Basic auth headers.
- Raw `opencode.json` lines containing `apiKey` or secret headers.
- Environment variable values.
- JWT contents (even the email claim) from access tokens.

Safe to show: integration name, credential label, method, active state, status,
and non-secret org/email metadata that the server returns as metadata (currently
only the `opencode` OAuth account exposes these).

### Storage hardening

- There is no OS keychain integration observed; protection is the host
  filesystem ACL.
- On the probed host the database ACL allowed a sandbox group to modify the
  file. Treat the DB as plaintext and restrict it to the service account that
  runs OpenCode.
- Do not copy the DB, `auth export` files or config with keys into the DSH
  worktree, logs or support bundles.
- Redact `apiKey`, `refresh`, `access`, `key`, `password`, `Authorization`,
  `token` and `code` fields from any diagnostic snapshot. Prefer allowlists over
  denylists.

## Evidence and reproduction

- Live read-only probes:
  - `opencode --version` → v2.4.2.
  - `opencode auth --help`, `opencode auth list`, `opencode auth list --format
    json`.
  - `opencode auth login|logout|switch|export|import --help`.
  - `opencode debug paths`, `opencode debug config` (secrets masked).
  - `opencode api GET /api/integration`, `GET /api/credential`, `GET
    /api/provider`, `GET /api/experimental/usage/limits`.
  - `GET /openapi.json` from the local server for schemas.
- Isolated XDG probe:
  - Imported dummy credentials, verified per-credential removal, switching, and
    active promotion.
  - Exercised `POST /connect/key` with and without a label, duplicate labels,
    `POST /api/credential`, `PATCH`, `activate`, `DELETE`, and the OAuth attempt
    create/status/cancel flow.
  - The isolated trees were deleted; no live credential was changed.
- Existing session/command probe: `docs/superpowers/specs/opencode-session-probe.md`
  on branch `feat/command-bridge-opencode` (not present in this worktree).

## Open questions and risks

1. **No secret-free active list.** `auth list --format json` is safe but lacks
   `active`; `GET /api/credential` has `active` but returns full secrets. The
   plugin must wrap the latter with a strict redaction boundary, or ask upstream
   for a redacted account route.
2. **CLI key login is not reliably scriptable.** `auth login --answer` produced
   `Unknown form field` for the OpenAI key method. Use the HTTP API for
   agent-driven account creation.
3. **Labels can collide.** The API accepts duplicate labels and defaults to
   non-unique names. The UI should generate a unique label (for example
   "OpenAI · Work") or rely on ids for actions.
4. **Active promotion after deletion is unspecified.** Observed behavior
   promoted the newest remaining credential; do not depend on it.
5. **Go/Plus plan detection is best-effort.** The credential stores no plan, and
   the usage endpoint did not return a `go` object on the observed profile.
   Avoid a false "Plus" badge.
6. **Zen naming drift.** Public docs now say Console; older text says Zen.
   Provider ids are `opencode` and `opencode-go`.
7. **Anthropic OAuth gap.** No Claude subscription OAuth method was present in
   v2.4.2; only API keys. Re-probe after each CLI upgrade.
8. **Custom provider vs integration shadowing.** A custom provider's `apiKey`
   may override an integration credential for the same model prefix. Show the
   two surfaces separately and do not let "Use" imply the config key changed.
9. **Concurrency.** `auth switch` is global. A plugin that switches accounts
   while turns are running can change the account under an in-flight session.
   Serialize writers or avoid switching during active turns.
10. **Database ACL.** The credential DB is plaintext and was writable by a
    sandbox group on this host. Account UI work should not broaden access to it.
