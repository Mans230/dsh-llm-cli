# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Provider links: each CLI signs in and out with its own commands, and its
  account surface lists the links it supports. Codex plan and Claude plan are
  the default links where supported; Hermes adds Nous Portal, and OpenCode adds
  OpenCode Go / Go Plus.
- Per-link sign-out that removes only the selected link's credential, never
  another link's.
- Optional provider routes: OpenCode, OMP, and Hermes run with no provider link
  and report "No provider linked — free/configured models" instead of "Signed
  out".
- Per-link live quota with a short cache. An unavailable probe keeps the link
  in place with a note rather than hiding it.
- The five CLI account research docs and the provider-links design doc under
  `docs/superpowers/specs/`.

### Changed

- README documents provider links and sign-out. The implementation lands in the
  stacked feature PRs that follow this documentation base.

## [0.8.7]

### Added

- Native `/` command bridge for the selected CLI: each route lists its own
  commands and runs them in the same working session, with safety
  classification, destructive-command confirmation, bounded output, and
  fail-closed unknown commands.
- OpenCode private-server lifecycle: lazy per-profile/cwd `opencode serve`,
  captured credentials, bounded startup with catalog fallback, and
  borrowed/owned handle options (`opencodeServerAutoStart`,
  `opencodeServerOwned`, `opencodeServerManagerFactory`).
- Read-only OMP model diagnosis tool that reports config/catalog mismatches
  without calling a model.

### Fixed

- Session maps reload across instances, so switching providers no longer
  erases OMP/Codex/CLI mappings for other routes.
- Command PTYs are owned by the bridge and closed on agent, provider, or
  plugin disposal; teardown is bounded even when a runner ignores abort.
- TUI-only commands are refused before any session, spawn, or mapping side
  effect when no TUI-aware runner is configured.
- OpenCode `/compact` reports real compaction failures instead of always
  reporting success.

### Changed

- Documented the TUI capability gate and injected-runner ownership. Full-screen
  TUI execution still requires a Harness terminal screen API; protocol and
  headless commands work today.

## [0.8.6]

### Changed

- Show the Sign in or Sign out action in place of the "Signed in" / "Signed out"
  status label, so each provider row leads with the action it offers.
- Let a signed-in Harness owner use those controls remotely without entering
  the separate dashboard token.

## [0.8.5]

### Added

- Sign in and sign out directly from the dashboard's provider status row and
  from Host management. Sign-in starts the CLI's own device flow; sign-out
  removes the stored credential through the CLI (`codex logout`,
  `grok logout`, `hermes auth logout`, `opencode auth logout` for each saved
  account, and omp's own RPC logout for its configured provider). A remote
  owner holding the dashboard token gets the same controls; installing a binary
  stays host-only.

## [0.8.4]

### Fixed

- Honor a Hermes profile on the route: `providers.hermes.profile` is passed to
  every Hermes command (`status`, model discovery, sign-in and `chat`), so a
  credential stored in a named profile is no longer reported as signed out. The
  picker also reads that profile's `profiles/<name>/config.yaml`.
- Prefer the Codex app's own install
  (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`) before the npm vendor
  copy, so the signed-in CLI is discovered without an explicit
  `providers.codex.bin` override.
- Start OMP sessions from OMP's own configured `modelRoles.default` (for
  example `openai-codex/gpt-6.1-sol`) and offer it first in the picker, instead
  of whichever provider sorts first in the catalog.
- Make the "Workspace access denied" guidance route-aware: OMP failures now name
  the selected provider and the configured default and suggest picking an
  authenticated provider or `omp login`, instead of OpenCode's credential
  commands.

## [0.8.3]

### Fixed

- Stop passing `--run-budget` to Hermes chat launches: the gateway chat path
  (hermes >= 0.23.6) rejects it as an unsupported option and every turn with a
  finite route timeout failed before reaching the agent. The wall-clock budget
  now lives in Hermes' own config as `agent.run_budget_seconds` (set it to 90%
  of the route timeout, e.g. 810 for the 15-minute default); `--max-turns`
  remains a supported launch option.
- Stop advertising Hermes image input: the same gateway chat path rejects
  `--image`, so the route has a zero image limit and fails fast instead of
  spawning a turn that exits 2. Image turns belong to the Hermes TUI/Desktop.

## [0.8.2]

### Fixed

- Keep the dashboard's sign-in and usage caches warm for five minutes. The page
  refreshes every 30 s, so the previous 30 s/60 s caches expired on alternating
  loads and re-spawned every CLI (Hermes alone was ~22 s after a cold start).
- List Hermes models from its own picker catalog (`cache/model_catalog.json`)
  for the configured provider, so the picker offers every curated model instead
  of only the configured default; the CLI listing remains the fallback when no
  catalog exists.

## [0.8.1]

### Fixed

- Attribute provider failures instead of blaming the harness: Hermes errors now
  name the pinned `model.provider` and give the `hermes auth add <provider>`
  command when its stored sign-in expired; an OpenCode "Workspace access denied"
  403 is classified as a rejected credential (upstream issue #58891) with the
  re-login steps, and no longer implies a paid plan is required.
- Label the real Hermes scope. `hermes insights --days N` sums a rolling
  window that ends now, so a 5-hour dashboard range reads a trailing 1×24h
  window; the report's `Period:` line is parsed into `from`/`to`, and
  `scopeDays`/`scopeLabel` label the real scope in the card, the dashboard
  scope note and the coverage warnings instead of the false "whole-day window".
- Keep a bounded `~$<0.0001` estimate a bound: it is exposed as
  `costUpperBoundUsd` with no finite `costUsd` and renders as `< $0.01`
  instead of posing as a measured `costUsd: 0.0001`.
- Surface `hermes usage --json`'s `unavailable_reason` when the document
  carries `windows: []`, so an unreadable quota no longer renders as "no
  limits" in the quota/plan area.
- Report zero Hermes turns: sessions no longer pose as turns until a real
  turn counter exists.
- Parse the `Models Used` rows (id, sessions, total tokens) so the Hermes
  model table is populated when the report lists models.
- Report a partially priced estimate as a lower bound: `Unknown:` and
  `Included:` session counts are parsed, `costPartial`/`costUnknownSessions`
  are exposed, and the card renders e.g. `= $0.58 · 6 unpriced`.
- Reconcile Hermes' total tokens: the difference above input + output becomes
  the cache slice (slices still sum to the total) and the reader no longer
  claims no cache counter exists.
### Changed

- Hermes read-only probes (`insights`, `usage --json`, sign-in `status`) now run
  with a filtered environment instead of the harness's full environment, so a
  report-only child cannot read unrelated secrets.
- The picker reads `model.default`/`model.provider` directly from Hermes'
  `config.yaml` and falls back to `hermes config get` only when the file is
  absent; the configured provider is forwarded to `hermes chat --provider`.
- `hermes insights` and `hermes usage --json` now run concurrently with independent
  failure isolation, and a quota failure is cached for the same TTL as a success.
- Hermes chat launches pass `--run-budget` at 90% of the finite route timeout and
  optionally `--max-turns`, so the CLI can finish before the harness times it out.

### Security

- Automatic Hermes installation now requires `providers.hermes.installSha256`;
  a missing digest is refused before download with instructions to set it or run
  the vendor installer manually. Redirect and size checks are unchanged.

## [0.8.0]

### Added

- Add the `hermes` CLI as a fifth model route. It streams
  `hermes chat --query-file … --format stream-json`, reads the configured
  `model.default` (pin `models` for more), forwards the documented reasoning
  levels, accepts one image, and reports `hermes insights` whole-day totals plus
  `hermes usage --json` account windows in the dashboard. Sign-in drives
  `hermes auth add openai-codex --type oauth`; a profile can override
  `loginArgs` for another provider.
- Add the `omp` CLI as a fourth model route. It reads omp's published chat
  catalog for selectors, context/output limits and thinking levels, streams
  print-mode JSON, accepts up to five image attachments, uses its stdin prompt
  path for long transcripts, and shows omp's session accounting and reported
  provider quota windows in the dashboard. Sign-in drives
  `omp login openai-codex-device`; a profile can override `loginArgs` for
  another upstream provider.
- Register every enabled CLI route as a Harness subagent provider and add the
  `cli_subagent` delegation tool. A delegated child runs the CLI in the parent
  workspace with a fresh session and returns only its final answer; a host
  provider with the same name takes precedence, and `subagents: false` opts out.

### Changed

- Send the CLI a delimited chat transcript and explicit next-message rules,
  including a separate opening-turn instruction, instead of a flat role log.
- Turn empty-turn, timeout, failed-start and sign-in fallbacks into actionable
  chat replies; empty turns now keep the CLI's own report and every route shares
  the same retry advice.

### Fixed

- Keep Grok's `max_tokens` stop reason, show a dash instead of `$0.00` when a
  session reports no cost, and recognize API-key/deployment-key sign-in.
- Pass Grok's reasoning effort inside `agent` mode and probe the POSIX
  `~/.grok/bin/grok` launcher.
- Retry a cold empty OpenCode model catalog instead of pinning every model to
  the harness default for the full cache TTL.
- Use OpenCode's catalog for model listing, so the picker and dashboard do not
  wait for a separate `opencode models` process.
- Keep only the route-supported recent images attached to a turn, so historical
  images can no longer fail every later OpenCode, Grok or Codex request.
- Read Hermes sign-in state from `hermes status --full`; the default summary has
  no per-provider ? rows, so a signed-in account read as signed out.
- Read sub-cent `~$<0.0001` Hermes estimates and show `< $0.01` instead of
  "no estimated cost" or a rounded `$0.00`.
- Launch interpreter-only `.cmd` shims through `cmd.exe`, so Hermes' command-file
  fallback keeps its inline launcher code.
- Hide an aggregate-only Hermes model from the dashboard model filter, label
  mixed cache coverage as partial, and label all-time empty usage as "this range".
- Clamp Hermes to one image and treat an explicit zero image limit as none.
- Show the provider-context column in the dashboard's published model limits.
- Cache Grok sessions and the Codex model catalog, evict one Codex rollout at
  the cache limit instead of clearing it, and start route probes in parallel.
- Honor an abort that races CLI process start, bound diagnostic output, and
  validate malformed CLI argument and model-list inputs.
- Count OpenCode reasoning as output and include reasoning and cache writes in
  its totals, so the dashboard, plans and ledger agree with `opencode stats`.
- Cover trailing OpenCode short ranges by requesting one extra calendar day, and
  enforce the CLI's 10 MiB attachment limit with a clear error.
- Attach the transcript alongside an image on long OpenCode turns, and stream
  OpenCode reasoning events (`--thinking`).
- Stop starting an OpenCode device sign-in for an empty turn on a free model.
- Refresh Grok usage and the Codex catalog even when a same-size file rewrite
  leaves the filesystem timestamp unchanged.
- Scope Grok cost availability to the displayed window and billing period.
- Count only new OMP continuation requests, preferring explicit fork markers
  when present.

## [0.7.2]

### Fixed

- Stream Grok's native `thought` events as reasoning in Harness before the
  answer text arrives.
- Let signed-in Harness owners check for plugin updates remotely, while
  keeping update installation host-only.
- Resolve the hosted JSX runtime and React DOM from Harness alongside React;
  cover React 18.3.1 and React 19 hosts in Chromium and CI.
- Keep Codex context-full markers out of measured usage, isolate approximate
  histories per rollout, and reconcile model/session details with each selected
  time window.

- Treat tunnel and proxy requests as remote so a loopback upstream socket
  cannot bypass dashboard authentication or expose setup/update action tokens.
- Refuse malformed dashboard cookies without throwing.
- Make daily Grok/Codex token stacks agree with native totals: cached input is
  separated from input and reasoning stays inside output.
- Refresh stale setup sign-in status from host snapshots, distinguish optional
  and unknown sign-in states, and wrap the toolbar on narrow screens.
- Correct the dashboard explanation of OpenCode model-limit discovery.

### Added

- Redesign both usage dashboards with shared coss ui/Base UI components,
  Recharts, responsive light/dark layouts, CLI and model drill-down, model
  search, metric selection, and 5h/7h/24h/7d/30d/90d/lifetime ranges.
- Add timestamped Codex usage deltas for accurate short-range and per-model
  history, with explicit session and whole-day scope notes for coarse sources.
- Bundle frontend assets locally and retain setup, sign-in, update actions,
  quota freshness, budgets, and an HTML fallback without a CDN dependency.

- Stream Codex replies through app-server delta notifications and read live
  account quota, with explicit recorded-file fallback when unavailable.

- Install missing CLIs on first use into a user-scoped managed directory, with
  concurrent-install deduplication, bounded installers and version verification.
- Add Web setup controls and host-only authenticated install/sign-in/status/
  cancel endpoints. Show real device instructions, poll for approval, reuse
  existing credentials, and select OpenCode Console's device-auth method.

- Read OpenCode's native model catalog, cap context at 500,000 without
  inflating smaller models, and preserve million-token free models and native
  output limits. Configured per-model limits retain precedence.
- Resolve session workspaces from the DSH session service; forward system
  instructions by default; allow Codex's workspace-write sandbox explicitly.
- Relay offered harness tool requests and correlated results using a validated
  JSON protocol. Send actual image attachments through Codex/OpenCode flags
  and Grok ACP stdin, with temporary-file cleanup and explicit failures.
- Display Codex quota observation times and stale status. Manual refresh
  invalidates caches and rereads CLI files, including quota-only rollouts;
  it does not claim to query live account quota.

- `providers.<id>.models` accepts an object entry (`{ id, name?, contextWindow?,
  maxOutputTokens? }`) beside the bare model id it already took. It exists for
  explicit model limits; previously OpenCode otherwise reported the
  200,000-token harness default. A configured entry wins over
  the route's `contextWindow` and over a CLI cache. The dashboard labels such a
  row `configured for this model`.

### Fixed

- Empty successful OpenCode auth output is no longer accepted as proof of login.
- Preserve longer ANSI-colored Codex device codes and collect codes printed
  after their URL. A nonzero login exit no longer becomes a started sign-in
  merely because its error output included a URL.

- Subtract cached input at the Codex stream boundary to match DSH's disjoint
  token counters, while preserving Codex rollout readers' native accounting.

- Failed or missing CLI authentication probes no longer report OpenCode as
  signed in merely because their output lacks a signed-out phrase.
- Codex model-list overrides preserve a custom `readModels` hook and honor
  `modelsCacheFile` even when the configured model filter is empty.
- Update status reports the effective source URL, including an `options.source`
  override, and a directly constructed update manager accepts default config.
- A CLI that emits partial text and then exits unsuccessfully or reports an
  error now fails the turn and records the reason, instead of recording success.
- Already-aborted requests do not launch a CLI; running cancellations record
  their own failed turn. Invalid or zero timeouts fall back to a positive bound.
- Completed device sign-ins release their pending entry without polling.
  Sign-ins can be cancelled explicitly and are closed when the plugin disposes.
- OpenCode stats refusals and JSON without token counters report unavailable
  usage with a reason instead of available usage containing fabricated zeroes.
- Plugin logs no longer include deployment paths or raw CLI/update diagnostics.

### Tests

- Pin Codex rollout fixture time to its asserted UTC dates so the usage suite
  remains deterministic across UTC midnight and future calendar dates.

- Add authentication-probe, Codex reader/cache override and update-source
  regressions; the audit runner now selects CI evidence for the current commit.
- Pin the update exports and additional manifest fields in the contract suite;
  exercise both client slot registrations, disposal and the summary view.
- Isolate the client suite from installed CLIs using local process fixtures.
- Add `test/_audit.mjs` for cache variants, scratch-copy mutation checks,
  concurrent ledger writers, HTTP, readers, real-host and fresh-clone probes.
  Its `real`, `real-sanity` and `clone` modes intentionally access host data or
  the network; ordinary `npm test` does not invoke them.

## [0.7.1]

### Removed

- **Fields the dashboard payload produced that nothing read:** `recentSessions`,
  `contextWindows`, `signInText`, `signInNote`, `subagents` and `streak`. Each
  was written into `/llm-cli/usage.json` and into the view the Web client
  renders, and neither half (nor any test) ever read one. `signInText` also
  captured CLI output on every route facts refresh for a field nobody used.
- **The `codexModelsCache` passthrough** in the normalized config. The key is
  still read from your config when building the Codex model reader; the copy
  placed on the normalized object had no reader.
- **Two palette entries** in the browser half (`grok`, `opencode`) that no chart
  colour lookup referenced.
- A tautological `assert(true, …)` at the end of the ledger suite, which could
  never fail and proved nothing.

### Fixed

- **The update button was offered where it could not work.** A remote dashboard
  reader gets the version check with the action token blanked, and `canApply`
  stays true, so "Update now" rendered and then silently did nothing. The button
  now requires the token, exactly like the server-rendered page already did.
- **A refused update was recorded as a result.** The browser half parsed the
  response body without checking the status, so a 403 from the token check (or
  any 5xx) became a "last run" entry instead of an error. It now rejects on a
  non-2xx response and shows `HTTP <status>`.
- **A turn-counting table was labelled "Steps".** Grok and Codex report turns,
  not agent steps; only OpenCode reports steps. The Web client's combined table
  now says "Turns / steps", and the server-rendered tables name the unit per
  route.
- **A finished turn rendered as bare `ok`** while a failed one was red, though
  the stylesheet already had an `.ok` rule with no markup to match. Both
  outcomes are marked now.

### Tests

- The browser half's React stub now keeps per-hook state and returns working
  setters, so a click can be driven: the update button's visibility and both
  update outcomes (refused and applied) are asserted, and each assertion was
  verified to fail against the pre-fix code.
- The dashboard suite records a successful and a failed turn and asserts the
  marked, escaped result cells and the per-route unit header.
- `resolveModel`'s assertion checks the metadata it returns instead of only that
  the result is an object.

## [0.7.0]

### Added

- **A check-for-updates button, and one-click update.** The plugin's page in the
  Web client, and the server-rendered dashboard, now show the installed version,
  the newest published one, and how this copy was installed. The button runs the
  command that suits that install: `npm install <the spec your profile already
  declares>` for a dependency, or `git pull --ff-only` for a checkout or a
  junction to one.
- `GET /llm-cli/update.json` and `POST /llm-cli/update`, both of which answer
  this machine only. The POST needs an action token that the page carries, so a
  cross-site form cannot trigger it.
- `autoUpdate` (`false`, `'check'` or `'apply'`), `updateIntervalMs`,
  `updateSource` and `updateInstall`. The default makes no network calls, so the
  version check happens only when you ask for it.
- `currentVersion` is exported, and an `UpdateManager` built directly falls back
  to the default source instead of requiring one.
- `test/update.test.mjs` covers version comparison, install detection, a real
  local `git pull` through the update path, and the npm command shape.

### Fixed

- **The npm shim is resolved correctly.** npm's own `.cmd` assigns its node and
  its script to variables before running them, which the previous pattern read as
  the target. It now picks the script the shim actually runs, which is what makes
  an install that ships only a shim reachable at all.
- **A POSIX-shaped PATH entry no longer defeats command lookup.** A harness
  launched from git-bash or WSL interop hands Node `/c/...` entries, which no
  native probe can join. Those entries are translated first.
- **A GitHub install that git cannot fetch is retried as a tarball.** npm
  resolves `github:owner/repo` over SSH, which fails without a key even for a
  public repository, and npm 11 rewrites an explicit `git+https` URL to ssh as
  well. The update path now tries the declared spec, then the https git URL, then
  `https://github.com/owner/repo/tarball/HEAD`, which needs no git and no
  credentials. The README recommends the https form directly.

## [0.6.0]

### Fixed

- **The dashboard is no longer readable from another machine by default.** It
  carries cost, model names and sign-in state, so a request that does not come
  from this host now gets `403` unless it presents `dashboardToken` as a query
  token, an `x-llm-cli-token` header, or the cookie the page sets from a query
  token. The comparison is timing-safe, a token under 16 characters is treated
  as unconfigured, and the refusal never echoes payload.
- **A device-code sign-in that nobody approves is closed.** The CLI used to wait
  for a human indefinitely. The manager now closes the window after
  `signInTtlMs` (default 10 minutes) and kills the process.
- **The dashboard no longer jumps to the top every 20 seconds.** The meta
  refresh is gone. An inline script saves the scroll position before reloading
  and restores it after, and `?refresh=off`, or the on-page link, stops the
  reload entirely.

### Added

- `dashboardToken` and `signInTtlMs` in the plugin config.
- `test/dashboard.test.mjs` covers the authorization matrix and the refresh
  behaviour, and the sign-in suite covers the TTL.

## [0.5.0]

### Fixed

- **A sub-day window no longer overstates OpenCode's precision.**
  `opencode stats --days` takes whole days, so a `5h` window was served one day
  of data under a five-hour label. The view carries `scopeDays` and both pages
  say the figure covers a day.
- **The token mix adds up to the headline.** Slices are built where each CLI's
  counting rule is known, so cache reads are subtracted from input for Grok and
  Codex and kept beside it for OpenCode. Reasoning is reported separately under
  the chart instead of being drawn as a slice that inflated the sum.
- **A Grok per-model row has a total.** The session file gives no per-model
  total, so the table's Total column read zero for every model.
- **Two profiles can share one `usageFile`.** Writes take an exclusive lock,
  merge with what is already on disk, and replace the file in one step. A turn
  that cannot take the lock stays pending and retries on the next one instead
  of replacing the file with its own view.
- **A Windows CLI installed only as a `.cmd` shim launches.** The shim is read
  and its real target is spawned, rather than the shim being handed to a shell.
  A bare command name is now resolved on `PATH` with `PATHEXT`, so a global
  install that ships only a shim is reachable at all.

### Added

- `scopeDays` and `mix` on every CLI usage view, and a per-entry `id` in the
  ledger so merged writes can be deduplicated.
- `resolveWindowsShim()` is exported, and the test suite covers the shim path,
  the merge, the scope note and the mix arithmetic.

## [0.4.0]

Each CLI is still read from its own source. This release makes the shape of
those views the same, states what each one can report, and stops printing a
zero for a figure the CLI never produced.

### Added

- `capabilities` on every CLI usage view, with `cost`, `rateLimits`, `perStep`
  and a `costReason`. A caller can tell "free" from "not reported".
- `costTurns` in the ledger totals, so the dashboard knows whether a route has
  ever reported a cost.
- `test/views.test.mjs` pins the per-CLI measurement rules and the
  dash-not-zero rule for both halves.

### Changed

- A turn on a route that reports usage per agent step now sums the steps.
  OpenCode reports one `step_finish` per step, and the adapter kept only the
  last one, so a multi-step turn under-reported tokens and cost.
- Unavailable figures render as a dash in the server-rendered page as well as
  the React page. Codex cost is a dash everywhere, because that CLI reports no
  cost at all.
- A window note for a CLI that could not answer keeps that CLI's own reason
  instead of replacing it with a window count.

### Fixed

- The window note could read `last 7.0000183 days`, because it recomputed the
  window from `Date.now()` instead of using the requested one.

## [0.3.1]

### Fixed

- **The test suite no longer writes into the live ledger.** `test/adapter.test.mjs`
  and `test/signin.test.mjs` mounted the plugin without a `usageFile`, so they
  recorded stub turns into `~/.dsh/llm-cli-usage.json`. Every suite now mounts
  through `test/_harness.mjs`, which always owns a scratch ledger.
- **OpenCode and Grok error events are surfaced.** Both CLIs report provider
  failures (quota, auth, model access) as an `error` event on stdout, and both
  used to drop it, so a rate limit read as `produced no reply`. It now reads as
  `Rate limit exceeded. Please try again later. (HTTP 429)`.
- **A timeout is a failure, not a short answer.** A CLI killed by
  `timeoutMs` used to hand back whatever it had streamed as a finished turn and
  ledger it as successful. It now fails with `timed out after N ms`.
- **Lifetime totals survive ledger retention.** Turn and cost totals are kept
  beside the capped turn list instead of derived from it, so the dashboard no
  longer plateaus at the retention limit (1000 turns). The ledger file moves to
  version 2; version 1 files are read and migrated on load.
- **Reasoning that arrives after text no longer collides with it.** Block
  indices are allocated on first use, so each block starts and ends once, and
  the reasoning block ends with the text it streamed.
- **Plain-text CLI answers are recovered.** An answer printed as text instead
  of JSON was dropped; it is now read from stdout, or from stderr when stdout
  is empty. Structured output with no text is still reported as no reply.
- **A missing `cwd` names the cwd.** The turn used to fail with a spawn ENOENT
  that pointed at the CLI binary.
- **Codex rollout parsing is cached by size and mtime.** A warm scan of 500
  rollouts drops from ~1.6 s to ~0.11 s, so a dashboard refresh no longer walks
  the account's whole history.
- The standalone usage page names Codex in its subtitle.

### Added

- `test/failures.test.mjs` covers every failure path above, and the ledger and
  rollout-cache tests cover retention and invalidation.

## [0.3.0]

### Added

- **Codex route** (`codex`) backed by the OpenAI Codex CLI
  (`codex exec --json`), including a device-code sign-in flow
  (`codex login --device-auth`).
- **Real Codex subscription limits**: the dashboard reads the 5-hour (`primary`)
  and weekly (`secondary`) rate-limit windows — used percentage and reset time —
  from Codex's own session rollouts, plus its published context window.
- Codex model discovery from the CLI's own catalog
  (`~/.codex/models_cache.json`).
- **5-hour** option in the usage window selector (alongside 7d/30d/90d/all),
  with fractional-day window support end to end.
- `plan.grok.weeklyPremium` — configure the grok.com "Weekly Premium Limit"
  (used percent + reset time) since the Grok CLI exposes no quota. A
  `~/.grok/subscription.json` snapshot is honoured if one exists.
- Best-effort Codex error surfacing: an error event from `codex exec --json`
  is reported instead of an empty reply.
- Test suite (`npm test`) with stub CLIs and a GitHub Actions workflow.

### Changed

- Grok/OpenCode window helpers unified behind `windowCliUsage()`.
- `profilePath()` also falls back to `$HOME`, so the plugin loads on non-Windows
  hosts.

## [0.2.0]

### Added

- Charted usage dashboard rendered in **two** Web-client slots: the Plugins
  panel (`plugins.item`) and a Settings section (`settings.section`).
- Hand-rolled SVG charts: daily tokens, cost by model, token mix, activity
  heatmap, per-model tables, and budget gauges.
- Trailing-window selector (7d/30d/90d/all) applied on both the client and the
  host, including re-scoping `opencode stats`.
- Server-rendered dashboard at `/llm-cli/usage` and `/llm-cli/usage.json`.

## [0.1.0]

### Added

- Initial release: `opencode` and `grok` model routes served by the OpenCode and
  Grok Build CLIs, `provider_signin` / `provider_signin_status` tools, the usage
  ledger, CLI-recorded usage readers, and per-model limits.
