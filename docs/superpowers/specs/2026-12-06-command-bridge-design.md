# Command Bridge Design

Date: 2026-12-06
Status: Draft for review
Scope: dsh-llm-cli command bridge (provider account linking is a later slice)

## Intent

When a CLI is selected in the DeepSeek Harness composer, typing `/` should
list that CLI's own commands and run them natively. The user should not have
to open OMP, Hermes, OpenCode, Codex, or Grok to use their commands.

The bridge is per selected CLI. It is not a cross-CLI MCP and does not merge
all CLIs into one menu.

## OMP probe result

The OMP probe (`bc0e777`) established:

- RPC returns the 50 builtin commands plus user-sourced commands; aliases and
  input hints are real.
- A headless-created session is shared exactly by the TUI and by
  `--mode rpc --resume`; all writers append to one JSONL.
- RPC `prompt` with `/command` runs builtin handlers, emits `command_output`,
  and settles on the `prompt` response with `agentInvoked: false`. It never
  emits `prompt_result`; waiting for that hangs.
- `/security status` is RPC-capable. PTY is for catalog-absent TUI commands
  and interactive UI only.
- `/help` is not in the catalog. Unknown slash commands sent through RPC
  become model turns; catalog gating is mandatory, and `/help` is host-rendered
  or PTY-driven.
- `/session info` over RPC is reduced; use `get_session_stats` for counts.
- The turn adapter must replace `--no-session` with `--session-dir` plus the
  id from the first `session` event.

## Decisions

These were settled after the design review and the user's choice of Model A.

- **Ownership: DSH owns the conversation and memory.** The DSH session log is
  the source of truth. Each CLI gets a synchronized working session for
  commands; the CLI session is a derived copy, not the canonical history.
- **Parity: exact.** On the first bridged command for a DSH session/provider,
  replay the DSH transcript into the CLI working session; afterwards keep it
  aligned. A CLI that cannot resume/replay is marked and degrades explicitly.
- **Name collisions: DSH-native wins.** DSH keeps `/model`, `/goal`, and
  `/compact`. A selected CLI's same-named command is exposed as
  `/<provider>:model`, `/<provider>:goal`, or `/<provider>:compact`. Other CLI
  commands keep their native names.
- **State propagation: DSH-native for the core three.** `/model`, `/goal`, and
  `/compact` update DSH state. Other CLI mutations stay in the working session;
  their output is returned, but they do not silently rewrite DSH state.
- **Interactive commands:** simple yes/no confirmations may be relayed;
  pickers, editors, and browser commands use "Open in CLI" in phase 5.
- **Terminal seam:** reuse the Harness `dsh-terminal` service and
  `@xterm/headless`; do not add a native PTY dependency to the published
  plugin.
- **Approval and input safety:** destructive commands use the standalone
  user-question service, and command input is reduced to one line before it is
  typed into a TUI.
- **Rollout:** core framework + OMP first, then Hermes, OpenCode, Codex, Grok.

## What the spike proved

The OMP spike (throwaway, `lab/tools/pty-spike`) drove the real OMP TUI through
`node-pty` on Windows:

- typing `/` opened the command menu;
- `/help` executed and rendered the command list;
- `/session info` executed and returned the full session panel (session id,
  provider, model, messages, tokens, MCP servers);
- ANSI output was captured and cleaned.

So TUI-only commands are reachable without patching OMP.

The same spike exposed the central constraint: the command ran in an in-memory
OMP session with `Messages: 0`. Global commands work, but conversation-aware
commands (`/review`, `/compact`, `/save`, `/branch`) would act on an empty
session. The bridge therefore needs a shared CLI session, not a side TUI.

## Goals

- `/` in the composer shows only the commands of the selected CLI.
- Every command the CLI exposes can be invoked from DSH.
- Commands run in the same CLI session as the DSH conversation, so they see
  the real messages, files, model, and pending state.
- Output is rendered in DSH as a command result, not raw ANSI.
- Cancellation and timeouts kill the CLI child and its descendants.
- The design works for OMP, Hermes, OpenCode, Codex, and Grok, with a phased
  rollout.

## Non-goals

- A cross-CLI MCP server that lets one CLI call another CLI's commands.
- Reimplementing each CLI's command in DSH.
- Sharing credentials between CLIs.
- Silently auto-approving destructive or interactive commands.
- Provider/account linking UI (separate next slice).

## User experience

1. Select OMP (or another CLI) in the composer.
2. Type `/`.
3. The menu lists OMP's commands with their descriptions and argument hints.
4. Pick a command. Its output appears as a command card in the conversation.
5. If the command needs input (picker, editor, browser, confirmation), DSH
   shows the prompt and lets the user answer, or offers "Open in CLI" when the
   interaction cannot be relayed safely.

## Architecture

### 1. Command catalog

A provider-neutral descriptor:

```ts
interface CliCommand {
  name: string                 // no leading slash
  description: string
  aliases?: string[]
  inputHint?: string
  subcommands?: { name: string; description: string; usage?: string }[]
  source: 'builtin' | 'plugin' | 'skill' | 'file' | 'custom'
  execution: 'protocol' | 'pty' | 'interactive'
}
```

Per CLI:

- **OMP**: `get_available_commands` over the existing RPC mode. It returns
  names, descriptions, input hints, subcommands, aliases, and `source`.
- **Hermes**: `hermes_cli/commands.py::COMMAND_REGISTRY` and
  `apps/desktop/src/lib/desktop-slash-registry.json`. A small Python probe
  serializes the registry; the JSON registry already exists on the host.
- **OpenCode**: discover the server/ACP catalog; fall back to parsing the TUI
  menu only if no catalog endpoint exists.
- **Codex**: app-server or TUI catalog.
- **Grok**: ACP or TUI catalog.

Catalogs are cached with an invalidation hook (CLI version/config change) and
a bounded refresh. A missing catalog must not break the route.

### 2. Execution drivers

Two drivers, chosen per command:

- **Protocol driver**: commands with a native RPC/ACP/app-server equivalent.
  Example OMP: `set_model`, `compact`, `goal`, `get_session_stats`,
  `export_html`. These are deterministic and stream structured events.
- **PTY driver**: commands with no protocol path. Start the CLI TUI on the
  shared session, wait for readiness, send the command, render the terminal
  with a headless terminal emulator, and return the final screen text.

The spike used `node-pty`. The design adds `@xterm/headless` (or equivalent) to
render the screen buffer, so output is the final visible screen rather than
escape-code soup. The PTY driver must:

- wait for a readiness marker or a stable screen;
- type the command in small steps when the CLI has an autocomplete menu;
- press Enter and wait for a new stable screen;
- capture a bounded amount of text;
- detect prompts that need input and stop with a structured "needs input"
  result instead of hanging;
- always kill the process tree on timeout or cancellation.

### 3. Session sharing

This is the core of "work with it in everything".

Each DSH session maps to one CLI session per provider:

```
DSH session id -> { provider, cliSessionId, profile, cwd, updatedAt }
```

- Turn adapters create or resume that CLI session instead of using
  `--no-session` / a fresh anonymous session.
- The PTY command driver resumes the same CLI session.
- Turns and commands for one DSH session are serialized; the bridge never runs
  two writers against the same CLI session.
- If a CLI cannot resume a headless-created session from its TUI, the fallback
  is a persistent protocol session (RPC/ACP) for both turns and commands.
  That CLI is marked "persistent" in the mapping.

Per-CLI notes:

- **OMP**: `--session-dir` plus `--resume <id>`; the spike proved TUI access.
  Verify that a `-p --mode json` turn can create a session that `--resume`
  opens with the same messages.
- **Hermes**: profile (`-p`) plus its session store; verify the headless chat
  and gateway/TUI see the same session.
- **OpenCode**: `--session <id>` and its server/ACP session.
- **Codex**: thread id persistence in `app-server`.
- **Grok**: ACP session or CLI session store.

### 4. DSH slash integration

Register **host commands per agent**, not global commands:

- On `agent/created`, register the selected CLI's catalog on
  `agent.ctx.commands.register(...)` using the DSH `CommandDefinition` API.
- The handler receives `invocation.agent`, `rawInput`, attachments, and a
  signal. It resolves the shared CLI session, runs the driver, and returns a
  `CommandResult` (`{ kind: 'success', text }` or `{ kind: 'error', text }`).
- On the agent's `model/selection` change, unregister the old CLI's commands
  and register the new CLI's catalog. `commands/change` invalidates the
  client's `/` directory.
- This makes the `/` menu session-scoped automatically; no client filtering
  hack is needed, and duplicate names across CLIs cannot collide in one
  session.
- Alias handling: aliases are extra command names pointing at the same
  handler, only while that CLI is selected.

If per-agent command registration proves racy, the fallback is a client
`CommandContribution` with `available(session)` reading the model directory and
calling a host endpoint. That fallback is documented, not the first choice,
because command results are less durable on the client-only path.

### 5. Safety and lifecycle

- Classify commands as read-only, mutating, destructive, interactive, or
  long-running. Destructive commands require a DSH approval before the PTY is
  started.
- Never write command output containing secrets to logs. The existing
  diagnostic limits apply.
- Per-command timeout (default 120s; long-running commands can opt in).
- Cancellation aborts the DSH command signal and kills the PTY process tree.
- One PTY per command keeps cleanup simple. A warm PTY pool is a later
  optimization if startup latency is a problem.

## Phases

1. **OMP**: catalog, PTY driver, shared session, per-agent `/` commands.
   Acceptance commands: `/help`, `/session info`, `/model`, `/security status`,
   and one conversation-aware command (`/review` or `/compact`) on a real
   session.
2. **Hermes**: registry probe + gateway/TUI driver + shared profile session.
3. **OpenCode**: catalog discovery + server/ACP/PTY driver + shared session.
4. **Codex and Grok**: their protocol catalogs and session mapping.
5. **Interactive commands**: picker/editor/browser relay, plus "Open in CLI".
6. **Provider account list**: multiple ChatGPT/Claude/OpenCode/Nous accounts per
   CLI (separate design).

## Acceptance criteria

- With OMP selected, `/` shows OMP commands and no other CLI's commands.
- `/session info` reports the DSH conversation's messages, not `0`.
- `/help` renders its output in the conversation.
- A TUI-only command (`/security status`) runs and returns clean text.
- Cancellation and timeout kill the child process tree.
- Switching the composer to Hermes re-registers the menu to Hermes' commands.
- No raw ANSI reaches the conversation.
- The same flow works for Hermes, OpenCode, Codex, and Grok.

## Open questions

- Can each CLI resume the exact session created by its headless turn adapter?
  This is the make-or-break for conversation-aware commands and is probed per
  CLI before that CLI's adapter is planned.
- OpenCode's command catalog and execution surface are not mapped yet.
- Is per-agent command re-registration on model change race-free with the
  command directory's `commands/change` invalidation?
- Which commands are destructive enough to require approval?
