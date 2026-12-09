# dsh-llm-cli

**Use OpenCode, Grok Build, OpenAI Codex, OMP, and Hermes Agent as model routes in DeepSeek Harness.**
The plugin runs each CLI on the Harness host, streams replies into your session,
and adds a dashboard for token usage, reported costs, and available quotas.

[![CI](https://github.com/Mans230/dsh-llm-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/Mans230/dsh-llm-cli/actions/workflows/ci.yml)
[![Node.js 20.11+](https://img.shields.io/badge/Node.js-20.11%2B-brightgreen)](package.json)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Quick start](#quick-start) · [Model routes](#model-routes) · [Provider links and sign-out](#provider-links-and-sign-out) · [Usage dashboard](#usage-dashboard) · [Configuration](#configuration) · [Access and updates](#access-and-updates) · [Troubleshooting](#troubleshooting) · [Development](#development)

## Quick start

You need an existing [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
profile and **Node.js 20.11 or later**. Use a Web-enabled profile to get the
embedded dashboard. CLI binaries and credentials belong to the account running
Harness, so if Harness runs in a VM, set up the CLIs there.

1. From the Harness profile directory (for example, `~/.dsh/profiles/<name>`),
   install the bundle as an npm dependency. This Git URL requires Git on the host.

   ```sh
   npm install "git+https://github.com/Mans230/dsh-llm-cli.git"
   ```

2. Add `dsh-llm-cli` to `dsh.profile.bundles` in the profile's `package.json`.
   Keep the profile's existing bundles. A typical Web profile includes:

   ```json
   {
     "dsh": {
       "profile": {
         "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-llm-cli"]
       }
     }
   }
   ```

3. Restart the Harness profile. Pick an OpenCode, Grok, Codex, OMP, or Hermes model in
   the model picker. Open **Settings → LLM usage** to see the dashboard, or find
   the same panel under **Plugins → Grok + Codex + OpenCode + OMP + Hermes (CLI)**.

By default, the first turn or sign-in request can install a missing default
CLI. For explicit setup, use the sign-in and sign-out buttons beside each
provider's status, or open **Host management**. A browser on the Harness host
always can manage CLIs; a signed-in Harness owner can do the same remotely
(the dashboard token also works), while installing a binary still requires the
host. It can install a CLI, start device sign-in, check status, cancel a
pending sign-in, or sign out. Existing CLI logins are reused. The plugin provides
`provider_signin` and `provider_signin_status` tools for authorized Harness
calls, too.

See [Mounting this plugin](MOUNT-EXAMPLE.md) for linking a local checkout or
loading the host entry directly. Direct loading provides the model routes and
standalone dashboard; the bundle manifest is required for the embedded panel.

## Model routes

| Route | CLI | How a turn runs |
| --- | --- | --- |
| `opencode` | OpenCode CLI | Runs `opencode run` with JSON output. Free OpenCode models can run without an account; other models use their configured credentials. |
| `grok` | Grok Build CLI | Uses streaming JSON for text turns and ACP for image input. Sign in with `grok login --device-auth`. |
| `codex` | OpenAI Codex CLI | Uses `codex app-server` over stdio by default. Sign in with `codex login --device-auth`. |
| `omp` | omp CLI | Runs `omp -p --mode json` with the prompt on stdin. The picker reads omp's published chat catalog, so model IDs are omp selectors such as `openai-codex/gpt-6.1-sol`. Sign in with `omp login openai-codex-device`, or override `providers.omp.loginArgs` for another upstream provider. |
| `hermes` | Hermes Agent CLI | Runs `hermes chat --query-file … --format stream-json --oneshot`. The picker reads the configured `model.default`; pin `providers.hermes.models` to offer more. Sign in with `hermes auth add openai-codex --type oauth --no-browser`, or override `providers.hermes.loginArgs` for another provider. |

The selected CLI handles authentication, inference, and its own agent loop.
Harness supplies the session workspace and, by default, its system and developer
instructions. The plugin forwards text deltas as they arrive. Harness tools can
be requested through a model-dependent JSON relay: Harness applies its usual
permissions and returns the correlated results on the next turn. The relay
doesn't forward MCP connections directly.

- **Model controls:** Where supported, the model picker exposes reasoning
  options, Hermes' documented `--reasoning` levels, and Codex Standard/Fast
  speed. **Default** preserves the CLI's settings. Keep model IDs exactly as
  the CLI accepts them.
- **Context limits:** The dashboard distinguishes the provider's published
  context from the effective Harness context. Explicit per-model configuration
  takes precedence over discovered limits.
- **Image input:** With a vision-capable model, attach PNG, JPEG, WebP, or GIF
  files up to 20 MiB each; OpenCode's `--file` transport accepts 10 MiB.
  OpenCode accepts one image per request; Hermes takes none through its gateway
  chat path (use its TUI or Desktop app for images); OMP accepts five; Grok
  and Codex accept up to eight. The plugin removes its temporary attachment
  files after the turn.
- **Codex sandbox:** Defaults to `read-only`. A profile may request
  `workspace-write`; Codex's host policy still applies.
- **Hermes approvals:** Runs are headless, so an interactive approval prompt
  cannot be answered. Configure Hermes' own approval policy for the tools you
  need, or set `providers.hermes.yolo: true` only for a host where you accept
  auto-approved commands.

### Slash-command menus

Each enabled route registers its CLI's slash-command menu on the agent that
selects the route. Protocol and headless commands run today. Full-screen TUI
commands require a Harness terminal screen API; the installed alpha.2–alpha.4
packages expose sanitized viewport text only, so those commands stay
catalog-only with an actionable error instead of disappearing from the menu.

- An injected generic `commandPty` runner (without `tui: true`) is not a TUI
  runner. Affected commands degrade per-command to catalog-only; the provider
  and its other commands stay available.
- Injected `commandPty`/`commandTerminalType` runners are caller-owned. A runner
  that spawns a PTY must close it itself or use the bridge's
  `ownTerminalSession`/`closeTerminalSession` ownership hooks. Opaque runners
  that ignore teardown can leak a PTY at plugin disposal.
- Bridge-created runners use a provider-bound terminal facade and close every
  PTY they spawn during agent, provider, or plugin teardown.

**OpenCode private server:** a managed host can start a lazy private
`opencode serve` per profile/cwd, enabled by `opencodeServerAutoStart` (default
`true`). Configured server handles are borrowed unless
`opencodeServerOwned: true`; hosts and tests can inject an
`opencodeServerManagerFactory`. No server starts during plugin apply. Without an
injected handle the default manager starts one lazily on catalog load or command;
set `opencodeServerAutoStart: false` to keep OpenCode catalog-only.

### Subagents

Each enabled route also registers a Harness subagent provider under its route
name and adds one `cli_subagent` delegation tool. The child runs the same CLI
binary in the parent session's workspace with a fresh CLI session. It receives
only the task text — not this conversation, Harness tools, or the parent's
model — and returns its final answer.

The plugin registers `opencode`, `grok`, `omp`, and `hermes`. Codex delegates
through the host's `codex` provider (loaded by the Harness base bundle, which
owns that name) and does not start its own. An existing provider with the same
name wins.

Set `subagents: false` to register neither the providers nor the tool. The
optional `providers.<id>.subagentModel` key chooses the model a delegated child
uses; otherwise the route's `defaultModel`, its first discovered model, or its
live `listModels` result is used.

## Provider links and sign-out

Each CLI signs in and out with its own command; the plugin starts that command
and reports the result. On top of the native login, a CLI's account surface
lists provider links:

- **Codex plan** and **Claude plan** are offered by default where the CLI
  supports them. A CLI only shows links it can actually perform, so Codex and
  Grok stay limited to their own native account.
- **Hermes** adds **Nous Portal**; **OpenCode** adds **OpenCode Go / Go Plus**
  as one account link (the plan is an account-side property).
- **OpenCode**, **OMP**, and **Hermes** work with no provider link, using free
  or configured models. Their status reads "No provider linked — free/configured
  models", never "Signed out".
- Live quota is shown per linked provider. A failed or unavailable quota read
  leaves the link in place with a note instead of hiding it.

**Sign out** removes only the credential for the link you choose. It never
touches another link's credential, and it does not delete local sessions or
configuration.

Provider links and their live quota are managed in **Host management** on the
embedded plugin page. The standalone `/llm-cli/usage` view keeps the route-level
status and sign-in controls but does not duplicate the per-link management card.

## Usage dashboard

Open **LLM usage** inside Harness or visit `/llm-cli/usage` on the same server
for the standalone view. `/llm-cli/usage.json` supplies the underlying data.

- Filter by CLI, then search or drill down into individual models.
- Select **5h, 7h, 24h, 7d, 30d, 90d, or All time**. Short-range charts use
  hourly buckets when the source supports them; longer ranges use daily UTC
  buckets. **Limits & budgets** retains each quota or billing period.
- Inspect token mix, activity, reported costs, model limits, and the latest
  retained Harness turns. **Refresh** rereads the CLI sources instead of using
  cached usage.

### What the numbers mean

**This Harness** shows the turns recorded in the plugin's usage ledger. The
ledger stores usage and turn metadata without prompt or reply text.
**CLI-recorded** shows each CLI's own accounting on that host, which may include
the same turns plus sessions started elsewhere. The two views can overlap, so
don't add them together.

| CLI | Usage source | Coverage and limits |
| --- | --- | --- |
| OpenCode | Cached `opencode stats --json --all --models --cost` | Reports model totals and daily activity. Short ranges use whole-day data and label that scope. Exact hourly or per-model token history isn't available. |
| Grok | Session `usage.json` files under `~/.grok/sessions` | Reports tokens and cost by session and model. Date attribution follows session activity. A weekly premium gauge uses a configured value or an available local snapshot. |
| Codex | `token_count` events under `~/.codex/sessions` | Attributes token deltas to the model active at each event. Rollouts missing timestamps are labeled as session approximations. Quota is read from the signed-in CLI, with recorded snapshots as a fallback. Cost isn't reported. |
| OMP | Session JSONL files under `~/.omp/agent/sessions` plus `omp usage --json` | Attributes each assistant request to its model and exact timestamp, including subagent transcripts. Provider quota windows are reported per account. Harness turns use `--no-session`, so they stay in the plugin ledger instead of polluting omp's session picker. |
| Hermes | `hermes insights --days N` plus `hermes usage --json` | Reports whole-day token and estimated-cost totals from Hermes' session store, including sessions started outside Harness. Account rate-limit windows are reported from the configured upstream provider. Per-day, per-model, per-request and cache-read history isn't exposed. |

A dash means the source didn't report a value. Optional budgets are
operator-defined targets. Codex's reported 5-hour and weekly quota windows
are separate from the dashboard's usage filters.

## Configuration

The bundle has defaults. Override them in the profile's `cordis.patch.yml`
using the `llm-cli` entry. Omitting a route preserves its default configuration.
Use `false` to disable it or `models` to pin the picker to a known list.

```yaml
- id: llm-cli
  name: dsh-llm-cli
  config:
    autoInstall: true
    timeoutMs: 180000
    subagents: true
    providers:
      opencode:
        models:
          - opencode/deepseek-v4.1-flash-free
      grok: false
      codex:
        sandbox: read-only
      omp:
        models:
          - openai-codex/gpt-6.1-sol
      hermes:
        models:
          - anthropic/claude-sonnet-4.6
        # provider: anthropic      # pass --provider for an unambiguous route
        # yolo: false              # keep approvals fail-closed (the default)
    plan:
      opencode:
        monthlyBudgetTokens: 100000000
        resetDay: 1
```

Substitute model IDs from your own CLI catalogs if these examples aren't
available to you.

| Setting | What it controls |
| --- | --- |
| `cwd`, `providers.<id>.cwd` | Fallback workspace for calls without a Harness session. Session turns use the session's directory. |
| `providers.<id>.{bin,defaultModel,displayName,contextWindow}` | Overrides for the CLI command, default model, route label, and context limit. |
| `providers.<id>.models` | Model IDs or objects with `id`, `name`, `contextWindow`, and `maxOutputTokens`. Optional fields may be omitted. |
| `providers.opencode.{contextWindowCap,preserveFreeContext}` | OpenCode's default cap is 500,000 tokens. Published smaller limits are retained, and qualifying `*-free` models with at least one million tokens keep their native context by default. |
| `timeoutMs`, `autoInstall`, `cliInstallDir`, `installTimeoutMs` | Per-turn timeout and CLI installer settings. Managed binaries default to `~/.dsh/clis`. |
| `providers.<id>.installCommand` | Replace automatic installation with a reviewed command (`bin`, `args`, `binPath`). Hermes' vendor installer is fetched at install time; pin it here if the host requires reviewed installers. |
| `providers.hermes.installSha256` | Mandatory for every automatic Hermes install: the downloaded installer must match this 64-character SHA-256 hex digest before it runs. Without it the install is refused with instructions to set the digest or run the vendor installer manually. |
| `providers.hermes.configPath` | Optional path to Hermes' `config.yaml`. The picker reads `model.default` and `model.provider` from it directly (default: `$HERMES_HOME/config.yaml`, then `%LOCALAPPDATA%\hermes\config.yaml`, `~/.hermes/config.yaml`, and `$XDG_CONFIG_HOME/hermes/config.yaml`) and falls back to `hermes config get` only when the file is absent or unreadable. |
| `includeSystemPrompt`, `toolBridge` | Set either to `false` to stop forwarding instructions or disable the JSON tool relay, respectively. |
| `usageFile`, `grokUsageDir`, `codexUsageDir`, `ompUsageDir`, `opencodeStats.args` | Overrides for the ledger and CLI usage sources. The ledger defaults to `~/.dsh/llm-cli-usage.json`; `ompUsageDir` defaults to `~/.omp/agent/sessions`. |
| `sessionDir`, `sessionMapFile` | OMP's shared CLI-session storage. Each DSH session gets `<sessionDir>/omp/<dsh-session-id>/`; `sessionDir` defaults to `~/.dsh/llm-cli-sessions`. `sessionMapFile` stores the DSH-to-OMP id map and replay watermark, defaulting to `~/.dsh/llm-cli-sessions.json`. Both are created private to the host user (`0700` directories, `0600` map). |
| `providers.omp.{loginArgs,statusArgs,quotaArgs,modelInfoArgs}` | omp's sign-in provider, status probe, `omp usage --json` caller, and catalog command. The defaults use `openai-codex-device`, `models --json`, `usage --json`, and `models --json`. |
| `providers.hermes.{loginArgs,statusArgs,quotaArgs,insightsArgs}` | Hermes' sign-in provider, `hermes status` probe, account-window caller, and insights command. Defaults use `auth add openai-codex --type oauth --no-browser`, `status --full`, `usage --json`, and `insights --days N`. |
| `providers.hermes.profile` | Optional Hermes profile name. When set, every Hermes command runs with `-p <profile>`, so status, model discovery, sign-in and chat read the same credential store; the picker also reads `profiles/<name>/config.yaml` for that profile's `model.default`/`model.provider`. Use this when the signed-in account lives in a named profile rather than the default `$HERMES_HOME`. |
| `providers.hermes.{provider,yolo,reasoningLevels,maxTurns}` | Pass `--provider` for the run, opt into auto-approved commands, restrict the reasoning levels offered in the picker, or cap tool-calling turns. Never passes `--run-budget` (the Hermes gateway rejects it); instead set `agent.run_budget_seconds` in Hermes' config.yaml (90% of the route timeout) so one-shot runs finish before the harness discards a timed-out turn. The gateway also rejects `--image`, so this route takes no attachments; use the Hermes TUI or Desktop app for image turns. |
| `codexModelsCache`, `providers.codex.appServer`, `providers.codex.liveQuota` | Override the Codex model catalog path, use legacy `exec --json`, or disable live quota reads. The default binary search prefers the Codex app install (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`), then the npm vendor copy, `~/.codex/bin/codex.exe`, and finally `codex` on `PATH`. |
| `plan.opencode`, `plan.grok`, `plan.omp` | Optional budget gauges using `monthlyBudgetUsd`, `monthlyBudgetTokens`, and `resetDay` (1–28). `plan.grok.weeklyPremium` can supply a manual quota snapshot. |
| `dashboardToken` | Legacy dashboard access when the host doesn't provide owner-session authentication. Use a token of at least 16 characters. |
| `autoUpdate`, `updateIntervalMs`, `updateSource`, `updateInstall` | Optional scheduled version checks or updates. Scheduling is off by default. |

Read-only report probes (`hermes insights`, `hermes usage --json`) and the sign-in `status` probe run with a filtered environment instead of the harness's full environment. They keep `PATH`, `PATHEXT`, `SystemRoot`, `ComSpec`, `TEMP`/`TMP`, `HOME`/`USERPROFILE`, the Windows config roots (`LOCALAPPDATA`, `APPDATA`), `XDG_CONFIG_HOME`/`XDG_DATA_HOME`, and Hermes' own `HERMES_HOME`/`HERMES_CONFIG`/`HERMES_CONFIG_DIR`/`HERMES_PROFILE`. Other variables, including API keys, are not visible to those short-lived children.

## Access and updates

An authenticated **Harness owner** can open the dashboard and use **Check for
updates** remotely. The remote version check returns version information without
the host's install path or action token. Direct loopback access is also
supported; forwarded requests count as remote. Older hosts can use a configured
dashboard token for usage reads. On HTTPS, enter it in the embedded **LLM usage**
panel to keep it out of the URL.

CLI setup and **Update now** require direct access from the host and a host
action token. A version check compares the installed package version with the
configured update source, which defaults to this repository's `main`. Commits
that keep the same version won't trigger an update notification. To pick up
those commits in a Git-backed npm install, install the Git dependency at the
desired commit from the profile directory. **Restart the profile** after
updating so it loads the new package.

| Endpoint | Purpose |
| --- | --- |
| `GET /llm-cli/usage` and `GET /llm-cli/usage.json` | Read the dashboard or its JSON data. Use `?days=7` or `?hours=5` to select a trailing window, and `force=1` to refresh the sources. |
| `GET /llm-cli/update.json` | Read the version check. Use `?force=1` to refresh it. |
| `GET /llm-cli/setup.json` | Read CLI setup status directly from the host. |
| `POST /llm-cli/setup` and `POST /llm-cli/update` | Run a host-only setup action or apply a plugin update. |

### Behind nginx

For each Harness profile served by nginx, configure Harness's `--public-url`
with the HTTPS URL users open and `--trusted-host` with that URL's hostname
(include a non-default port if used). Proxy the Harness UI, WebSocket upgrades,
and `/llm-cli/` requests to the same profile. Preserve the original `Host`,
the `X-Forwarded-*` headers, and the browser's cookies. Use the same origin
for the Harness UI and dashboard.

1. Sign in as the Harness owner at the proxied URL.
2. Open **Settings → LLM usage** or `/llm-cli/usage` on that same origin.
   When Harness passes the owner session to the plugin, no separate dashboard
   token is needed in any profile. Normal Harness sign-in still applies.

This was verified on Linux with nginx and Harness `0.2.3-alpha.2` in separate
Docker containers. In two fresh profiles, normal owner sign-in was enough
for both dashboard endpoints to return `200` without a `dashboardToken`.
Anonymous usage requests returned `401`, and remote setup and applying updates
still returned `403`.

Harness `0.2.1-rc.5` doesn't pass the owner session to plugin routes. In a
separate nginx test on Windows, that version returned the dashboard-token
`403` even with the latest plugin. Upgrade Harness as well, or configure
`dashboardToken` in each affected profile as a fallback.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Routes are present, but the embedded panel is missing | Confirm the plugin is installed and listed as a bundle in a Web-enabled profile. Restart the profile. A direct file mount only exposes the standalone dashboard. |
| A CLI is missing or signed out | Use the **Sign in** button beside the provider's status (or under **Host management**) on the Harness host, or run the CLI under the Harness process account. Complete any device sign-in and verify the status there. **Sign out** removes the credential the CLI stored. On Windows, an explicit `bin` can point to the CLI's actual executable if its shim can't be resolved. |
| A model doesn't appear or is rejected | Check the exact ID and available models in the installed CLI. A profile's pinned `models` list overrides discovery. |
| Remote usage or the version check returns `401` or `403` | Sign in as the Harness owner and confirm the plugin build supports remote version checks. Older hosts may need a dashboard token for usage reads. A remote owner with that token can also sign in or out; installing a CLI remains host-only. |
| The dashboard behind nginx says it needs a `dashboardToken` | See [Behind nginx](#behind-nginx). Check both the Harness and plugin versions; an older Harness can require the token even when the owner is signed in. |
| A chart is empty or a number looks different from the CLI | Compare the same source, model, and date range. Check the displayed scope and whether that CLI reports the metric. Refresh if you just ran a turn. |

Report reproducible problems in [GitHub Issues](https://github.com/Mans230/dsh-llm-cli/issues).
Include the Harness, plugin, Node.js, and CLI versions, whether you're using Web
or desktop, the steps to reproduce, and a sanitized profile or log excerpt.

## Development

```sh
npm ci --legacy-peer-deps
npm run build
npm test
npm run test:ui
```

Harness supplies the runtime peer packages. The dashboard is built with React,
Base UI, coss ui, Tailwind CSS, and Recharts. `npm run build` regenerates
`client.js` and `dist/`; packaging also runs the build. Running Harness loads the
generated assets directly.

| Path | Responsibility |
| --- | --- |
| [`index.js`](index.js) | Harness adapter, CLI execution and setup, usage aggregation, HTTP routes. |
| [`src/dashboard.tsx`](src/dashboard.tsx), [`src/usage-data.js`](src/usage-data.js) | Shared dashboard and data presentation. |
| [`src/host-client.js`](src/host-client.js), [`src/standalone.tsx`](src/standalone.tsx) | Harness panel and standalone entry points. |
| [`scripts/build.mjs`](scripts/build.mjs) | Builds the hosted bundle against Harness's React runtime and packages a separate React runtime for standalone. |
| [`test/`](test/) | Offline CLI fixtures, usage and route tests, and browser coverage for standalone and React 18/19 hosts. |

The browser suite uses installed Chrome by default. CI installs Playwright
Chromium and sets `DSH_BROWSER_CHANNEL=chromium`. See the
[CI workflow](.github/workflows/ci.yml), [release checklist](RELEASE-CHECK.md),
and [changelog](CHANGELOG.md).

## License

[MIT](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md)
