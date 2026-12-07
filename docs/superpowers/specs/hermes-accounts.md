# Hermes provider accounts — research

Date: 2026-12-06
Status: Research / design input for the account-linking slice
Scope: how Hermes Agent stores, lists, links, removes and rotates provider accounts,
and what the DSH plugin should expose.

Probed install: Hermes Agent **v0.23.6 (2026.9.24)**, Windows, install
`%LOCALAPPDATA%\hermes\hermes-agent`, default home `%LOCALAPPDATA%\hermes`.
Read-only probes used a temporary `HERMES_HOME` with fake API keys; no credential
from the real home was read or printed.

## Executive summary

| Question | Answer |
|---|---|
| Multiple accounts for one provider? | **Yes**, through the credential pool (`auth.json` → `credential_pool.<provider>[]`). Multiple API keys and, for some OAuth providers, multiple logins. |
| Labels | User label (`--label`), else an email from the OAuth JWT, else the env-var name (`ANTHROPIC_API_KEY`) or `<provider>-oauth-N`. Every row also has a stable 6-hex `id`, a 1-based index and a `priority`. |
| List | `hermes auth list [provider]` — human text, no `--json`. Structured JSON exists only through the dashboard/RPC `model.options` payload (`usage.accounts`) and the dashboard `GET /api/credentials/pool`. |
| Add | `hermes auth add <provider> --type oauth` (browser/device-code) or `--type api-key --api-key …` (or the masked prompt). |
| Remove one | `hermes auth remove <provider> <index\|id\|label>`; other rows are untouched. Env-sourced rows also clear their variable from Hermes `.env` and suppress the source. |
| Supported providers | All built-in registry providers + `openrouter` + provider-plugin rows. Includes Codex, Anthropic/Claude, OpenCode Zen/Go, Nous Portal, and dozens of API-key providers. **No OpenCode “Plus” product** is modelled. |
| Session pin | **No per-command account pin in core.** A session keeps the credential it resolved until it is benched; rotation is automatic. `auth priority` reorders globally. |
| Load balancing | **Yes**: `fill_first` (default), `round_robin`, `least_used`, `random` via `credential_pool_strategies`. |
| “Active” account | There is **no persisted active account**. `auth list`’s `←` is `pool.peek()`: the current in-process selection, else the first healthy row. A fresh process reports “next up”, not “active”. |

## 1. Account model

### 1.1 Credential pools, not “profiles of an account”

Hermes keeps a **credential pool per provider**. A pool is an ordered list of
`PooledCredential` rows stored in `auth.json`:

```json
{
  "version": 1,
  "active_provider": "nous",
  "credential_pool": {
    "anthropic": [
      {
        "id": "8f03ee",
        "label": "work-seat",
        "auth_type": "api_key",
        "priority": 0,
        "source": "manual",
        "access_token": "…",
        "last_status": null,
        "request_count": 0
      }
    ]
  },
  "suppressed_sources": {}
}
```

Rows carry a stable `id` (six hex chars generated on add), a display `label`, an
`auth_type` (`api_key` / `oauth`), a `priority`, a `source`, credentials, and
health/usage counters. The `source` explains where the credential came from and
therefore what removal does (see §3.3).

A pool exists only for providers with at least one row. Providers with no rows
are absent from `auth list`; a picker may still show them as unauthenticated
when it is explicitly built with `include_unconfigured`.

### 1.2 Labels and identifiers

| Thing | Shape | Notes |
|---|---|---|
| Label | free text | `--label "work seat"` is allowed and may contain spaces. |
| Default OAuth label | email from the JWT (`email`, `preferred_username`, `upn`) | `label_from_token()` in `agent/credential_pool.py`. |
| OAuth fallback label | `<provider>-oauth-N`, e.g. `openai-codex-oauth-2` | Used when the token carries no email claim. |
| API-key label | env-var name (`OPENROUTER_API_KEY`) for env-seeded rows; `api-key-N` for CLI-added rows without `--label`; `key #N` for dashboard-added rows; user label if supplied | Pass `--label` from the UI so rows are recognisable. |
| `id` | 6 lowercase hex chars, e.g. `8f03ee` | **Preferred target for scripts/UI**; stable across reorders. |
| Index | 1-based position in `auth list` | Changes when priority changes. Use for display only. |
| `priority` | 0-based | Order under `fill_first`; renumbered by `auth priority`. |

There is no automatic `codex 1`, `codex 2` naming. If the user wants
recognisable rows, the add flow should ask for a label (e.g. “Personal Max”,
“Work seat”, the account email).

### 1.3 One account vs. many

- **API-key providers** (`anthropic`, `openrouter`, `deepseek`, `opencode-zen`,
  `opencode-go`, …) accept any number of independent keys. Numbered env
  siblings (`OPENROUTER_API_KEY_2`, `…_3`) are auto-discovered as separate rows.
- **Codex** accepts multiple logins, but only **different OpenAI accounts**
  rotate independently. Two logins of the same account share one token family;
  OpenAI revokes the older grant. Hermes warns at add time and the UI should
  surface that warning prominently.
- **Anthropic** accepts multiple API keys and multiple Hermes-owned OAuth
  logins (`source: manual:hermes_pkce`, shown as `hermes_pkce`), plus one
  borrowed Claude Code row (`claude_code`). Anthropic’s OAuth path needs a Claude
  **Max** plan with extra usage credits; **Pro cannot use it**.
- **Nous Portal** is a **singleton** OAuth account per profile. `auth add nous`
  re-authenticates/replaces the `device_code` row rather than appending an
  independent account; independent Nous rows cannot be refreshed. Multiple Nous
  accounts means multiple Hermes profiles (or homes), not one pool.
- **Provider-plugin logins** (e.g. the official Claude Subscription DirectSDK
  plugin) can pool one row per login; the plugin decides what a row means.

### 1.4 Profiles and account scope

Hermes profiles are independent homes. Account rows live in the **active
profile’s** `auth.json`.

- CLI: `hermes -p <profile> auth list`
- Default profile on Windows: `%LOCALAPPDATA%\hermes\auth.json`
- Named profile: `%LOCALAPPDATA%\hermes\profiles\<name>\auth.json`
- POSIX: `~/.hermes/auth.json` and `~/.hermes/profiles/<name>/auth.json`

Subtlety: `read_credential_pool()` lets a named profile fall back to the root
profile’s rows **for API-key providers** when the profile has zero rows for that
provider. Agent-CLI plugin logins (`auth_type: external_process`) are strictly
per-profile and never fall back. For an unambiguous account list, scope every
command to the profile the user selected.

## 2. Listing accounts

### 2.1 CLI: `hermes auth list [provider]`

This is the canonical, secret-free view. It works piped/non-TTY, takes an
optional provider filter, and exits 0 for a provider with no rows (it simply
prints nothing).

```text
$ hermes auth list
anthropic (2 credentials):
  #1  work-seat            api_key id=8f03ee priority=0 manual ←
  #2  ANTHROPIC_API_KEY    api_key id=4bb9c1 priority=1 env:ANTHROPIC_API_KEY

opencode-go (1 credentials):
  #1  OPENCODE_GO_API_KEY  api_key id=fc87d9 priority=0 env:OPENCODE_GO_API_KEY ←

opencode-zen (1 credentials):
  #1  OPENCODE_ZEN_API_KEY api_key id=751ec3 priority=0 env:OPENCODE_ZEN_API_KEY ←
```

Observed grammar (v0.23.6):

```text
<provider> (<N> credentials):
  #<index>  <label padded to 20> <auth_type padded to 7> id=<id> priority=<p> <source><status> <marker>
```

- `<marker>` is `←` (U+2190) for the next-up row, otherwise blank.
- `<status>` is empty for healthy rows; otherwise it is free text such as
  `rate-limited usage_limit (429) (42m 3s left)`,
  `auth failed … (re-auth may be required)`, or
  `signed out invalid_grant (left rotation; sign in again)`.
- `<source>` is `manual`, `env:VAR`, `config:…`, `claude_code`, `device_code`,
  `hermes_pkce` (the `manual:` prefix is hidden), etc.
- Labels may contain spaces, so **do not split on whitespace**. Anchor parsing
  on ` id=`, ` priority=` and the trailing marker; treat everything between
  the auth type and `id=` as the padded label.
- Lines beginning `note:` are notice text, not rows. When external-login
  adoption is off, one explanatory line and a blank line are also printed.
- Output is UTF-8 with `←`; on Windows the stream may arrive as UTF-8 bytes in a
  console code page. Read bytes and decode UTF-8 explicitly.

There is **no `--json` flag** on `auth list` in core. Do not assume one.

Provider filter:

```bash
hermes auth list anthropic
hermes -p work auth list openai-codex
```

Unknown filter: prints nothing, exit 0 (observed). Do not treat silence as an
error; it means “no rows for that id”.

### 2.2 CLI: `hermes auth status <provider>`

Provider-level login status, not per-account:

```text
$ hermes auth status anthropic
anthropic: logged in
  auth_type: api_key
  api_base_url: https://api.anthropic.com

$ hermes auth status openai-codex
openai-codex: logged out (No Codex credentials stored. Run `hermes auth add openai-codex --type oauth` to authenticate.)
```

For API-key providers, `logged_in` means “a key resolves”, not “the provider
accepted it”. Unknown providers print `<id>: logged out`, exit 0.

### 2.3 Structured options

There is no core RPC that lists credential rows for management. Two structured
read paths exist and are useful for usage/state chips:

1. **`model.options` RPC / `GET /api/model/options`** returns provider rows.
   For a provider with **2+ pool entries** it attaches:

   ```json
   {
     "usage": {
       "accounts": [
         {
           "id": "<account-identity>",
           "label": "work-seat",
           "windows": [{"label": "5h", "used_percent": 42.0, "resets_at": "…", "scope": "account"}],
           "state": "ready | limited | unknown | unavailable",
           "resets_at": "…"
         }
       ]
     }
   }
   ```

   This is deduped by account identity (two Codex credentials of one account
   collapse into one row) and omits `auth_type`, `source`, `priority` and the
   entry index. It is a display/usage feed, not a management API. The REST twin
   is authenticated and profile-scoped; the RPC method is available on the
   Hermes gateway/TUI socket.

2. **Dashboard REST `GET /api/credentials/pool?profile=<name>`** returns a
   redacted, management-shaped list:

   ```json
   {
     "providers": [
       {
         "provider": "anthropic",
         "entries": [
           {
             "index": 1,
             "id": "8f03ee",
             "label": "work-seat",
             "auth_type": "api_key",
             "source": "manual",
             "priority": 0,
             "last_status": null,
             "request_count": 12,
             "token_preview": "sk-ant…abcd",
             "has_refresh": false
           }
         ]
       }
     ]
   }
   ```

   `token_preview` is redacted, but it is still a credential-derived value:
   do not display or log it. The dashboard API supports adding **API keys only**
   (`POST /api/credentials/pool {provider, api_key, label?}`) and deleting by
   1-based index (`DELETE /api/credentials/pool/{provider}/{index}`); OAuth
   login stays CLI-only. It requires an authenticated dashboard/serve process.

### 2.4 Config file (read-only fallback)

Reading `auth.json` directly gives the most faithful structured rows:

- Useful fields: `id`, `label`, `auth_type`, `priority`, `source`,
  `last_status`, `request_count`, `expires_at`, `base_url`.
- **Never** forward `access_token`, `refresh_token`, `agent_key`, or the whole
  object to a renderer, log, state store or telemetry.
- `auth.json` writes are atomic (temp file + rename) and guarded by a cross-
  process lock (`auth.lock`), so a reader sees a complete file. Still retry
  once on a parse error (an editor/tool may be replacing it).
- The file may not exist before the first login; treat that as an empty pool.
- Third-party community plugins treat direct `auth.json` access as forbidden and
  use Hermes’s public read accessor instead. A separate DSH plugin cannot import
  Hermes’s Python accessor; if it reads the file, it must enforce the allowlist
  itself.

## 3. Adding and removing accounts

### 3.1 Add

```bash
# OAuth (browser / device code)
hermes auth add anthropic --type oauth
hermes auth add openai-codex --type oauth
hermes auth add openai-codex --browser          # Codex: localhost:1455 PKCE, falls back to device code
hermes auth add nous --type oauth

# API key (non-interactive)
hermes auth add anthropic --type api-key --api-key sk-ant-… --label "work seat"
hermes auth add opencode-zen --type api-key --api-key sk-… --label "Zen"

# Other options
--priority N          # place first/last under fill_first
--no-browser          # print the device-code URL/code instead of opening a browser
--force-consent       # issue a fresh refresh token
--timeout S
--insecure / --ca-bundle PATH
```

If `--type` is omitted, OAuth is the default for `anthropic`, `nous`,
`openai-codex`, `xai-oauth`, `qwen-oauth`, `minimax-oauth`; every other provider
defaults to API key (`openrouter` is deliberately API-key-first).

Output:

```text
Added anthropic credential #3: "work-seat"
```

Adding a credential is also a deliberate “re-engage” signal: it lifts any
past suppression for that provider’s sources, so a key removed earlier can seed
again.

Adding by OAuth is **interactive**. `--api-key` is the only non-interactive
secret path in core. Piping a key to stdin did **not** work in the Windows probe
(the command waited for a masked prompt); plan on a PTY or `--api-key`.

Codex specifics:

- Default is device code. `--browser` uses authorization-code + PKCE on
  `http://localhost:1455/auth/callback`; it falls back to device code when the
  port is busy. Global config: `auth.codex_login_flow: browser`.
- Hermes may import `~/.codex/auth.json` (borrowed login) when
  `auth.adopt_external_logins` is on (default true). This is a repair/import
  path, not a way to add an independent account. Better: give Hermes its own
  login and turn adoption off when the Codex CLI is used alongside it, because
  single-use refresh tokens make two holders fight.
- Same-account logins warn on stderr and add no quota. The warning names the
  sibling credential and the repair command.

Anthropic specifics:

- The OAuth path routes as Claude Code and only works on a **Max** plan with
  extra usage credits; Pro cannot use it. API keys are billed per token.
- `claude_code`/borrowed rows are read from `~/.claude/.credentials.json` (or
  Keychain) only when adoption is on; they disappear from `auth list` when it is
  off.

Nous specifics:

- One Portal login per profile. `auth upgrade` is the “sign in with Nous,
  keeping your connectors” flow; `auth add nous --type oauth` is the direct
  login/import flow.
- The anonymous free tier is not a credential and is not listed as an account.

### 3.2 Target resolution

`auth remove`, `auth priority`, `auth reset` and `auth refresh` accept:

1. an exact entry `id`;
2. a pure-digit **1-based index** (a digit target is *always* an index, never a
   label — a credential labelled “2” must be addressed by id);
3. a unique exact label (case-insensitive).

Ambiguous labels are rejected with “Use the numeric index or entry id instead”.
For UI/automation, address by **id**; indices shift after priority changes.

### 3.3 Remove one without touching the others

```bash
hermes auth remove anthropic 8f03ee
hermes auth remove anthropic work-seat
hermes auth remove anthropic 2
```

Output:

```text
Removed anthropic credential #3 (ANTHROPIC_API_KEY_2)
Suppressed env:ANTHROPIC_API_KEY_2 — it will not be re-seeded even if the variable is re-exported later.
```

Removal is source-aware:

| Source | What removal does | What it does not do |
|---|---|---|
| `manual` (added via CLI/dashboard) | Deletes the row. | Nothing external; safe and local. |
| `env:VAR` | Deletes the variable from Hermes’s `.env` (if present) **and suppresses** the source. | Does not unset a shell/systemd/launchd export; it prints a hint and suppresses the row anyway. |
| `manual:hermes_pkce` (Anthropic OAuth) | Deletes the Hermes-owned `~/.hermes/.anthropic_oauth.json` and the row. | Does not touch Claude Code’s files. |
| `claude_code` (borrowed) | Suppresses the source only. | Never deletes `~/.claude/.credentials.json`. |
| `device_code` (Codex/Nous/xAI/MiniMax) | Clears the provider block in `auth.json` and suppresses re-seeding; Codex also suppresses the canonical `device_code` key. | Keeps the sibling CLI’s own file (`~/.codex/auth.json`) intact. |
| `config:` / custom | Suppresses the source and reports it. | Does not rewrite the endpoint config. |

**UI warning requirement:** an “env” row is not just a pool row. Removing it
edits the user’s `.env`. Say so before confirming; offer “suppress only” only if
a future Hermes command exposes it (core does not today).

`auth logout <provider>` is different: it clears the provider’s whole credential
set and resets active-provider state. Do not use it for per-account removal.
`auth disconnect` is the provider-plugin “revoke access” path and accepts
`--sub <account>` for plugins that implement it; built-in providers refuse
targeted `logout --sub` and direct the user to `auth remove`.

### 3.4 Reorder, reset, refresh

```bash
hermes auth priority anthropic work-seat 0     # move to front under fill_first
hermes auth priority openai-codex 1 99         # demote without removing
hermes auth reset anthropic                    # clear all cooldowns
hermes auth reset anthropic work-seat          # clear one
hermes auth refresh anthropic work-seat        # refresh an OAuth row, clear cooldown
```

Observed priority behaviour (Anthropic):

```text
Set anthropic credential "ANTHROPIC_API_KEY" to priority 1 (#2 in `hermes auth list anthropic`)
note: requested priority 0; effective priority is 1 because anthropic keeps manually added credentials ahead of seeded ones.
```

General rules:

- Priority is 0-based; out-of-range clamps to the pool’s ends.
- `auth priority` renumbers the other rows and persists the new order.
- Anthropic keeps manually added credentials ahead of seeded ones; the command
  reports the effective position when the rule overrides the request.
- `round_robin` / `least_used` / `random` may override priority for selection.
- Priority does **not** rebind credentials held by a running session.
- `auth refresh` only works for refreshable OAuth rows (and only the Nous
  `device_code` singleton for Nous). It proves the grant is alive, not that the
  provider quota is back.

### 3.5 Exit codes and failure copy (observed)

| Command | Case | Exit | Output |
|---|---|---|---|
| `auth list <unknown>` | no rows | 0 | empty |
| `auth status <unknown>` | unknown provider | 0 | `<id>: logged out` |
| `auth add <unknown>` | unknown provider | 1 | `Unknown provider 'bogus'. Did you mean nous? Run hermes auth …` |
| `auth remove anthropic nope` | no match | 1 | `No credential matching "nope". Provider: anthropic.` |
| `auth remove` on a valid target | success | 0 | `Removed …` + cleanup lines |
| `auth priority` clamped | success | 0 | effective priority + stderr note |

The plugin should show the CLI’s stderr verbatim (after redaction) rather than
replacing it with a generic message; Hermes’s copy includes the repair command.

## 4. Supported providers

### 4.1 The requested families

| Family | Hermes provider id(s) | Auth | Multiple accounts? | Notes |
|---|---|---|---|---|
| ChatGPT / Codex | `openai-codex` | OAuth external | **Yes, distinct OpenAI accounts only** | Device code default; `--browser` PKCE on `localhost:1455`; same-account logins revoke each other. |
| Claude / Anthropic | `anthropic` | API key + OAuth | **Yes** | API keys (`ANTHROPIC_API_KEY`, `ANTHROPIC_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`), Hermes PKCE OAuth (`hermes_pkce`), borrowed Claude Code (`claude_code`). OAuth needs Max + extra credits; Pro unsupported. |
| OpenCode plans | `opencode-zen`, `opencode-go` | API key | **Yes** (independent keys) | Zen = pay-as-you-go; Go = $10/month subscription. Hermes models **no “Plus” plan**; only these two relays exist. |
| Nous Research | `nous` | OAuth device code | **One per profile** | Nous Portal covers 300+ models; singleton pool entry; multiple accounts via profiles/homes, not one pool. Free tier is not listed as an account. |

### 4.2 Everything else

`PROVIDER_REGISTRY` holds 30+ built-in rows, and provider plugins add more.
Notable pool-capable API-key families:

`openai-api`, `openrouter` (special-cased, absent from the registry),
`xai` / `xai-oauth`, `google`/`gemini` (plugin), `copilot` (plugin),
`commandcode` / `commandcode-anthropic` (plugin), `deepseek`, `zai`,
`kimi-coding`, `kimi-coding-cn`, `alibaba`, `alibaba-coding-plan`, `minimax`,
`minimax-cn`, `minimax-oauth`, `nvidia`, `huggingface`, `ai-gateway`,
`kilocode`, `xiaomi`, `tencent-tokenhub`, `tencent-tokenplan`, `ollama-cloud`,
`stepfun`, `arcee`, `gmi`, `actual`, `lmstudio`, `bedrock`, `vertex`,
`azure-foundry`, `router`, `nebius-token-factory`, custom `providers.<name>`
endpoints, and more.

For the first UI slice, expose a curated shortlist (Codex, Anthropic, Nous,
OpenRouter, OpenCode Zen, OpenCode Go) plus “More providers…” backed by
`hermes model`/the full registry. Do not hard-code the registry in the plugin;
it changes with Hermes and plugins.

Provider display names come from `PROVIDER_REGISTRY[id].name`:
`OpenAI Codex`, `Anthropic`, `Nous Portal`, `OpenCode Zen`, `OpenCode Go`,
`OpenRouter` (special-cased), etc.

## 5. Plugin display design

### 5.1 Data model

One row per pooled credential, grouped by provider:

```ts
type HermesAccount = {
  providerId: string        // 'openai-codex'
  providerLabel: string     // 'OpenAI Codex'
  id: string                // stable 6-hex entry id
  index: number             // 1-based, display only
  label: string             // user label / email / env-var name
  authType: 'api_key' | 'oauth' | string
  source: string            // 'manual' | 'env:VAR' | 'claude_code' | 'device_code' | ...
  priority: number
  nextUp: boolean           // from the `←` marker / peek()
  status: 'ready' | 'limited' | 'signed_out' | 'unknown'
  statusDetail?: string     // 'rate-limited, resets in 42m' / 'sign in again'
  usage?: { state: string; windows: unknown[]; resetsAt?: string }
}
```

`nextUp` is the only “active” signal the CLI provides. Label it **“Next up”**
(or “Next for new sessions”), not “Active” or “Selected”. Explain in a tooltip
that a running conversation may keep a different credential until it rotates.

### 5.2 Layout

```text
Provider accounts                    Profile: default ▾          [+ Add account]

OpenAI Codex                                                fill first
  ● Personal Max          OAuth · device code       Next up    ⋯
  ○ Work seat             OAuth · device code       Ready      ⋯
  + Add OpenAI Codex account

Anthropic                                                   fill first
  ● work-seat             API key · manual           Next up    ⋯
  ○ ANTHROPIC_API_KEY     API key · env              Ready      ⋯
  + Add Anthropic account
```

Row anatomy:

- Leading status dot: ready / limited (amber) / signed out (red) / unknown (gray).
- Primary: `label` (truncate with a tooltip; labels may contain spaces/email).
- Secondary: auth type + source badge. Map `env:` to “Environment”,
  `manual` to “Saved”, `claude_code` to “Claude Code”, `device_code` to “Sign-in”.
- Trailing: “Next up” pill on the `←` row; status chip (“42m left”, “Sign in
  again”); overflow menu.
- Never show `token_preview` or any token fragment.
- Do not show the 6-hex id as primary text; put it in details/copy action.

Provider header:

- Display name + account count.
- Rotation strategy if known (`fill first` default). Strategy is read from
  `config.yaml` (`credential_pool_strategies.<provider>`) or set through the
  `hermes auth` wizard; there is no `auth strategy` subcommand.
- “+ Add” action.
- If zero rows: “Not linked” + Add, and show `auth status` state
  (`logged out` / “API key configured”).

Profile selector:

- Accounts are profile-scoped. Show the active profile name and offer the
  profile list (`hermes profile list`). Switching profiles refreshes the list.
- If the same provider has rows in both the profile and the root, the profile
  wins per provider (for API keys); avoid presenting root rows as if they were
  local. A small “inherited from default” badge is acceptable only if the
  implementation actually distinguishes it (via `auth.json` path/read logic);
  otherwise omit the distinction and scope strictly to the chosen profile.

### 5.3 Actions

| Action | Invocation | UI notes |
|---|---|---|
| Refresh list | `hermes [-p P] auth list` | Cache 10–30 s; always refresh after a mutation. |
| Add OAuth | `hermes [-p P] auth add <provider> --type oauth [--browser] [--no-browser] [--label L]` | Interactive; needs PTY. Show device-code URL/code, or let the browser open. Timeout 5–10 min; cancel kills the child. |
| Add API key | `hermes [-p P] auth add <provider> --type api-key [--label L]` through a PTY masked prompt | Preferred: never pass the key in argv. Fallback `--api-key` with strict redaction. |
| Remove | `hermes [-p P] auth remove <provider> <id>` | Confirm; source-specific warning (§3.3). Re-list after. |
| Move to front | `hermes [-p P] auth priority <provider> <id> 0` | Honest label: “Move to front (next session)”; not a per-session pin. |
| Reset cooldown | `hermes [-p P] auth reset <provider> [id]` | Safe, non-destructive; useful when a row is benched. |
| Refresh sign-in | `hermes [-p P] auth refresh <provider> <id>` | OAuth only; error copy if not refreshable. |
| Full manager | `hermes auth` (interactive wizard) | “Open in Hermes” escape hatch for strategy, unfamiliar providers, edge cases. |

Confirmations:

- Remove: always confirm; show label, provider, source, and the effect.
- Move to front: no confirmation, but explain it applies to new sessions and
  may be overridden by a non-`fill_first` strategy.
- Add OAuth: no confirmation; the provider’s own consent screen is the gate.

### 5.4 Empty and error states

- No accounts at all: “No provider accounts linked” + Add + “Open Hermes
  setup”.
- Provider logged out: show the CLI’s exact reason and the repair command
  (`hermes auth add <provider> --type oauth`), not a generic “error”.
- Unknown/unsupported provider: server-side allowlist; do not let the renderer
  pass arbitrary provider strings into a shell.
- Malformed `auth list` output after a Hermes upgrade: fall back to “Open in
  Hermes” and log a redacted diagnostic; never silently show zero accounts.
- Concurrent CLI activity: the list may change between actions; act by `id` and
  re-list on “no matching credential” (the row may have been removed in another
  window).

## 6. Sessions, rotation, pinning

### 6.1 Resolution and rotation

- The pool is consulted at **runtime provider resolution**, not per message.
  A chat keeps the credential it started on until that credential is benched.
- On `429`/`402`/`401` the pool rotates. Usage-limit/rejected-plan 429s rotate
  immediately; generic 429s retry once, then rotate. A dead OAuth grant
  (`invalid_grant`, revoked, reused refresh token) leaves rotation and is
  reported once with the re-login command.
- New sessions and the next gateway start follow the current order; a live
  session checks at the start of each turn whether a benched credential is back
  and can move back when its window reopens.
- Rotation resets the provider-side prompt cache (the new account has no cached
  prefix). This is a real cost on long conversations; the UI should not present
  rotation as free.
- Delegated subagents share the parent’s pool with per-task leases; this is
  internal and not user-configurable from the CLI.

### 6.2 Strategies

`config.yaml`:

```yaml
credential_pool_strategies:
  openrouter: round_robin
  anthropic: least_used
```

| Strategy | Behaviour |
|---|---|
| `fill_first` (default) | Use the first healthy row by `priority` until it is exhausted. |
| `round_robin` | Cycle after each selection. |
| `least_used` | Pick the lowest `request_count`. |
| `random` | Random among healthy rows. |

`request_count` increments on every successful selection; peeks/status reads do
not. Counts are in memory until the next pool write.

Set strategy through the `hermes auth` wizard (“Set rotation strategy”) or by
editing `config.yaml`. There is no `hermes auth strategy` command. The plugin
can display the value read-only and link to the wizard; do not hand-edit
`config.yaml` from the renderer.

### 6.3 Can a command pin an account?

**No — not in core.** There is no `--account`, `--credential` or
`--credential-id` on `hermes chat`/`hermes -q`, and no per-session pool binding
exposed to users.

What exists:

- `hermes auth priority <provider> <target> 0` — reorders the provider’s pool
  globally. Running sessions keep their credential; only new sessions (and
  future resolutions) follow the order. Under `round_robin`/`least_used`/
  `random`, priority may not decide the next pick at all.
- Profiles — the only hard isolation. A profile whose pool contains only the
  desired account (or that account first under `fill_first`) gives deterministic
  behaviour for new sessions in that profile.
- The community `credential-pool-switcher` plugin (not installed by default)
  adds `/switch`, a CLI command and a desktop chip that move a pooled account to
  the front through `move_entry`. It is an optional third-party surface, not
  core, and still changes global order rather than binding one command.
- `acquire_lease(credential_id=…)` exists for internal delegation/leasing; it is
  not a user-facing pin.

**Product implication:** do not ship a per-command “Use this account” control.
Offer “Move to front (next session)” and, where true isolation is required,
“Use a dedicated profile”. If the bridge later needs deterministic account
selection, the clean upstream request is a session-scoped credential pin
(`--credential-id` / RPC), not a DSH-side hack.

### 6.4 Load balancing

Yes. Every new runtime resolution selects from the pool under the configured
strategy, so concurrent sessions, one-shot runs, cron jobs and child agents can
spread across accounts (`round_robin`, `least_used`). `fill_first` deliberately
does not: it drains the first seat before moving on. For interactive coding,
`fill_first` is the recommended default because every switch starts with a cold
prompt cache.

## 7. Security

### 7.1 Where credentials live

| Store | Path (default Windows / POSIX) | Contents |
|---|---|---|
| Hermes auth store | `%LOCALAPPDATA%\hermes\auth.json` / `~/.hermes/auth.json` | `credential_pool` rows (tokens/keys for manual and Hermes-owned OAuth), provider state, suppressions. Mode `0600`, parent `0700`, atomic writes, `auth.lock`. |
| Profile auth store | `%LOCALAPPDATA%\hermes\profiles\<name>\auth.json` / `~/.hermes/profiles/<name>/auth.json` | Same, per profile. |
| Hermes env file | `%LOCALAPPDATA%\hermes\.env` / `~/.hermes/.env` | API keys referenced by `env:` rows and provider configuration. |
| Anthropic Hermes OAuth | `<home>/.anthropic_oauth.json` | Hermes-owned PKCE token pair. |
| Borrowed Codex CLI | `~/.codex/auth.json` | Codex CLI login; read/refreshed only when adoption is on. |
| Borrowed Claude Code | `~/.claude/.credentials.json` (or Keychain) | Claude Code login; read/refreshed only when adoption is on. |
| Shared Nous grant | `<hermes-root>/shared/nous_auth.json` | Shared Nous OAuth grant used for profile imports. |

### 7.2 What must never be logged or displayed

- `access_token`, `refresh_token`, `agent_key`, `api_key`, any `Authorization`
  header, cookie, or device-code secret.
- The raw `auth.json`, `.env`, `.anthropic_oauth.json`, `~/.codex/auth.json`,
  `~/.claude/.credentials.json`, or `shared/nous_auth.json`.
- Command lines containing `--api-key <value>`. `--api-key` is visible in the
  OS process list and often in shell history; DSH must redact it from command
  cards, transcripts, crash reports and diagnostics.
- `token_preview` from the dashboard API. It is redacted but still
  credential-derived; do not render it by default.
- Provider error bodies that may echo a key fragment. Hermes redacts pool
  errors; the plugin must apply its own redaction (`sk-`, `sk-ant-`, `Bearer`,
  JWT-shaped strings, `api_key=`) before persisting or showing a diagnostic.

`hermes auth list` is safe to display: it prints labels, auth types, ids,
priorities, source names and status text, never secrets.

### 7.3 Adding a key safely

Preferred order:

1. **PTY masked prompt**: run `hermes auth add <provider> --type api-key
   [--label L]` through the existing terminal/PTY seam, wait for the masked
   prompt, type the key, press Enter. The key never appears in argv, the
   transcript, or the process list.
2. **CLI `--api-key`**: only if a PTY cannot be used. Treat the value as
   radioactive: build the argv in memory, redact it from every log/preview,
   and never persist the command. The OS process list is still exposed while
   the child runs.
3. **Dashboard REST `POST /api/credentials/pool`**: use only against an
   authenticated local dashboard; send over loopback/TLS, never log the body.

Never write `auth.json` or `.env` directly. Let the CLI perform its locking,
permission tightening, source suppression and mode checks.

### 7.4 OAuth safety

- Show the device-code URL and code exactly as the CLI prints them; do not
  capture or store tokens from the browser.
- Prefer `--no-browser` when DSH cannot open a browser; let the user complete
  the flow and poll the CLI process.
- Do not pass `--insecure` from the UI by default; it is a diagnostic escape
  hatch, not a setting.
- The OAuth consent screen is the authorization gate. Do not add a second
  “approve” that implies DSH is granting access.
- Borrowed CLI logins are single-use rotating refresh tokens. Do not copy them
  between profiles or tools; a copied token revokes the original holder.

### 7.5 Reading `auth.json` (if used)

- Open read-only; never write, rename or lock it.
- Parse to a strict allowlist; drop everything else before the object leaves the
  reader.
- Fail closed on permission/parse errors: show “Cannot read Hermes accounts”
  rather than an empty list.
- Do not cache the raw file; cache only the projected rows.
- Do not include the file in support bundles, telemetry, or crash reports.
- On Windows, ACLs matter more than mode bits; do not claim “0600” in UI copy.
  The CLI enforces its own permissions on write.

## 8. Recommended plugin implementation

1. **Read**: `hermes [-p <profile>] auth list` (bytes → UTF-8) and parse blocks
   defensively. Optionally merge `GET /api/model/options` (or the `model.options`
   RPC) to attach `usage.accounts` state/windows; match by label/id where
   possible and treat unmatched usage rows as advisory.
2. **Cache**: 10–30 s TTL, keyed by profile; force refresh after every
   mutation and after an OAuth flow completes. Do not poll faster than the CLI
   can spawn.
3. **Mutate**: spawn the CLI through the existing PTY/command runner. Use ids,
   not indices. OAuth flows get a long timeout and a cancel path; cancel kills
   the child and its descendants.
4. **Never** synthesize account rows from config/`.env` yourself; the pool is
   the source of truth (env rows are seeded into it). This avoids showing a
   stale key that Hermes has suppressed.
5. **Provider allowlist**: keep the curated shortlist in the plugin, but accept
   any provider id returned by `auth list` and pass it to CLI commands. Escape
   arguments; do not interpolate into a shell string.
6. **Errors**: map exit 1 + stderr to the UI; redact before storing. If `auth
   list` output cannot be parsed, keep the last good snapshot and show a
   “Hermes output changed” banner with an “Open in Hermes” action.
7. **Upstream ask**: request `hermes auth list --json` (and a stable schema) from
   Hermes. That removes the text parser and the direct-file question. Until
   then, isolate parsing in one module with fixture tests for every status form
   (`ready`, `rate-limited … left`, `auth failed … re-auth`, `signed out …`).

### 8.1 Suggested acceptance tests

Use a temp `HERMES_HOME` and fake keys; never real OAuth in CI.

- Empty home → empty state, no crash.
- Two `ANTHROPIC_API_KEY` / `_2` env rows → two rows, correct labels, `←` on
  the first, priorities 0/1.
- `auth add anthropic --type api-key --api-key fake --label work-seat` → third
  row, manual ahead of env rows.
- `auth remove anthropic <id>` → only that row disappears; others unchanged;
  env-source warning path is shown when applicable.
- `auth priority anthropic <id> 0` → order updates; running-session caveat is
  present in the UI copy.
- Codex `--browser` help text and same-account warning are surfaced.
- Nous singleton: a second add re-authenticates rather than creating a second
  row (assert one `device_code` row).
- Profile switch: `hermes -p work auth list` scopes the rows; no root rows are
  shown as local.
- Redaction: a fake key in stderr/argv never reaches the transcript, logs, or
  support bundle.

## 9. Concerns / open questions

1. **No machine-readable list.** `auth list` is human text; parsing is brittle
   across versions and labels may contain spaces. The clean fix is an upstream
   `--json` flag. Direct `auth.json` reads are structured but expose secrets and
   require a strict allowlist.
2. **No per-command pin.** “Use this account for this command” cannot be
   implemented faithfully. Only global reorder or a dedicated profile is real.
   The UI must not imply otherwise.
3. **“Active” is a lie.** `←` is a transient peek, not a persisted choice. Use
   “Next up”.
4. **Remove has side effects beyond the pool.** Env rows edit `.env` and
   suppress the source; OAuth rows may delete Hermes-owned token files. Confirm
   with source-specific copy.
5. **`--api-key` argv exposure.** PTY masked prompt is the only safe
   non-interactive add path in the current CLI.
6. **Nous is singleton per profile.** A “two Nous accounts” UI needs profiles,
   not a pool of two rows.
7. **No OpenCode Plus.** Only Zen and Go are modelled; do not invent a third
   plan.
8. **Same-account Codex logins self-destruct.** Surface the warning and avoid
   encouraging duplicate logins of one account.
9. **Profiles are easy to confuse with accounts.** Account rows are per profile;
   a root API-key fallback can make a profile look like it has a local account.
   Scope strictly to the selected profile.

## Appendix A — Exact probe transcripts

Environment: Hermes v0.23.6, Windows, `HERMES_HOME` pointed at a fresh temp dir,
fake keys `ANTHROPIC_API_KEY`, `ANTHROPIC_API_KEY_2`, `OPENCODE_ZEN_API_KEY`,
`OPENCODE_GO_API_KEY`.

```text
$ hermes auth list
anthropic (2 credentials):
  #1  ANTHROPIC_API_KEY    api_key id=4bb9c1 priority=0 env:ANTHROPIC_API_KEY ←
  #2  ANTHROPIC_API_KEY_2  api_key id=1832f0 priority=1 env:ANTHROPIC_API_KEY_2

opencode-go (1 credentials):
  #1  OPENCODE_GO_API_KEY  api_key id=fc87d9 priority=0 env:OPENCODE_GO_API_KEY ←

opencode-zen (1 credentials):
  #1  OPENCODE_ZEN_API_KEY api_key id=751ec3 priority=0 env:OPENCODE_ZEN_API_KEY ←
```

```text
$ hermes auth add anthropic --type api-key --api-key sk-ant-api03-manual-fake --label work-seat
Added anthropic credential #3: "work-seat"

$ hermes auth list anthropic
anthropic (3 credentials):
  #1  work-seat            api_key id=8f03ee priority=0 manual ←
  #2  ANTHROPIC_API_KEY    api_key id=4bb9c1 priority=1 env:ANTHROPIC_API_KEY
  #3  ANTHROPIC_API_KEY_2  api_key id=1832f0 priority=2 env:ANTHROPIC_API_KEY_2
```

```text
$ hermes auth remove anthropic ANTHROPIC_API_KEY_2
Removed anthropic credential #3 (ANTHROPIC_API_KEY_2)
Suppressed env:ANTHROPIC_API_KEY_2 — it will not be re-seeded even if the variable is re-exported later.

$ hermes auth list anthropic
anthropic (2 credentials):
  #1  work-seat            api_key id=8f03ee priority=0 manual ←
  #2  ANTHROPIC_API_KEY    api_key id=4bb9c1 priority=1 env:ANTHROPIC_API_KEY
```

```text
$ hermes auth priority anthropic ANTHROPIC_API_KEY 0
Set anthropic credential "ANTHROPIC_API_KEY" to priority 1 (#2 in `hermes auth list anthropic`)
note: requested priority 0; effective priority is 1 because anthropic keeps manually added credentials ahead of seeded ones.
```

```text
$ hermes auth status anthropic
anthropic: logged in
  auth_type: api_key
  api_base_url: https://api.anthropic.com

$ hermes auth status openai-codex
openai-codex: logged out (No Codex credentials stored. Run `hermes auth add openai-codex --type oauth` to authenticate.)
```

```text
$ hermes auth add bogus --type api-key --api-key x
Unknown provider 'bogus'. Did you mean nous? Run `hermes auth` to see the provider list, or `hermes model` to pick one interactively.
# exit 1

$ hermes auth remove anthropic nope
No credential matching "nope". Provider: anthropic.
# exit 1

$ hermes auth list bogus
# exit 0, no output
```

Piping a key to `hermes auth add` without `--api-key` did not complete on
Windows in this probe; the command waited for its masked prompt. Use a PTY.

## Appendix B — Command reference

```bash
hermes auth                                  # interactive pool manager wizard
hermes auth list [provider]                  # list pools (human text)
hermes auth add <provider> [--type oauth|api-key] [--label L] [--priority N]
                              [--api-key K] [--browser] [--no-browser]
                              [--force-consent] [--timeout S] [--insecure]
                              [--ca-bundle PATH]
hermes auth remove <provider> <index|id|label>
hermes auth priority <provider> <target> <n>
hermes auth reset <provider> [target]
hermes auth refresh <provider> [target]
hermes auth status <provider>
hermes auth logout <provider>                 # whole provider, not one row
hermes auth disconnect <provider> [--sub S]   # provider-plugin revoke path
hermes auth upgrade                           # Nous sign-in, keep connectors
hermes -p <profile> auth …                    # profile-scoped
```

REST (authenticated dashboard/serve):

```text
GET    /api/credentials/pool?profile=<name>
POST   /api/credentials/pool            {provider, api_key, label?}
DELETE /api/credentials/pool/{provider}/{index}    # 1-based
GET    /api/model/options?profile=<name>           # provider rows + usage.accounts
```
