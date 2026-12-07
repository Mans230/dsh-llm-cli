# Provider Links Design

Date: 2026-12-06
Status: Design accepted; implementation lands in stacked PRs
Scope: linked provider accounts, sign-out, optional routes and live quota for
the `codex`, `grok`, `opencode`, `omp`, and `hermes` routes.

This document describes the intended final behaviour of provider links. It is
the documentation base of the project: the code that implements it arrives in
the stacked feature PRs listed at the end, so nothing here should be read as
already shipped.

Per-CLI research lives beside this file:

- [`codex-accounts.md`](codex-accounts.md)
- [`grok-accounts.md`](grok-accounts.md)
- [`opencode-accounts.md`](opencode-accounts.md)
- [`omp-accounts.md`](omp-accounts.md)
- [`hermes-accounts.md`](hermes-accounts.md)

## Intent

Every CLI route should expose more than a single "signed in" badge:

- Working **sign in** and **sign out**, each running that CLI's own command.
- **Provider links** on the CLI's own account surface, with the Codex plan and
  the Claude plan offered by default wherever the CLI supports them.
- Hermes additionally offers **Nous Portal**; OpenCode additionally offers
  **OpenCode Go / Go Plus**.
- OpenCode, OMP, and Hermes stay usable with **no provider sign-in**. A paid
  link must never make them look blocked.
- **Live quota** for every linked provider, shown next to the link.

The plugin keeps the CLI as the owner of its credentials. It links, unlinks,
reports status and reads quota through the CLI's own commands and protocols; it
never edits a credential store directly.

## What already exists on `main`

- One native sign-in command per CLI (`LOGIN`).
- `SignInManager` with `status`, `start`, and `signOut`, plus the
  `provider_signin` / `provider_signin_status` tools and the
  `/llm-cli/setup` actions `signin`, `signout`, `status`, and `cancel`.
- Host-management sign-in and sign-out controls.
- Sign-out adapters: `codex logout`, `grok logout`,
  `opencode auth logout <target> <credential>` (resolved from `auth list`),
  OMP's JSON-RPC `get_logout_accounts` + `logout`, and
  `hermes auth logout <provider>`.
- Route-level live quota probes: Codex `account/rateLimits/read`, OMP and
  Hermes `usage --json`, Grok's configured budget, and OpenCode stats.

What is missing is the **link** abstraction: a list of linkable plans per CLI,
each with its own status, sign-out, and quota.

## Link matrix

Only links the CLI can actually perform are shown. Codex and Grok hide Codex
and Claude links they cannot use.

| CLI | Free / optional | Native link | Codex plan | Claude plan | Other links |
| --- | --- | --- | --- | --- | --- |
| `codex` | no | `codex-plan`: `login --device-auth` / `logout` / `login status` | native | unsupported | — |
| `grok` | no | `grok-plan`: `login --device-auth` / `logout` / `models` | unsupported | unsupported | — |
| `opencode` | **yes** | `opencode-console`: `auth login opencode --method device --standalone` / `auth logout` | `openai` (`chatgpt-*` OAuth) | `anthropic` API key only (no Claude subscription OAuth) | `opencode-go` (Go / Go Plus / Teams) |
| `omp` | **yes** | `omp-default`: `login openai-codex-device` | `login openai-codex` | `login anthropic` | `grok` (`xai` / SuperGrok), `opencode-go`, OpenCode Zen |
| `hermes` | **yes** | `hermes-default`: `auth add openai-codex --type oauth --no-browser` | `auth add openai-codex` | `auth add anthropic --type oauth` | `nous` (Nous Portal), `openrouter`, `opencode` / `opencode-go` |

### Matrix rules

- Codex and Grok expose only their own native link; their CLIs have no account
  type for the other providers.
- OpenCode exposes **one** OpenCode Go / Go Plus link, because both plans use
  the same account login. The plan (Go, Go Plus, Teams) is an account-side
  property read from the usage endpoint when available.
- OpenCode's Claude entry is labelled **Claude (Anthropic API key)**, not
  "Claude plan", because the CLI exposes an Anthropic API key but no Claude
  subscription OAuth.
- The native link is the CLI's default login. Where a Codex-class subscription
  is supported (`opencode`, `omp`, `hermes`), the Codex plan is the default
  provider link; the CLI's own login stays available as the native link.

## Free and optional routes

`optional: true` applies to `opencode`, `omp`, and `hermes`. Those three must
run with no provider linked, using their free, local, or operator-configured
models.

- Status copy for an optional route with no link reads
  **"No provider linked — free/configured models"**, never "Signed out".
- The dashboard route status shows **"Free models need no sign-in"** for an
  optional route with no link.
- `codex` and `grok` remain required: with no credential they show the normal
  signed-out state and a sign-in action.

## Data contract

`LOGIN[cli]` gains `optional` and `links[]`:

```js
{
  optional: true,
  loginArgs, logout, logoutArgs, statusArgs, signedIn, signedInStdout, note,
  links: [{
    id: 'codex-plan',            // stable, URL-safe
    label: 'Codex plan',
    provider: 'openai-codex',    // CLI provider id used by status/logout
    kind: 'oauth' | 'api-key',
    loginArgs: [...],            // exact CLI argv for this link
    logout: fn | logoutArgs: [...],
    statusArgs: [...],
    signedIn: fn,
    note: '...',
    quota: 'codex' | 'anthropic' | 'nous' | 'opencode-go' | 'grok' | ...,
    default: true,               // shown first / used when no link is named
  }]
}
```

`routeFacts().links[]` returns per link:

```js
{
  id, label, provider, kind, optional, default,
  signedIn: true | false | null,
  note,
  quota: { source, checkedAt, limits: [{ id, label, usedPercent, resetsAt, windowMinutes, status }] } | null,
  error?: string
}
```

The CLI-level `signedIn` and `signInOptional` stay for compatibility. A CLI is
`signedIn` when any link is signed in, and `signInOptional` comes from
`LOGIN[cli].optional`.

## Sign in and linking

- `codex` / `grok`: the CLI's native login flags.
- `opencode`:
  - Codex plan: `auth login openai --method <chatgpt method>`.
  - Claude: `auth login anthropic` for a key; method discovery stays in the
    adapter.
  - OpenCode Go / Go Plus: `auth login opencode --method device` for the same
    account, or `auth login opencode-go` for a Go API key.
- `omp`: `omp login <provider>` for `openai-codex`, `anthropic`, `xai`, or
  `opencode-go`.
- `hermes`: `auth add <provider> --type oauth --no-browser` for `openai-codex`,
  `anthropic`, or `nous`, and `--type api-key` for key providers.

`provider_signin` and the setup `signin` action accept an optional `link` id;
omitting it signs in the CLI's default link.

## Sign out and unlinking

Sign-out removes only that link's credential, never another link's:

- `codex`: `logout` (single credential).
- `grok`: `logout` (single credential).
- `opencode`: `auth logout <target> <credential>`, filtered to the link's
  integration target(s). Resolve targets from `auth list`.
- `omp`: RPC `get_logout_accounts` + `logout`, filtered by the link provider.
- `hermes`: `auth logout <provider>`, plus `auth remove` for pooled rows of
  that same provider.

`provider_signout` and the setup `signout` action accept the same optional
`link` id. Unlinking a provider that is not signed in is a no-op with a clear
result, not an error.

## Status

- `codex`: `login status`.
- `grok`: `models`, with API-key variables removed for the probe.
- `opencode`: `auth list`, filtered by target. A link is signed in when its
  target has a stored credential.
- `omp`: RPC `get_logout_accounts` filtered by provider, falling back to
  `omp token <provider> --list`.
- `hermes`: `auth status <provider>`, falling back to `auth list <provider>`.

A failed probe marks that link `error`/unknown and leaves the other links
intact. Credential metadata (keys, tokens, masked prefixes) is never returned or
logged.

## Live quota

- `codex`: `account/rateLimits/read` (the existing `readLiveCodexLimits`).
- `claude`: `hermes usage --provider anthropic --json` or
  `omp usage --provider anthropic --json`.
- `nous`: `hermes usage --provider nous --json`.
- `openrouter`: `hermes usage --provider openrouter --json`.
- `opencode-go`: `GET https://opencode.ai/inference/go/v1/usage` with an
  OpenCode Go API key. The key is read from `opencode auth export` in memory
  only and is never logged. With no stored Go key the link reports
  "quota needs an OpenCode API key" instead of a fabricated number.
- `grok`: OMP `usage --json` for `xai` / SuperGrok when linked; otherwise the
  configured weekly budget.
- `omp`: `omp usage --json` filtered by provider.

Quota is cached per link for a short TTL. A failed probe must not blank the
link; it shows the last good value with its timestamp and an error note.

## UI

Each CLI gets a Host-management card:

- Header: CLI name, installed state, and a **Free — no sign-in required** badge
  when the route is `optional` and no link is signed in.
- Native actions: **Sign in**, **Sign out**, **Check status**, **Cancel**.
- Provider links list: label, status, **Link** / **Unlink**, live quota bars,
  reset times, and a note when quota is unavailable.
- Clicking the card expands or collapses the link list. Only explicit buttons
  run a command, so a card click never starts a sign-in.
- A `readOnly` link (for example OpenCode Go) shows its `manageNote` instead of
  Link/Unlink, and a `null` status probe reads "Status unknown", not "Not
  linked".
- A remote Harness owner sees the same safe actions. Installing a binary stays
  host-only.
- Link management and live quota stay in this Host-management card. The
  standalone usage page shows route-level status and sign-in and points at Host
  management rather than rendering a second, inert copy of the link controls.

## Rollout

The design ships in stacked PRs, each starting from a failing test and ending
with `node test/run.mjs`, `npm run build`, and `npm run test:ui` green:

1. `feat/provider-links-core` — link registry, `optional` for OMP/Hermes,
   `links[]` in route facts, `link`/`unlink` setup actions, Codex/Grok baseline
   links and quota.
2. `feat/provider-links-adapters` — Hermes Nous Portal, OpenCode Go/Go Plus and
   Claude API key and Codex plan, OMP Anthropic/Codex/Grok/OpenCode Go, with
   per-link status and sign-out filtering.
3. `feat/provider-links-quota` — Hermes/OMP usage adapters, the OpenCode Go
   usage endpoint, per-link normalization and caching.
4. `feat/provider-links-ui` — link/unlink controls, the free badge, and
   per-link quota in the dashboard.
5. `docs/provider-accounts` — this design plus the five account research docs,
   README, and CHANGELOG (this document's base).

Bases 2–4 branch from base 1. The documentation base is independent.

## Non-goals

- Changing how sessions route models.
- Creating new CLI credential stores or editing `auth.json` directly.
- Logging or rendering any token, API key, or raw credential.
- Auto-subscribing to paid plans.
- Making Codex or Grok link providers they cannot use.
