# Command Bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On any selected CLI route, `/` in the DSH composer lists that CLI's own commands and executes them natively, against the same conversation DSH owns.

**Architecture:** DSH owns the canonical session and memory. A provider-neutral bridge maps each DSH session to a synchronized CLI working session, loads each CLI's command catalog, and executes commands through a protocol driver or a Harness-owned PTY. Commands are registered per agent, so the `/` catalog is scoped to the selected CLI automatically. CLI commands that collide with DSH-native commands are prefixed.

**Tech Stack:** Node ESM, Cordis plugins, DSH 0.2.3-alpha.2 host command registry (`agent.ctx.commands`), DSH terminal service (`ctx.terminals`), `@xterm/headless` for rendered viewports, existing CLI adapters, existing test runner (`node test/run.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-06-command-bridge-design.md`

## Global Constraints

- DSH owns the conversation; the CLI session is a synchronized working copy.
- Exact parity: replay the DSH transcript into a provider's working session once, then keep it aligned.
- DSH keeps `/model`, `/goal`, `/compact`; a selected CLI's same-named command is exposed as `/<provider>:model`, `/<provider>:goal`, `/<provider>:compact`.
- Reuse `ctx.terminals` and the registered PTY backend; do not add `node-pty` to the published plugin.
- Command input is reduced to one line before it reaches a TUI.
- Destructive commands require a standalone user confirmation; commands run outside turns.
- Bound all output; never log secrets, prompts, or full credentials.
- Windows first, but no process-tree or path assumption that breaks POSIX.
- No cross-CLI MCP; each selected CLI only exposes its own commands.
- Parallel execution uses `nousresearch/deepseek-v4.1-flash-1017` for implementation and `nousresearch/glm-5.3-flash` for independent review.
- Concurrency is capped at 10 active subagents; roughly 100 subagent runs execute in waves.
- Every task ends with a green test run and a commit.

## Workstreams

| ID | Workstream | Branch / worktree | Depends on |
| --- | --- | --- | --- |
| CORE | Shared bridge framework | `feat/command-bridge-core`, `lab/worktrees/command-bridge-core` | design |
| OMP | OMP catalog + driver + session | `feat/command-bridge-omp`, `lab/worktrees/command-bridge-omp` | CORE interfaces (C1-C3) |
| HERMES | Hermes catalog + driver + session | `feat/command-bridge-hermes`, `lab/worktrees/command-bridge-hermes` | CORE interfaces (C1-C3) |
| OPENCODE | OpenCode catalog + driver + session | `feat/command-bridge-opencode`, `lab/worktrees/command-bridge-opencode` | CORE interfaces (C1-C3) |
| CODEX | Codex catalog + driver + session | `feat/command-bridge-codex`, `lab/worktrees/command-bridge-codex` | CORE interfaces (C1-C3) |
| GROK | Grok catalog + driver + session | `feat/command-bridge-grok`, `lab/worktrees/command-bridge-grok` | CORE interfaces (C1-C3) |

Each workstream gets its own subagent session and worktree. CLI branches rebase on the merged core skeleton before their live acceptance task.

## Review Focus

- A resumed CLI session drifts from the DSH transcript after a retry, compaction, or provider switch; commands must not see stale or duplicated history.
- A CLI command with the same name as a DSH command breaks the client `/` menu or silently replaces DSH behavior.
- A newline or escape sequence in `rawInput` submits a second command in the TUI and bypasses confirmation.
- A TUI command waits for a picker/editor and the PTY never settles; timeout and cancellation must always release the agent.
- ANSI redraw noise reaches the command result or hides the actual error.
- Switching providers mid-conversation loses the conversation or runs a command against the wrong CLI session.

## Core Tasks

### Task C1: Command descriptor and catalog contract

**Files:**
- Create: `src/command-bridge/types.ts`
- Test: `test/command-bridge-types.test.mjs`

**Interfaces:**
- Produces: `CliCommand`, `CommandCatalog`, `CliSessionRef`, `CommandRunResult`.
- Produces: `ProviderBridge` with `loadCatalog(provider, signal)`, `runCommand({ provider, command, rawInput, agent, signal })`, and `ensureSession({ provider, agent, signal })`; every CLI workstream implements this face.

- [ ] **Step 1: Write the failing test** with a valid catalog, an alias, a subcommand, and a reserved name helper.
- [ ] **Step 2: Run it** with `node test/command-bridge-types.test.mjs`; expect a module/export failure.
- [ ] **Step 3: Implement the types and `reservedCommandName(name, provider)`** returning the prefixed name for `model`, `goal`, `compact`.
- [ ] **Step 4: Re-run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): add command catalog contract`.

### Task C2: Catalog cache

**Files:**
- Create: `src/command-bridge/catalog-cache.js`
- Test: `test/command-bridge-catalog-cache.test.mjs`

**Interfaces:**
- Consumes: `CommandCatalog` from C1.
- Produces: `CatalogCache` with `get(provider, loader, signal)` and `invalidate(provider)`; single-flight and bounded TTL.

- [ ] **Step 1: Write failing tests** for single-flight, TTL expiry, loader rejection, and cache isolation per provider.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** an in-memory map with in-flight promises and a 5-minute TTL.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): cache command catalogs`.

### Task C3: Session mapping and replay watermark

**Files:**
- Create: `src/command-bridge/session-map.js`
- Test: `test/command-bridge-session-map.test.mjs`

**Interfaces:**
- Produces: `SessionMap` with `get(dshSessionId, provider)`, `set(...)`, `removeForSession(dshSessionId)`, and `needsReplay(ref, lastSeq)`.

- [ ] **Step 1: Write failing tests** for persistence, per-provider isolation, replay on a new ref, no replay when the watermark is current, a compaction/branch reset that forces a full replay, and cleanup.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** a JSON-backed map under the plugin's profile data directory with atomic writes.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): persist CLI session mapping`.

### Task C4: PTY runner over the Harness terminal service

**Files:**
- Create: `src/command-bridge/pty-runner.js`
- Test: `test/command-bridge-pty-runner.test.mjs`

**Interfaces:**
- Consumes: `ctx.terminals` (`spawn`, `send`, `read`, `signal`, `close`), `TerminalSendResult.viewport`.
- Produces: `PtyRunner.run(agent, spec)` returning `{ text, needsInput, status }`; `spec` has `type`, `cwd`, `command`, `submit`, `timeoutMs`, `signal`.

- [ ] **Step 1: Write failing tests** against a fake terminal service: successful send, timeout, cancellation, close on success/failure, viewport cleanup, and a `needsInput` result.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** spawn/send/wait/close with a hard timeout and cancellation that calls `terminals.signal(..., 'SIGINT')` then `close`.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): add PTY runner`.

### Task C5: Input sanitizer and destructive-command gate

**Files:**
- Create: `src/command-bridge/safety.js`
- Test: `test/command-bridge-safety.test.mjs`

**Interfaces:**
- Produces: `sanitizeCommandInput(raw)` and `classifyCommand(command)` returning `read-only | mutating | destructive | interactive | long-running`; `confirmDestructive(agent, command)` uses the standalone user-question service.

- [ ] **Step 1: Write failing tests** for newline/escape stripping, alias classification, destructive detection, and refusal without confirmation.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** a conservative name-based classifier and a single-line sanitizer that removes `\r`, `\n`, and control sequences.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): gate destructive commands`.

### Task C6: Per-agent command registration

**Files:**
- Create: `src/command-bridge/register.js`
- Test: `test/command-bridge-register.test.mjs`

**Interfaces:**
- Consumes: `agent.ctx.commands.register(definition)`, `agent.session`, `agent.model`, DSH `model/selection`.
- Produces: `registerForAgent(agent, bridge)` and `disposeForAgent(agent)`; command names use `reservedCommandName`.

- [ ] **Step 1: Write failing tests** with a fake agent/command registry: registers the selected provider only, unregisters on model change, handles an empty catalog, and never registers a duplicate name.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** registration with `agent.ctx.effect` and a model-selection listener.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): register commands per agent`.

### Task C7: Command handler

**Files:**
- Create: `src/command-bridge/handler.js`
- Test: `test/command-bridge-handler.test.mjs`

**Interfaces:**
- Consumes: `SessionMap`, `PtyRunner`, provider executor, `sanitizeCommandInput`.
- Produces: `runCliCommand({ provider, command, rawInput, agent, signal })` returning a DSH `CommandResult`.

- [ ] **Step 1: Write failing tests** for success text, protocol command delegation, PTY command delegation, sanitized input, and error mapping.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** the handler and result mapping.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): run CLI commands`.

### Task C8: Wire the bridge into the plugin

**Files:**
- Modify: `index.js`
- Test: `test/command-bridge-wiring.test.mjs`

**Interfaces:**
- Consumes: `ctx.agents`, `ctx.on('agent/created')`, `ctx.terminals`, `ctx.commands`.
- Produces: bridge lifecycle on plugin apply/dispose, a feature flag `commandBridge: true`, and a provider registry.

- [ ] **Step 1: Write failing tests** that apply the plugin with fake services, assert registration, and assert disposal removes listeners and terminal sessions.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** the wiring and config normalization.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): wire bridge lifecycle`.

### Task C9: End-to-end core test

**Files:**
- Create: `test/command-bridge-e2e.test.mjs`
- Create: `test/stubs/stub-command-cli.mjs`

**Interfaces:**
- Consumes: all core modules.
- Produces: a proved path where a fake agent selects a provider, a catalog is loaded, a command is registered, executed through the fake PTY, and the result is returned and cancelled.

- [ ] **Step 1: Write the failing end-to-end test.**
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement the stub and any missing glue.**
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `test(command-bridge): cover the core path`.

### Task C10: Documentation and changelog

**Files:**
- Modify: `README.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Document the bridge, scoping, reserved names, and "Open in CLI" fallback.**
- [ ] **Step 2: Document that a prefixed CLI command such as `/omp:model` changes only the CLI working session; DSH reasserts its own model on the next turn.**
- [ ] **Step 3: Add an `Unreleased` changelog entry.**
- [ ] **Step 4: Commit** `docs(command-bridge): describe the bridge`.

### Task C11: Interactive-command fallback

**Files:**
- Create: `src/command-bridge/interactive.js`
- Test: `test/command-bridge-interactive.test.mjs`

**Interfaces:**
- Consumes: the rendered viewport and `needsInput` from C4/C7.
- Produces: `interactiveResult(command, viewport)` returning a DSH `CommandResult` whose text contains the visible prompt and an "Open in CLI" instruction.

- [ ] **Step 1: Write failing tests** for a picker screen, an editor screen, and a command that is not interactive.
- [ ] **Step 2: Run**; expect failure.
- [ ] **Step 3: Implement** a bounded, sanitized viewport renderer plus the instruction.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Commit** `feat(command-bridge): render interactive command prompts`.

## OMP Workstream

**Files:** `src/command-bridge/providers/omp.js`, `test/command-bridge-omp.test.mjs`, `test/probes/omp-probe.mjs`.

### Task OMP1: Probe catalog and shared session

- [ ] Run `get_available_commands` over OMP RPC; save a sanitized snapshot.
- [ ] Create a session with `-p --mode json --session-dir <temp>`, then open it with `--resume` and run `/session info` in the PTY; record whether the messages and session id match.
- [ ] Document the exact flags and mapping in `docs/superpowers/specs/omp-session-probe.md`.
- [ ] Commit the probe and findings.

### Task OMP2: Catalog loader

- [ ] **Test:** snapshot parse, aliases, subcommands, and reserved-name prefixing.
- [ ] **Implement:** `loadCatalog()` using the RPC list; cache 5 minutes.
- [ ] **Run** the OMP test; commit.

### Task OMP3: Execution mapping

- [ ] **Test:** protocol commands (`model`, `switch`, `compact`, `goal`, `get_session_stats`, `export_html`) map to the existing RPC/args; TUI-only commands map to the PTY runner with `/command`; interactive commands return `needsInput`.
- [ ] **Implement:** `runCommand()` dispatching by command name.
- [ ] **Run**; commit.

### Task OMP4: Session replay

- [ ] **Test:** first command replays the DSH transcript into the OMP session; later commands use the watermark; a new OMP session triggers a full replay.
- [ ] **Implement:** `ensureSession()` and replay through the existing prompt path.
- [ ] **Run**; commit.

### Task OMP5: Live acceptance

- [ ] On a real OMP selection, run `/session info` and assert it shows the DSH conversation messages.
- [ ] Run `/help`, `/model`, and one TUI-only command (`/security status`).
- [ ] Run a conversation command (`/review` or `/compact`) and verify it sees the conversation.
- [ ] Record output in the task notes; commit the acceptance script.

## Hermes Workstream

**Files:** `src/command-bridge/providers/hermes.js`, `test/command-bridge-hermes.test.mjs`, `test/probes/hermes-probe.mjs`.

### Task H1: Probe catalog and shared profile session

- [ ] Serialize `COMMAND_REGISTRY` and `desktop-slash-registry.json`; save a snapshot.
- [ ] Verify that a headless `hermes chat` turn and a PTY/gateway command see the same profile session; document the flags.
- [ ] Commit the probe and findings.

### Task H2: Catalog loader

- [ ] **Test:** registry snapshot parse, categories, aliases, `cli_only`/`desktop` filtering, reserved names.
- [ ] **Implement:** `loadCatalog()` from the JSON registry; fall back to a Python probe.
- [ ] **Run**; commit.

### Task H3: Execution mapping

- [ ] **Test:** protocol/gateway commands, PTY commands, interactive commands, and provider-specific input hints.
- [ ] **Implement:** `runCommand()`.
- [ ] **Run**; commit.

### Task H4: Session replay

- [ ] **Test:** profile session replay and watermark.
- [ ] **Implement:** `ensureSession()`.
- [ ] **Run**; commit.

### Task H5: Live acceptance

- [ ] `/session info`, `/help`, `/model`, one TUI-only command, one conversation command.
- [ ] Commit the acceptance script and notes.

## OpenCode Workstream

**Files:** `src/command-bridge/providers/opencode.js`, `test/command-bridge-opencode.test.mjs`, `test/probes/opencode-probe.mjs`.

### Task P1: Discover the catalog and execution surface

- [ ] Probe the OpenCode server/ACP/TUI for a command list; record the endpoint or config source.
- [ ] Verify session resume with `--session` and a PTY command.
- [ ] Commit the probe and findings.

### Task P2: Catalog loader

- [ ] **Test:** snapshot parse and aliases.
- [ ] **Implement:** `loadCatalog()`.
- [ ] **Run**; commit.

### Task P3: Execution mapping

- [ ] **Test:** protocol commands, PTY commands, interactive commands.
- [ ] **Implement:** `runCommand()`.
- [ ] **Run**; commit.

### Task P4: Session replay

- [ ] **Test:** session replay and watermark.
- [ ] **Implement:** `ensureSession()`.
- [ ] **Run**; commit.

### Task P5: Live acceptance

- [ ] `/session info`, `/help`, `/model`, one TUI-only command, one conversation command.
- [ ] Commit the acceptance script and notes.

## Codex Workstream

**Files:** `src/command-bridge/providers/codex.js`, `test/command-bridge-codex.test.mjs`, `test/probes/codex-probe.mjs`.

### Task X1: Probe catalog and thread resume

- [ ] Discover the Codex app-server/TUI command list.
- [ ] Verify thread resume with the existing app-server adapter and a PTY command.
- [ ] Commit the probe and findings.

### Task X2: Catalog loader

- [ ] **Test:** snapshot parse and aliases.
- [ ] **Implement:** `loadCatalog()`.
- [ ] **Run**; commit.

### Task X3: Execution mapping

- [ ] **Test:** protocol commands, PTY commands, interactive commands.
- [ ] **Implement:** `runCommand()`.
- [ ] **Run**; commit.

### Task X4: Session replay and acceptance

- [ ] **Test:** thread replay and watermark.
- [ ] **Implement:** `ensureSession()`.
- [ ] **Live acceptance:** `/session info`, `/help`, `/model`, one TUI-only command.
- [ ] Commit.

## Grok Workstream

**Files:** `src/command-bridge/providers/grok.js`, `test/command-bridge-grok.test.mjs`, `test/probes/grok-probe.mjs`.

### Task G1: Probe catalog and session resume

- [ ] Discover the Grok ACP/TUI command list.
- [ ] Verify session resume with the existing ACP adapter and a PTY command.
- [ ] Commit the probe and findings.

### Task G2: Catalog loader

- [ ] **Test:** snapshot parse and aliases.
- [ ] **Implement:** `loadCatalog()`.
- [ ] **Run**; commit.

### Task G3: Execution mapping

- [ ] **Test:** protocol commands, PTY commands, interactive commands.
- [ ] **Implement:** `runCommand()`.
- [ ] **Run**; commit.

### Task G4: Session replay and acceptance

- [ ] **Test:** session replay and watermark.
- [ ] **Implement:** `ensureSession()`.
- [ ] **Live acceptance:** `/session info`, `/help`, `/model`, one TUI-only command.
- [ ] Commit.

## Execution Graph and Model Assignment

### Wave 0: Contracts and probes (parallel, 6 agents)

- CORE C1, C3 (DeepSeek).
- OMP1, H1, P1, X1, G1 (DeepSeek; one per CLI).
- GLM reviews each probe's findings.

### Wave 1: Core modules (parallel, 4 agents)

- C2, C4, C5, C6 (DeepSeek).
- GLM reviews each task.

### Wave 2: Core integration and CLI catalogs (parallel, 9 agents)

- C7, C8, C9, C11 (DeepSeek).
- OMP2, H2, P2, X2, G2 (DeepSeek).
- GLM reviews.

### Wave 3: CLI execution and replay (parallel, 10 agents)

- OMP3/OMP4, H3/H4, P3/P4, X3, G3 (DeepSeek).
- GLM reviews each.

### Wave 4: CLI acceptance and hardening (parallel, 10 agents)

- OMP5, H5, P5, X4, G4 (DeepSeek).
- One GLM reviewer per CLI.
- A final GLM reviewer on the whole branch.

### Wave 5: Integration and release

- Merge core first; rebase each CLI branch.
- Run the full suite, browser suite, and live smoke.
- Release after the user's approval.

**Concurrency rule:** at most 10 subagents active at once. The coordinator keeps a task ledger and starts the next task when a slot frees. Each implementer gets a fresh session and worktree; each reviewer gets the opposite model and the exact diff.

## Acceptance

- Selecting OMP shows only OMP commands in `/`.
- `/session info` reports the real DSH conversation, not `0`.
- `/help` and a TUI-only command return clean text, not ANSI.
- `/model`, `/goal`, `/compact` update DSH state, not a side CLI session.
- A picker/editor command returns a readable prompt and an "Open in CLI" instruction.
- Switching to Hermes/OpenCode/Codex/Grok re-registers the menu and preserves the conversation.
- Cancellation and timeout always release the agent and kill the child tree.
- No new native PTY dependency ships in the published plugin.
- The full test suite and the browser suite pass.
