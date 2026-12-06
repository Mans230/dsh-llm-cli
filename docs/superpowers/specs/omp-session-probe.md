# OMP catalog and shared-session probe

Date: 2026-12-06
Task: OMP1 (command-bridge)
Environment: Windows Server 2022, OMP `19.4.5` (`%LOCALAPPDATA%\omp\omp.exe`), RPC protocol v1/v2
Scope: read-only probe. No account was signed in or out, no live config was
changed, no production code was touched.

## Verdict

- **Catalog: works with no session.** `omp --mode rpc --no-session` answers
  `get_available_commands` with the full slash catalog (50 builtin commands
  plus 27 user-sourced commands on this host). Names, aliases, descriptions,
  input hints, subcommands and `source` are all present.
- **Shared sessions: works in both directions.** A session created by the
  headless `-p --mode json` turn is opened by the TUI with the same id, file
  and messages. A session created in the TUI is resumed by `-p --resume` and
  keeps its history. RPC (`--mode rpc --resume <id>`) reads the same session
  and appends to it.
- **Protocol is stronger than the design assumed.** RPC can execute builtin
  slash commands in the shared session (`prompt` with `/command`) and streams
  their output as `command_output` events. The PTY is only needed for
  TUI-only commands and interactive UI.

## 1. Catalog

### Command line

```
omp --mode rpc --no-session
-> {"type":"get_available_commands","id":"catalog"}
```

The response arrives twice: once as an unsolicited
`available_commands_update` event at startup and once as the correlated
`response`. The catalog is identical in both. `test/probes/omp-probe.mjs`
regenerates the sanitized fixture at `test/probes/fixtures/omp-commands.json`.

### Shape

```
{ name, aliases?, description, input?: { hint }, subcommands?: [{ name, description, usage? }], source }
```

- `source` values observed: `builtin` (50), `skill` (22), `extension` (1),
  `custom` (3), `file` (1).
- `aliases` are extra names: `model` -> `models`, `wt` -> `worktree`,
  `plugins` -> `plugin`, `force` -> `force:`.
- `input.hint` is the argument hint (`"[model]"`, `"[info|delete|pin …]"`);
  `subcommands[].usage` is per-subcommand usage and is often absent.
- There is no `execution` field; the driver must classify commands itself.
- `help` is **not** in the catalog (see §4), even though the TUI has `/help`.
- Skill entries are named `skill:<name>`; custom and file commands look like
  ordinary commands, so `source` is the only way to tell them apart.

Sanitization: the fixture keeps builtin commands verbatim, replaces absolute
paths with `<path>`, and drops the skill/extension/custom/file entries (they
are the user's, and vary per machine) while recording their counts in
`excludedSources`. `--all` keeps them with paths redacted.

## 2. Shared session

### 2.1 Headless turn creates a resumable session

```
omp -p --mode json --session-dir %TEMP%\omp-session-probe --no-title "Reply with OK and nothing else."
```

- Exit code `1`, because the request failed with HTTP 403 (see §5), but the
  session was created and written anyway.
- First NDJSON line names the session:

  ```json
  {"type":"session","version":3,"id":"01a24c22-a49a-720d-b61a-99ee8c5df4ab","timestamp":"2026-12-06T16:14:28.506Z","cwd":"%TEMP%\\omp-session-probe"}
  ```

- File created: `%TEMP%\omp-session-probe\2026-12-06T16-14-28-506Z_01a24c22-a49a-720d-b61a-99ee8c5df4ab.jsonl`
  (naming: `<ISO timestamp>` + `_` + `<session uuid>` + `.jsonl`, directly in
  `--session-dir`).
- `--session-dir` is storage only; it does not change the process cwd. The
  session records the cwd it was started in.

### 2.2 TUI resumes the headless session

```
omp --resume 01a24c22-a49a-720d-b61a-99ee8c5df4ab --session-dir %TEMP%\omp-session-probe
```

PTY (120x40), ready marker `pi >`, then `/`, `session info`, Enter. The panel:

```
| Session Info |
| File: %TEMP%\omp-session-probe\2026-12-06T16-14-28-506Z_01a24c22-....jsonl |
| ID: 01a24c22-a49a-720d-b61a-99ee8c5df4ab |
| Local: %TEMP%\omp-session-probe\2026-12-06T16-14-28-506Z_01a24c22-...\local |
| Messages: User: 1  Assistant: 0  Tool Calls: 0  Tool Results: 0  Total: 1 |
| Provider: opencode-zen / claude-opus-5 / anthropic-messages |
```

The id and file match; the headless user turn is visible in the transcript.
`Assistant: 0` is accurate: the failed 403 turn has an empty-content assistant
message (present in the JSONL, not counted as a message). `/session info` also
works after RPC has appended turns (it then showed `User: 2, Total: 2`), so the
TUI reads writes made by other processes.

### 2.3 RPC attaches to the same session

```
omp --mode rpc --session-dir %TEMP%\omp-session-probe --resume 01a24c22-a49a-720d-b61a-99ee8c5df4ab
```

`get_session_stats` response (abridged):

```json
{"sessionFile":"%TEMP%\\omp-session-probe\\2026-...jsonl",
 "sessionId":"01a24c22-a49a-720d-b61a-99ee8c5df4ab",
 "userMessages":1,"assistantMessages":0,"toolCalls":0,"toolResults":0,"totalMessages":1}
```

Also verified in the same process:

- `get_messages` returns the transcript messages (user/assistant with
  `attribution` and timestamps).
- `get_entries` returns the raw append-only entries (model changes, thinking
  level, `session_activation`/`session_exit`, messages) that the TUI also
  shows.
- `get_state` returns model, thinking level, `sessionFile`, `sessionId`,
  `messageCount`, queue state, `isStreaming`, `isCompacting`, and the full
  system prompt (do not log it).

### 2.4 Reverse: TUI creates, headless resumes

```
omp --session-dir %TEMP%\omp-session-probe-tui --session-id 08bbd3bb-636f-43ea-9940-62f3e1d8245b
# typed in the TUI: "Hello from the TUI. Reply OK."
omp -p --mode json --session-dir %TEMP%\omp-session-probe-tui --resume 08bbd3bb-636f-43ea-9940-62f3e1d8245b "Second message from headless."
```

- The TUI created `2026-12-06T16-21-04-214Z_08bbd3bb-....jsonl` under the custom
  `--session-dir` because `--session-id` was given (a lowercase UUID).
- The headless resume emitted `{"type":"session",...,"id":"08bbd3bb-..."}` and
  appended its turn to the same file.
- `get_session_stats` afterwards: `userMessages: 2`; `get_messages` returned
  both texts, including the TUI one verbatim. The TUI's inline autocorrect
  flashes (`TUITION`, `OKLAHOMA` in the raw screen) are display-only and did
  not alter the stored message.

### 2.5 Write model

Every process appends to the single JSONL: `session_activation` /
`session_exit` entries bracket each run, then messages. Nothing is copied or
forked. Two writers at once were not tested; the bridge should serialize (the
protocol even exposes `get_session_lease`, plus `session_busy` errors on
mutations such as `clear_context`).

## 3. RPC surface relevant to the bridge

Observed working RPC commands (JSON-lines, one object per line):

| command | notes |
| --- | --- |
| `prompt` | submit a prompt; slash commands run the builtin handler first |
| `steer`, `follow_up`, `abort`, `resume`, `abort_and_prompt` | queue/control |
| `open_session` | attach by `sessionDir` + `sessionId`, or newest non-empty |
| `switch_session`, `new_session`, `branch`, `fork`, `clear_context` | session lifecycle |
| `get_state`, `get_session_stats`, `get_messages`, `get_entries`, `get_tree` | read state/history |
| `get_available_commands` | catalog |
| `set_model`, `cycle_model`, `get_available_models`, `get_model_picker` | model |
| `set_thinking_level`, `cycle_thinking_level`, `get_available_thinking_levels` | thinking |
| `compact`, `export_html`, `goal`, `set_todos` | protocol equivalents of slash commands |
| `get_logout_accounts`, `logout` | already used by the plugin |

### `/command` through `prompt`

```
{"type":"prompt","id":"p_1","message":"/session info"}
-> event {"type":"command_output","text":"Session: 01a24c22-...\nTitle: undefined\nCWD: ..."}
-> response {"id":"p_1","command":"prompt","success":true,"data":{"agentInvoked":false}}
```

- Builtin commands run locally: output arrives as one or more
  `command_output` events, the `prompt` response carries
  `agentInvoked: false`, and **no `prompt_result` follows**. A driver must
  treat the response as the end of a local command; waiting for
  `prompt_result` hangs.
- `/security status` returned `Security is disabled. Enable security.enabled
  before using /security.` over RPC. This contradicts the design's assumption
  that `/security status` is TUI-only.
- `/help` is not a registered builtin. RPC fell through to a normal model
  turn: `agent_start`, a user message containing `/help` written to the
  session, then the 403. That is a real hazard: an unknown slash command sent
  through `prompt` silently becomes a billed conversation turn.
- `/session info` over RPC prints a short summary without message/token
  counts. Use `get_session_stats` for the numbers; the rich panel is TUI-only.
- RPC may emit `extension_ui_request` frames (`setWidget` was seen for the
  `autoresearch` extension even with `--no-session`). A bridge must ignore or
  answer them; `--no-ui` runs extensions headless but keeps rpc-ui tool UI.

## 4. TUI-only commands

Absent from `get_available_commands` but present in the TUI slash menu:
`help`, `new`, `resume`, `settings`, `setup`, `plan`, `pause`, `login`,
`logout`, `clear`, `quit`, `exit`, `vibe`, `goal`, `secrets`, `skill`.
(`goal` and `clear` have RPC equivalents: the `goal` command and
`clear_context`.)

Verified: `/help` has no RPC path (treated as a model prompt). The others were
not executed because they mutate the session, open UI, or quit. None of them
require an existing session; they are TUI commands because they drive the
terminal UI. The conversation-aware builtins (`/compact`, `/security`,
`/session`, `/export`, `/todo`, …) do work over RPC in a resumed session.

## 5. Blockers and limits

- **403 on the only configured provider.** Default
  `openai-codex/gpt-6.1-sol` is unavailable; OMP falls back to
  `opencode-zen/claude-opus-5`, whose stored key returns
  `403 {"type":"error","error":{"type":"permission_error","message":"Workspace access denied"}}`
  (credential 3). Because of that this probe never produced a successful
  assistant message.
- Consequently the assistant half of "same messages" is proven only by the
  session file/append-only entries, not by a real answer. `assistantMessages`
  stayed `0`; the failed assistant message exists in the JSONL with empty
  content.
- Conversation-aware commands that call a model (`/compact`, `/goal`) were not
  run end to end. The host's user-defined `custom` commands were excluded from
  the fixture and were not exercised.
- No simultaneous TUI + RPC writer test. Leases exist but were not exercised.
- PTY extraction of the `/session info` panel needs a headless terminal
  emulator (`@xterm/headless`) because the panel is an overlay; raw ANSI
  scraping is brittle at narrow widths.

## 6. Implications for the design

1. **Turn adapter:** stop passing `--no-session`. Pass
   `--session-dir <dsh-state>/omp/<dsh-session-id>` and capture the id from the
   first `session` event; persist it in the DSH session mapping. Resume later
   turns with `-p --mode json --resume <id> --session-dir <dir>`.
2. **Execution driver, protocol first:** use a short-lived
   `omp --mode rpc --session-dir <dir> --resume <id>` and send
   `{"type":"prompt","message":"/<command> <args>"}` for builtin commands.
   Collect `command_output`; stop on the `prompt` response. Fall back to the
   PTY only for the TUI-only list and for commands that need a picker/editor
   (`extension_ui_request` with `select`/`editor`/`ask`), returning
   `needsInput` instead of hanging.
3. **Unknown slash commands are dangerous over RPC.** Only send names present
   in the catalog, or the command becomes a model turn that appends to the
   session. Classify `help`/`new`/`settings`/`login`/`quit` as TUI-only.
4. **Catalog mapping:** `input.hint` -> `inputHint`, `subcommands[].usage` ->
   `subcommands[].usage`, keep aliases. Normalize or extend `source` for
   `extension` and `file` (the design's enum has only
   builtin/plugin/skill/custom).
5. **Serialization:** one writer per CLI session. Prefer one long-lived RPC
   process per DSH/provider session (`open_session` + `prompt`) so turns and
   commands share a single writer and event loop; otherwise serialize
   `-p` turns and RPC command runs.
6. **Session info:** use `get_session_stats` for message counts; `/session
   info` over RPC is a reduced text summary.

## 7. Reproduction

- Catalog: `node test/probes/omp-probe.mjs` (writes
  `test/probes/fixtures/omp-commands.json`).
- Session steps: commands in §2.1–§2.4. The PTY helper used the throwaway
  `lab/tools/pty-spike` install of `node-pty`; it is not committed here.
- Temp artifacts (not part of the repo):
  `%TEMP%\omp-session-probe\` and `%TEMP%\omp-session-probe-tui\`.
