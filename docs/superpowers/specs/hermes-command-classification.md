# Hermes command classification — command bridge (Task H2)

Date: 2026-12-06
Worktree: `lab/worktrees/hermes-classify` (`feat/command-bridge-hermes-classify`)
Scope: classification only. No production code, no live Hermes writes, no changes to
the installed profile or `state.db`.

Sources:

- `docs/superpowers/specs/hermes-session-probe.md` — topology, headless `/help`,
  shared-session resume, PTY notes.
- `test/probes/fixtures/hermes-commands.json` — 90-command catalog serialized from
  `hermes_cli/commands.py::COMMAND_REGISTRY` (Hermes v0.23.6 · 2026.9.24).
- Installed source under `%LOCALAPPDATA%\hermes\hermes-agent`, read-only:
  `hermes_cli/commands.py`, `hermes_cli/slash_exec.py`,
  `gateway/session_commands.py`, `gateway/session_controls.py`,
  `gateway/session_*` handler modules, `tui_gateway/command_discovery.py`,
  and the classic CLI handlers under `hermes_cli/cli_*.py`.

The fixture's `execution` field records the registry's `execute` key: only the five
registry-owned formatters (`help`, `version`, `profile`, `bundles`, `autoprune`)
are `protocol` there; everything else is `pty`. That is **not** the bridge driver
classification. This document supersedes it for DSH: a command is `protocol` when a
native gateway RPC can run it without a TTY, `pty` when only the classic CLI/TUI can,
and `interactive` when its normal form opens a picker, editor, browser, or blocking
confirmation.

## 1. Classes and decision order

| Class | Meaning for the bridge |
|---|---|
| `protocol` | Execute over the gateway WebSocket JSON-RPC (`slash.exec`, `command.dispatch`, or a dedicated method). No PTY, no screen scraping. |
| `pty` | Execute by running the classic CLI or TUI on the shared session under a PTY. The command needs terminal state, host-local resources, or a model turn with no RPC. |
| `interactive` | The command's normal (bare) form opens a selection UI, editor, browser, or confirmation. Relay only simple confirmations; otherwise offer "Open in CLI". |

Decision order for each command:

1. If its bare form opens a picker/editor/browser/confirmation → `interactive`.
2. Else if a gateway RPC executes the same operation with a final result → `protocol`.
3. Else → `pty`.
4. Unknown command, stale catalog, missing mapping, or `gateway_only` → **fail
   closed** (section 7); never guess `pty`.

Argument-sensitive commands are listed by their bare/menu form in the table, with the
argument form named in the path column. The driver may upgrade a bare `interactive`
command to `protocol` when the user supplied the value the picker would have chosen
(for example `/hermes:model <id>`).

## 2. Catalog at a glance

| Fact | Count |
|---|---|
| Advertised built-in commands | 90 |
| Registry-owned formatters (`execute=`) | 5: `help`, `version`, `profile`, `bundles`, `autoprune` |
| Gateway-only (never on a local session) | 7: `start`, `topic`, `approve`, `deny`, `sethome`, `mute`, `restart` |
| CLI-only | 27 |
| Commands with aliases | 15 (16 alias names) |
| Commands with advertised subcommands | 29 |
| Classification in this document | 56 `protocol`, 23 `pty`, 11 `interactive` |

All 90 advertised entries have `source: "builtin"`. Plugin, skill, and quick commands
are runtime-discovered and are not in the committed fixture; see section 8.

## 3. Command table

`Scope` is the registry flag, not the bridge driver: `gateway-only` is never runnable
on a local session; `cli-only` means no messaging surface, not necessarily PTY.
`Source` is the registry source (`builtin` for all 90 advertised entries).
`Execution` is the bridge driver chosen by this document.

| Command | What it does | Source | Scope | Execution | Path / why |
|---|---|---|---|---|---|
| `start` | Acknowledge platform start pings | builtin | gateway-only | pty | gateway-only; never runs on a local session |
| `new` | Start a new session | builtin |  | protocol | session.mutate operation=reset |
| `topic` | Telegram DM topic sessions | builtin | gateway-only | pty | gateway-only (messaging) |
| `clear` | Clear screen and start a new session | builtin | cli-only | pty | screen clear is client-local |
| `redraw` | Force a full UI repaint | builtin | cli-only | pty | TUI repaint only |
| `history` | Show conversation history | builtin | cli-only | protocol | session.history (rows rendered by bridge) |
| `save` | Export the current conversation | builtin |  | protocol | session.export (client writes) or session.save |
| `retry` | Retry the last message | builtin |  | pty | resends the last user turn to the model |
| `prompt` | Compose the next prompt in $EDITOR | builtin | cli-only | interactive | $EDITOR, then sends a turn |
| `undo` | Back up turns and re-prompt | builtin |  | pty | re-prompts the model after backing up turns |
| `rewind` | Rewind to an earlier prompt | builtin | cli-only | interactive | backtrack picker / editor; /rewind N edits |
| `title` | Set the session title | builtin |  | protocol | slash.exec control or session.mutate rename |
| `handoff` | Hand off the session to messaging | builtin | cli-only | protocol | handoff.request then handoff.state poll |
| `branch` | Branch the current session | builtin |  | protocol | session.mutate operation=branch |
| `worktree` | Manage isolated git worktrees | builtin | cli-only | pty | local git checkout; gateway refuses |
| `compress` | Compress conversation context | builtin |  | protocol | session.mutate operation=compress (LLM summary) |
| `rollback` | List or restore checkpoints | builtin |  | protocol | rollback.list / diff / restore |
| `backup` | State snapshots and profile archives | builtin | cli-only | pty | local archives; gateway refuses |
| `stop` | Interrupt the running turn | builtin |  | protocol | session.interrupt |
| `discard` | Drop a turn lost at restart | builtin |  | pty | local queue repair; no RPC |
| `pause` | Pause new work globally | builtin |  | protocol | slash.exec control (global estop) |
| `approve` | Approve a pending dangerous command | builtin | gateway-only | interactive | approval.respond by prompt id |
| `deny` | Deny a pending dangerous command | builtin | gateway-only | interactive | approval.respond by prompt id |
| `bg` | Run a prompt in a background session | builtin |  | protocol | prompt.background (starts a turn) |
| `btw` | Ask a side question about the chat | builtin |  | protocol | prompt.btw (side model call) |
| `agents` | Show active agents and tasks | builtin |  | protocol | subagent.list + process.list |
| `journey` | Open the learning journey timeline | builtin | cli-only | pty | timeline UI; gateway refuses |
| `queue` | Queue a prompt for the next turn | builtin |  | pty | local queue manager; no command RPC |
| `steer` | Inject a message after the next tool call | builtin |  | protocol | session.steer |
| `goal` | Set a standing goal | builtin |  | protocol | slash.exec control (+ session.control.read) |
| `refine` | Review the chat and save lessons | builtin |  | protocol | slash.exec control; background review |
| `review` | Spawn an independent reviewer | builtin |  | protocol | slash.exec control; subagent turn |
| `loop` | Re-run a prompt on an interval | builtin |  | protocol | slash.exec control; future turns |
| `plan` | Write an implementation plan | builtin |  | protocol | prompt command; gateway may return send |
| `moa` | Run a prompt through Mixture of Agents | builtin |  | protocol | prompt command; gateway may return send |
| `status` | Show session, model, token and context info | builtin |  | protocol | slash.exec read |
| `context` | Show the detailed context window view | builtin |  | protocol | slash.exec read / session.context_breakdown |
| `whoami` | Show slash-command access | builtin |  | protocol | slash.exec read |
| `profile` | Show active profile and home | builtin |  | protocol | slash.exec read (registry executor) |
| `sethome` | Set this chat as the home channel | builtin | gateway-only | pty | gateway-only (messaging) |
| `resume` | Browse or resume previous sessions | builtin |  | interactive | recent-session table + number selection |
| `config` | Show current configuration | builtin | cli-only | pty | classic CLI dump; no full-dump RPC |
| `model` | Switch model | builtin |  | interactive | bare model picker; arg form session.mutate model |
| `personality` | Set a predefined personality | builtin |  | interactive | picker/list; arg form config.set |
| `statusbar` | Toggle the context/model status bar | builtin | cli-only | pty | TUI status bar only |
| `timestamps` | Toggle [HH:MM] message timestamps | builtin | cli-only | pty | CLI display only |
| `diff` | Show git changes in the working directory | builtin |  | protocol | slash.exec read |
| `verbose` | Cycle tool progress display | builtin | cli-only | protocol | slash.exec control / config.set |
| `footer` | Toggle the runtime-metadata footer | builtin |  | protocol | slash.exec control / config.set |
| `mute` | Silence this chat | builtin | gateway-only | pty | gateway-only (messaging) |
| `yolo` | Toggle YOLO approval bypass | builtin |  | protocol | slash.exec control / config.set (dangerous) |
| `approvals` | Set dangerous-command approval mode | builtin |  | protocol | slash.exec control / config.set |
| `reasoning` | Manage reasoning effort and display | builtin |  | protocol | session.mutate operation=reasoning |
| `fast` | Set fast/priority service tier | builtin |  | protocol | slash.exec control / config.set |
| `skin` | Show or change the display skin | builtin | cli-only | interactive | theme picker; arg form config.set |
| `voice` | Toggle voice mode | builtin |  | protocol | slash.exec control / config.set; tts refused |
| `wake` | Toggle the wake-word listener | builtin | cli-only | pty | local audio listener |
| `busy` | Control messages while Hermes is working | builtin |  | protocol | slash.exec control / config.set |
| `autoprune` | Toggle automatic session pruning | builtin |  | protocol | slash.exec control (registry executor) |
| `tools` | Manage tools | builtin | cli-only | protocol | tools.show for list; disable/enable is local config |
| `toolsets` | List available toolsets | builtin | cli-only | protocol | slash.exec read |
| `skills` | Search, install or manage skills | builtin | cli-only | protocol | slash.exec read/approve; install without args prompts |
| `memory` | Review pending memory writes | builtin |  | protocol | slash.exec read/approve |
| `bundles` | List skill bundles | builtin |  | protocol | slash.exec read (registry executor) |
| `pet` | Toggle or adopt a pet mascot | builtin | cli-only | pty | local pet config and assets; gateway refuses |
| `learn` | Learn a reusable skill from anything | builtin |  | protocol | prompt command; gateway may return send |
| `init` | Generate or update AGENTS.md | builtin |  | protocol | prompt command; gateway may return send |
| `cron` | Manage scheduled tasks | builtin | cli-only | protocol | slash.exec read/control; run may be long |
| `suggestions` | Review suggested automations | builtin |  | protocol | slash.exec read/accept/dismiss |
| `blueprint` | Set up an automation from a blueprint | builtin |  | protocol | catalog list; name seeds an agent turn |
| `curator` | Background skill maintenance | builtin |  | protocol | slash.exec control; background work |
| `kanban` | Multi-profile collaboration board | builtin |  | protocol | slash.exec read/control; dispatch/tail long |
| `reload` | Reload .env, MCP servers or skills | builtin |  | protocol | reload.env / reload.mcp / skills.reload |
| `browser` | Connect browser tools via CDP | builtin | cli-only | pty | local browser/CDP |
| `plugins` | List installed plugins | builtin | cli-only | protocol | plugins.list |
| `help` | Show available commands | builtin |  | protocol | slash.exec read (registry executor) |
| `palette` | Open the fuzzy command palette | builtin | cli-only | interactive | fuzzy command palette UI |
| `restart` | Restart the gateway after draining | builtin | gateway-only | pty | gateway-only (messaging/operator) |
| `usage` | Show token usage and rate limits | builtin |  | protocol | slash.exec read (bare); `reset` redeems a credit through the CLI |
| `login` | Sign in with a Nous account | builtin |  | interactive | device-code / browser sign-in |
| `billing` | Show Nous balance and plan | builtin |  | protocol | slash.exec read; topup/upgrade open a portal |
| `insights` | Show usage insights | builtin |  | protocol | slash.exec read |
| `platforms` | Show messaging platform status | builtin |  | protocol | slash.exec read; pause/resume messaging-only |
| `copy` | Copy the last response to the clipboard | builtin | cli-only | pty | clipboard write |
| `paste` | Attach a clipboard image | builtin | cli-only | pty | clipboard read |
| `image` | Attach a local image file | builtin | cli-only | protocol | file.attach / image.attach_bytes (upload) |
| `update` | Update Hermes Agent | builtin |  | interactive | confirmation modal + process relaunch |
| `version` | Show Hermes version | builtin |  | protocol | slash.exec read (registry executor) |
| `debug` | Debug report | builtin |  | protocol | slash.exec control; upload is network |
| `quit` | Exit the CLI | builtin | cli-only | pty | ends the CLI process |

## 4. Protocol execution

### 4.1 Primary call: `slash.exec`

The gateway's local-session command entry point is
`gateway/session_commands.py::execute_command`, exposed as `slash.exec` (and as
`command.dispatch` for callers that already hold the typed line). It is a normal
JSON-RPC request on the loopback WebSocket, not a streaming subscription.

```jsonc
// request
{ "jsonrpc": "2.0", "id": 7, "method": "slash.exec",
  "params": { "session_id": "<id>", "profile": "default",
              "name": "status", "arg": "", "ask_owner": "<optional token>" } }

// command result (final)
{ "jsonrpc": "2.0", "id": 7, "result": { "type": "exec", "output": "..." } }
```

- `command.dispatch` takes `{session_id, profile, command: "/name args"}` instead of
  `name`/`arg`. Prefer `slash.exec`: it avoids re-parsing the line and cannot be
  confused with free text.
- Authorization is decided by `command_verdict(canonical, arg)`:
  `read` → `session:read`; `approve`/`deny` → `session:approve`; every other
  registry command → `session:control`; plugin/skill/quick commands →
  `session:submit`.
- `profile` is optional and must name the owner's own home (or a host-scoped
  sibling); a mismatch is refused.
- The reply is one of:
  - `{"type":"exec","output":"…"}` — render `output` as the command card.
  - `{"type":"send","message":"…","display":"…","notice":"…"}` — the gateway did
    **not** run a turn; the client is expected to submit `message` as its next
    durable prompt. This is the model-turn boundary (section 10).
  - `{"type":"skill","name":"…","message":"…","display":"…"}` — a skill directive
    to submit as a turn.
  - A JSON-RPC error such as `unsupported_command`, `permission_denied`,
    `invalid_params`, `profile_mismatch`, or `session_busy`.
- Termination is the JSON-RPC response for the request id. Command output does
  **not** stream. There is no follow-up fetch for a plain `exec` reply.
- `pre_command` plugin hooks fire before the handler; a hung hook can delay the
  response, but the bridge must still wait for the response, not read the screen.
- Commands that start background work (`review`, `refine`, `bg`, `btw`) return an
  acceptance/note text immediately; the actual result arrives later as a session
  event or notification. Those need a follow-up subscription/poll (section 4.4),
  not a second command.

Read commands answered from the TUI sidecar text (`status`, `context`) are routed
through `gateway/session_tui_reads.py` inside the same call; `help` is the registry
handler. The bridge does not need a second endpoint for either.

### 4.2 Dedicated native RPCs

Some core commands have a purpose-built method that is safer than parsing text or
driving a picker. Use these exact calls.

| Command(s) | Call | Params | Capability | Result / termination | Follow-up |
|---|---|---|---|---|---|
| `new` | `session.mutate` | `operation:"reset"`, `payload:{}`, `request_id`, `expected_revision`, `expected_generation` | `session:control` | mutation receipt | `session.info` for the new id |
| `compress`, `compact` | `session.mutate` | `operation:"compress"`, `payload:{focus?,preview?,partial?,keep_last?}`, `expected_generation` | `session:control` | receipt/result; `preview` is read-only | transcript / `session.stats` for the summary |
| `model` (arg form) | `session.mutate` | `operation:"model"`, `payload:{model, provider?, reasoning?, confirm?}`, `expected_generation` | `session:control` | receipt; may return a selection-guard confirmation to resend with `confirm` | `session.info` |
| `reasoning` | `session.mutate` | `operation:"reasoning"`, `payload:{effort}`, `expected_generation` | `session:control` | receipt | `session.info` |
| `branch` | `session.mutate` | `operation:"branch"`, `payload:{title?,through_message_id?}`, `expected_generation` | `session:create` + `session:control` | receipt with `branched_session_id` | `session.resume` the child |
| `rewind` (arg form) | `session.mutate` | `operation:"rewind"`, `payload:{target_message_id}`, `expected_generation` | `session:control` | receipt | `session.history` |
| `stop` | `session.interrupt` | `{session_id, execution_generation?}` | `session:control` | handle state | none |
| `steer` | `session.steer` | `{session_id, text, execution_generation}` | `session:control`; requires a running turn | `queued` / `rejected` | rejected means submit as the next prompt |
| `bg` | `prompt.background` | `{session_id, text}` | `session:submit` + subscription | `task_id` | `*.complete` event/notification |
| `btw` | `prompt.btw` | `{session_id, text}` | `session:submit` + subscription | `task_id` | `*.complete` event/notification |
| `save` | `session.export` | `{session_id, format, redact?}` (`format`: json/md/html) | `session:read` | rendered content for DSH to write | none |
| `save` (server file) | `session.save` | `{session_id}` | `session:read` | `{file}` in the profile's `sessions/saved/` | none |
| `history` | `session.history` | `{session_id}` | `session:read` | display rows incl. durable `row_id` | none |
| `agents` | `subagent.list` + `process.list` (+ `session.control.read`) | `{session_id}` | `session:read` | rows | poll while work runs |
| `handoff` | `handoff.request` then `handoff.state` | `{session_id, platform}` / `{session_id}` | `session:control` / `session:read` | `queued`; poll until completed/failed | up to 60 s pending, 15 min running |
| `rollback` | `rollback.list` / `rollback.diff` / `rollback.restore` | `{session_id, hash?, file_path?, all?}` | `session:read`; restore `session:control` | result / diff | transcript after restore |
| `tools` (list) | `tools.show` | `{session_id}` | `session:read` | sections of tools | none |
| `plugins` | `plugins.list` | `{}` | `session:read` | plugin rows, load errors | none |
| `reload env` | `reload.env` | `{session_id}` | `session:control` | changed-key count | none |
| `reload mcp` | `reload.mcp` | `{session_id, confirm:true}`; first call without `confirm` returns `confirm_required` | `session:control` | `confirm_required` first, then `reloaded` | retry with `confirm:true` after user approval |
| `reload skills` | `skills.reload` | `{session_id}` | `session:control` | `{updated}` | none |
| `image` | `image.attach_bytes` or `file.attach` | base64 / path or staged upload | `session:submit` | staged path/ref | include the ref in the next submit |
| `title` | `slash.exec` control or `session.mutate` `rename` | `{title}` | `session:control` | output / receipt | none |

`session.mutate` is revision-fenced and idempotent: the bridge must fetch
`session.info` for `expected_revision`, mint a fresh `request_id`, and reuse the
same request id only for a retry of the same logical operation. Policy picks
(`model`, `reasoning`) and transcript rewrites (`reset`, `rewind`, `branch`,
`compress`) also require the current `expected_generation`; a stale generation is
refused rather than applied to a newer turn. A receipt is the termination;
mutations do not stream. `compress` is special: its summarization is an LLM call
outside the session gate, so the request can take as long as a model call.
`model`/`reasoning` are deferred to the next turn if the session is busy; a guarded
target can return a confirmation request instead of a receipt.

`/approve` and `/deny` are not in this table: they answer a pending dangerous-command
prompt by `prompt_id` through `approval.respond` and belong to the interactive class.

### 4.3 Headless fallback

The probe proved a second non-TTY path:

```powershell
hermes chat --resume <session-id> -q "/<name> [args]" --oneshot --format text
```

- Termination is process exit; `--format text` prints the final result, `--format
  stream-json` emits JSON lines (the only streaming form).
- `-q` with text that is **not** a registered command submits a model turn. Never
  use this path for arbitrary text or for a command whose classification is
  `interactive`.
- A configured provider is a hard prerequisite: the first-run setup guard exits 1
  before dispatch even though most commands make no model call.
- Cold start is roughly 2–6 s; pickers cannot be driven; command output is not
  persisted.
- Use it only as a fallback for a `protocol`-classified command when the WebSocket
  path is unavailable. Do not use it to bypass a `pty` classification: it cannot
  provide screen state, and it can re-run a mutation with a new session view.

### 4.4 What streams, what is fetched

| Path | Delivery | Follow-up |
|---|---|---|
| `slash.exec` read/control | one final `exec` response | none |
| `session.mutate` | one receipt/result | revision/info or transcript when the UI needs state |
| `session.history` / `session.export` | one result payload | none |
| `prompt.background` / `prompt.btw` / `review` / `refine` | acceptance + task id/note | events or notification subscription |
| `handoff.request` | queued | `handoff.state` polling |
| `cron run`, `kanban dispatch`, `kanban tail` | may occupy the request for a long time | poll/stream separately, with a long timeout |
| headless `--format stream-json` | JSONL events | none; final `result` event |

The bridge must not assume command output arrives as `session.events`: those are
turn/control events. A command's `exec` output is in the RPC reply.

## 5. PTY-only commands

These 23 commands have no bridge-safe protocol path:

| Group | Commands | Why the protocol path does not exist |
|---|---|---|
| Terminal/screen state | `clear`, `redraw`, `statusbar`, `timestamps`, `config`, `copy`, `paste`, `quit` | Acts on the client's screen, display settings, clipboard, or process lifecycle. The gateway has no equivalent operation, or the operation is meaningless outside the TUI. |
| Host-local resources | `worktree`, `backup`, `journey`, `pet`, `browser`, `wake` | Reads/writes the host git checkout, profile archives, timeline UI, pet assets, a local Chromium CDP endpoint, or the host microphone. `REFUSAL_HINTS` explicitly sends `backup`, `worktree`, and `pet hatch` to a terminal. |
| Model-turn commands without an RPC | `retry`, `undo`, `queue`, `discard` | The command resends or queues a turn, or repairs a local lost-turn queue. There is no command RPC; the only faithful execution is the classic CLI loop. |
| Session/queue control | `start`, `topic`, `sethome`, `mute`, `restart` | `gateway_only`: they belong to messaging platforms or the gateway operator, not a local session. They must be hidden, and refused if invoked. |

Notes:

- `history` looks CLI-only but is `protocol`: `session.history` returns the rows and
  DSH renders them.
- `save` is `protocol` through `session.export`; the bridge writes the file on the
  DSH side, which matches DSH owning memory.
- `handoff` is `protocol` but long-running; it is not a PTY command even though the
  classic CLI offers it.
- A `pty` command may still be run headless for a read-only side effect only after
  explicit review; the classification above is the default, not an invitation to
  scrape.

PTY driver requirements (from the probe and design): start the classic CLI on the
shared session, wait for a readiness marker/stable screen, type one line, press
Enter, wait for a new stable screen, detect prompts that need input, and kill the
process tree on timeout/cancel. Do not assert on help text shape: the TUI's help
panel is not the registry help.

## 6. Interactive commands

| Command | UI | Bridge behavior |
|---|---|---|
| `model` (bare) | Model picker: providers, filter, selection; can trigger confirmation for a guarded target | Relay only if DSH can render the choices; otherwise "Open in CLI". With an explicit model argument, use `session.mutate` `model`. |
| `skin` (bare) | Skin/theme picker or list | "Open in CLI"; with a name, `config.set` `display.skin`. |
| `personality` (bare) | Personality picker/list | "Open in CLI"; with a name, `config.set`. |
| `resume` (bare) | Recent-session table plus a one-shot number selection | "Open in CLI"; DSH session mapping should already own the target id, so do not drive the picker. |
| `rewind` (bare) | Backtrack picker; then an editor/prefill to edit and resend | "Open in CLI"; `/rewind N` can use `session.mutate` `rewind` only after DSH maps N to a message id. |
| `prompt` | `$EDITOR` / `$VISUAL` on a temp markdown file, then sends the composed turn | "Open in CLI"; DSH's composer is the editor. |
| `palette` | Fuzzy command palette | "Open in CLI"; DSH's `/` menu is the palette. |
| `login` | Nous device-code / browser sign-in; waits for approval | Relay the code/link if the flow is text; otherwise open the browser. Never auto-approve. |
| `update` | Confirmation modal, then process relaunch as `hermes update` | "Open in CLI"; never relaunch the gateway from a bridged command. |
| `approve` | Pending dangerous-command confirmation | Relay a yes/no; answer with `approval.respond` and the exact `prompt_id`/generation. |
| `deny` | Same, with an optional reason | Relay; answer with `approval.respond`. |

Subcommand-level interactions that are not separate registry entries:

- `skills install` asks for a name/category on a TTY; the gateway path is
  non-interactive and may install flat or refuse. Treat a bare install as
  interactive.
- `pet hatch` asks for a free-text description and runs image generation; it is
  inside the `pty` `/pet` command.
- `reload mcp` returns `confirm_required` on a call without `confirm:true`; relay the
  confirmation, then retry with `confirm:true`.
- `billing topup` / `billing upgrade` open a portal; bare `billing` is a read.
- `debug upload` shares a report link; `debug` without upload is local text. Treat
  upload as a network action requiring explicit user intent.

## 7. Unknown, absent, and fail-closed policy

1. **Unknown name is never forwarded.** Hermes' gateway already answers an
   unrecognized slash with `unknown_command` instead of sending it to the model
   (`gateway/run_inbound.py::_hm_unknown_slash_reply`); the classic CLI says nothing
   was sent (`hermes_cli/cli_unknown_command.py`). DSH must enforce the same before
   typing into a PTY. A typo must produce an error card, not a model turn.
2. **Absent/partial catalog does not register `/`.** If the catalog cannot be read,
   keep the normal turn route and report that Hermes commands are unavailable. Do
   not advertise a guessed list.
3. **Missing execution mapping fails closed.** A command with no row in this
   document, or a new command from a newer Hermes, is shown as unavailable until
   classified. Do not default it to `pty`.
4. **`gateway_only` is hidden and refused** with the registry reason ("only runs in a
   messaging chat"). It is not a PTY fallback. Exception: `approve`/`deny` are
   registry-gateway-only because the classic CLI has no typed form, but a local
   session's pending approval is answered through `approval.respond`; the bridge
   relays that confirmation (section 6).
5. **`cli_only` requires a real CLI/PTY session.** If the bridge only has the
   gateway route and the command is classified `pty`, hide it rather than running a
   meaningless gateway call.
6. **No shared session means no command.** If the DSH→Hermes session mapping is
   missing, the resume is refused, or the session is a read-only history mount,
   return an error. Do not create a fresh anonymous session: `/status`, `/save`,
   `/diff`, and conversation-aware commands would silently report the wrong
   conversation.
7. **Required arguments are checked before sending.** A command whose bare form is
   only a usage message or a destructive default (`handoff`, `btw`, `bg`, `steer`,
   `image`, `save` without a format, and subcommands that only print usage) must
   show its `inputHint` and stop. The table's path column names the safe form.
8. **A protocol refusal is not retried on PTY.** `unsupported_command`,
   `permission_denied`, `invalid_params`, `profile_mismatch`, and `session_busy` are
   final for that attempt. A transport failure before any response may be retried
   only for a read-only, idempotent call; a mutation requires an explicit user
   retry, because it may have committed before the socket died.
9. **Catalog staleness is visible.** `hermes-probe.mjs --check` fails when the
   committed fixture differs from the installed registry. A stale fixture must mark
   the catalog partial, not silently drop or invent commands.
10. **Setup guard is its own error.** With no provider configured, headless runs
    exit 1 before dispatch. Surface "Hermes is not set up" rather than "command
    failed"; do not retry in a loop.
11. **Timeouts and cancellation kill the process tree.** A cancelled PTY command
    must not leave a CLI child that later writes to `state.db`.

## 8. Catalog scope and invalidation

The catalog is **provider-wide for built-ins, profile/session-scoped for the rest**:

| Source | Scope | Notes |
|---|---|---|
| `COMMAND_REGISTRY` | Hermes version/provider | Static code; same for every profile of that install. 90 entries in the fixture. |
| Plugin commands | Profile home | Loaded by the profile's plugin manager; a profile switch can change the set. |
| Skill commands | Profile home + session workspace | Project-local skills resolve from the session's cwd (`commands.catalog {session_id}` binds that workspace). |
| Quick commands / aliases | Profile config | `quick_commands` in the profile's config; runtime aliases can point at `exec` or another command. |
| TUI/Desktop extras | Surface | `/logs`, `/mouse`, and TUI-only panels such as `/connectors`, `/fortune`, `/grid-test`, `/dialog-test`. Not all are in the registry or in `commands.catalog`. |

`commands.catalog` (and `complete.slash`) is the live discovery call. It requires
`session:read`, accepts an optional `profile` and `session_id`, and returns
`pairs`, `commands`, `sub`, `categories`, `skills`, `plugin_commands`, and a
`warning`/`plugin_discovery_error` when a source failed. A discovery failure is a
partial catalog, not an empty one.

Cache key recommended for the bridge:

```
(hermes_version, profile_home, session_cwd, config_mtime,
 plugin_set_revision, skill_set_revision)
```

Invalidate on any of:

- Hermes version/update (registry or executor changes);
- profile switch (`-p <name>`, `HERMES_HOME`), including a deleted/renamed profile;
- session create/resume when the workspace/cwd differs (project skills);
- plugin install, update, enable/disable, or `reload mcp`;
- skill install, approve/reject, delete, or `reload skills`;
- config edits that affect `quick_commands`, tools/toolsets, MCP servers, or aliases;
- gateway restart or owner-profile restart (runtime state and plugin load errors);
- a fixture `--check` mismatch (catalog drift).

The committed fixture is a **built-in snapshot**: `source: "builtin"` for all 90,
no plugin/skill/quick commands. The desktop fallback
(`apps/desktop/src/lib/desktop-slash-registry.json`) has names and desktop
dispositions only, with empty descriptions and no aliases/hints; treat it as a
partial catalog that can populate names but not a full menu.

## 9. Reserved names and prefixing

DSH owns the names `model`, `goal`, and `compact` (design decision: DSH-native wins).
Hermes has all three; its `compact` is the alias of `compress`.

| DSH-native | Hermes entry | Exposed as | Why |
|---|---|---|---|
| `/model` | `model` | `/hermes:model` | DSH model selection changes the DSH route; Hermes `/model` changes the Hermes session model (picker or `session.mutate`). |
| `/goal` | `goal` | `/hermes:goal` | DSH goal state is authoritative; Hermes' standing goal is a different, session-scoped mechanism. |
| `/compact` | `compact` (alias of `compress`) | `/hermes:compact` | DSH compaction is its own operation; Hermes compaction is an LLM summarization call with different cost/semantics. |
| — | `compress` | `/compress` | Canonical name does not collide; the design keeps other commands native. |

Rules:

- Prefix only a name that collides with a DSH-native command, with the provider id,
  lower-case, colon-separated: `/hermes:<name>`. Everything else keeps its native
  Hermes name, per the design's "other CLI commands keep their native names".
- Hermes canonical `compress` does **not** collide, so it stays `/compress`. Its
  alias `compact` collides with DSH, so it is `/hermes:compact` (resolving to
  `compress`). If the bridge prefers to group the family, it may also expose
  `/hermes:compress` as an alias, but it must not hide `/compress`.
- Prefix any other alias only if it collides with a DSH-native command. Non-colliding
  aliases keep their native names (`/reset`, `/fork`, `/ctx`, `/sb`, …).
- The prefix and alias rewrite happen in the catalog registration, not in the
  gateway: `slash.exec` must still receive the canonical name (`compress`) and the
  unprefixed argument string.
- Never silently route `/hermes:model` to DSH `/model` or vice versa; the state
  ownership is different.

## 10. Commands that start a model turn if sent blindly

`slash.exec` separates execution from turn admission: a prompt command returns
`{"type":"send"}` and the gateway does **not** run it. That is the main safety seam.
The bridge must never submit that `message` unless the user explicitly chose a
prompt command and DSH turn accounting is ready.

| Mechanism | Commands | Effect |
|---|---|---|
| `send` response from `slash.exec` | `plan`, `learn`, `init`, `moa`, `blueprint` (name without slots) | The client submits a normal agent turn with the command's rewritten message. |
| Skill/plugin directive | any runtime-discovered skill or plugin command | Returns a `skill`/prompt directive; submitting it starts a turn. |
| Resend/re-prompt | `retry`, `undo`, `rewind` (after edit) | Replays or edits the last turn and calls the model without new user text. |
| Command-driven turn / prompt argument | `bg`, `btw`, `steer`, `queue`, `goal` (text), `loop` (prompt), `review`, `refine`, `prompt` (after editor), `handoff` (synthetic replay) | The argument is model input; `btw` is a side call, the others can mutate the conversation or schedule future turns. |
| Background/automation | `cron run`, `kanban dispatch`, `kanban specify` | Runs a job/worker prompt, often with tools and a model. |
| LLM summarization | `compress`, `compact` | Not a conversation turn, but a paid model call that rewrites context. `--preview`/`--dry-run` is read-only. |
| Image model | `pet hatch` | Generates images; not a conversation turn. |
| Network/identity side effects | `login`, `billing topup/upgrade`, `update`, `debug upload`, `usage reset` | Browser/portal/relaunch/upload/credit actions; require explicit intent even when no model turn. |

Safe-by-default examples that make no model call: `status`, `context`, `whoami`,
`help`, `version`, `profile`, `diff`, `toolsets`, `bundles`, `skills` read,
`memory` pending, `suggestions` read, `insights`, `usage` read, `title`, `save`,
`history`, `platforms` read, `autoprune` status.

`/model` can probe the provider/model catalog (network, no completion); it does not
start a turn. `/compress` is the notable "looks like a read but is not" command:
it needs a provider and makes an LLM call.

## 11. Evidence map and open questions

Evidence anchors:

- Registry and metadata: `hermes_cli/commands.py::COMMAND_REGISTRY`,
  `CommandDef.execute`, `resolve_command`, `GATEWAY_KNOWN_COMMANDS`.
- Local-session verdict and dispatch: `gateway/session_commands.py`
  (`command_verdict`, `execute_command`, `_READ_COMMANDS`, `_CONTROL_COMMANDS`,
  `_HANDLER_CONTROLS`, `_PROMPT_COMMANDS`, `_SETTING_COMMANDS`,
  `_APPROVAL_COMMANDS`, `REFUSAL_HINTS`).
- Protocol methods: `gateway/session_controls.py` (handlers map),
  `gateway/session_mutations.py`, `gateway/session_busy_controls.py`,
  `gateway/session_tui_ops.py`, `gateway/session_ancillary.py`,
  `gateway/session_handoff.py`, `gateway/session_config.py`,
  `gateway/session_tui_side.py`.
- Catalog scope: `tui_gateway/command_discovery.py::command_catalog` and
  `gateway/session_discovery.py::discover_commands`.
- Interactive UI: `hermes_cli/cli_commands_mixin.py` (`resume`, `prompt`, `skin`,
  `personality`, `update`, `login`), `hermes_cli/cli_backtrack.py::_handle_rewind_command`,
  `hermes_cli/commands_completion.py::_PICKER_COMMANDS`.
- Model turns/compression: `gateway/slash_commands_session.py`
  (`_handle_compress_command_inner`, `_handle_retry_command`,
  `_handle_undo_command`), `gateway/run_inbound.py`
  (`_hm_dispatch_idle_commands`, `_hm_unknown_slash_reply`).
- Probe observations: `hermes-session-probe.md` sections 2–7.

Open questions to verify before implementation:

1. Does the Desktop/Ink surface open a real picker for bare `/skin` and
   `/personality`, or only print the list the classic CLI prints? The completion
   table marks them pickers; the classic handler prints a list. If they are lists,
   they can be `protocol` with no "Open in CLI" detour.
2. Is `tools disable|enable` ever exposed over the gateway (it writes local config
   and resets the CLI session), or is `pty` the only faithful path? The current
   table treats `tools` as protocol for listing and notes the mutation caveat.
3. `skills install` without a name prompts on a TTY; confirm the gateway's
   non-interactive behavior (flat install vs refusal) before deciding whether the
   bridge can offer it at all.
4. `handoff` is long-running (60 s pending / 15 min running). Confirm the bridge's
   long-command approval and timeout policy before enabling it.
5. `compress` cost/consent: the bridge should confirm before a context rewrite, even
   though the command is `protocol`.
6. `voice` state is protocol, but audio capture/playback is client-local. Confirm
   whether a bridged `/voice on` is meaningful in DSH or should be hidden.
7. `debug upload` privacy notice/consent: confirm the user-facing prompt before
   enabling the upload subcommand.
8. `platforms pause|resume` is messaging-only; keep the read `platforms` visible and
   refuse the mutations with the registry reason.
9. Headless `-q` command output is not persisted; the bridge must render it from
   stdout and must not expect a transcript row.
10. No provider means no headless run. The gateway route may still work for reads
    when a gateway is already running; verify per deployment.
