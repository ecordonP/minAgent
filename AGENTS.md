# AGENTS.md

## Project Overview

MinAgent is a small terminal coding agent for the directory from which it is started. It connects to an OpenAI Chat Completions compatible endpoint (typically local llama.cpp), streams the model response as it arrives, and gives the model workspace tools for reading, searching, and changing files.

Node.js 22 or later, ES modules (`.mjs`), no `package.json` and no runtime dependencies.

## Project Architecture

```
MinAgent/
├── .env / .env.example     # Configuration, read from the MinAgent install directory
├── .minagent/              # mcp.json (MCP servers) and sessions/ (saved conversations); both git-ignored
├── minagent.cmd / .ps1     # Windows launchers
├── src/
│   ├── minagent.mjs        # Entry point: TUI, slash commands, tool dispatch
│   ├── cli.mjs             # Command-line options (-p, --json, --stdin, --plan, --yolo, --persistent, --worktree)
│   ├── worktree.mjs        # createWorktree(): isolated Git copy, its changes, apply, discard
│   ├── command-scope.mjs   # outsideReference(): what a command names outside the working directory (YOLO)
│   ├── explore.mjs         # exploreWorkspace(): read-only subagents behind the explore tool
│   ├── background.mjs      # createBackgroundProcesses(): background: true, check_process, /processes
│   ├── sandbox.mjs         # createSandbox(): run commands with bubblewrap, on Windows through WSL (TERMINAL_SANDBOX)
│   ├── sandbox-runner.py   # Runs inside Linux: overlay, seccomp filter, copy of the changes back to the workspace
│   ├── port-relay.mjs / .py # createPortRelay(): /localhost, carries sandbox connections to servers on this computer
│   ├── persistent.mjs      # runPersistentGoal(): continue a goal until completed, blocked, or stopped
│   ├── ui.mjs              # Terminal presentation: colors, bubbles, panels, tool headers, diffs, autocomplete panel
│   ├── change-view.mjs     # Ctrl+O change view and tool-result display
│   ├── approvals.mjs       # Edit (EDIT_MODE=ask) and MCP approvals, "always" choices
│   ├── tools.mjs           # Tool schemas, plan tools, build/plan filter, and the tool runner (checkpoints, dispatch)
│   ├── system-prompt.mjs   # System prompt sections (base, AGENTS.md, summary, inventory, plan mode)
│   ├── conversation.mjs    # Messages, compacted summary, context window, token estimates, pruning
│   ├── agent-turn.mjs      # runAgentTurn(): model/tool loop for one turn, UI via callbacks
│   ├── repeat-guard.mjs    # createRepeatGuard(): identical calls without progress are warned about, then refused
│   ├── tool-arguments.mjs # invalidArgumentsError(): checks a call against its schema before it runs
│   ├── status-bar.mjs     # createStatusBar(): fixed last row of the terminal
│   ├── type-ahead.mjs     # createTypeAhead(): messages written while the model works
│   ├── model-output.mjs    # findTextToolCalls() and createRepetitionDetector(): calls written as text, endless repetition
│   ├── diff.mjs            # Line diffs shown after edit_file/write_file
│   ├── activity.mjs        # Self-updating activity line while a request has no visible output
│   ├── read-tracker.mjs    # Repeated read_file detection and read evidence before edits/writes
│   ├── evaluation.mjs      # evaluateModel(): fixed tasks in temporary workspaces, JSON metrics
│   ├── evaluation-hard-tasks.mjs # Harder tasks, checked with code hidden from the model
│   ├── config.mjs          # .env loading and validation
│   ├── workspace.mjs       # Workspace boundaries, file tools, search_files, inventory, AGENTS.md loading
│   ├── openai.mjs          # SSE client, tool-call reassembly, reasoning deltas, one-hour timeout
│   ├── context.mjs         # Token estimation and compaction cut points
│   ├── sessions.mjs        # Saved sessions for /resume; workspaceKey()
│   ├── input-history.mjs   # Prompt history per workspace (.minagent/history)
│   ├── user-command.mjs    # !command parsing, run, and note for the model
│   ├── checkpoints.mjs     # In-memory file checkpoints for /undo
│   ├── verification.mjs    # VERIFY_COMMAND run and failure report for the model
│   ├── todos.mjs           # update_todos tool and the session task list
│   ├── i18n.mjs            # Interface texts (en/es) and t(); UI_LANGUAGE
│   ├── metrics.mjs         # In-memory session statistics for /metrics
│   ├── attachments.mjs     # @ file and image attachments
│   ├── image.mjs           # PNG/JPEG/GIF/WebP signature detection
│   ├── editor.mjs          # Multiline input, paste handling, / and @ autocomplete
│   ├── readline-adapter.mjs # Isolated access to readline internals
│   ├── markdown-terminal.mjs # Streaming Markdown rendering
│   ├── terminal-text.mjs   # Width-aware wrapping (emoji, CJK)
│   ├── terminal-command.mjs # run_terminal and approval
│   ├── processes.mjs       # Process-tree termination
│   ├── secrets.mjs         # redactLikelySecrets() and approvalPreview()
│   ├── skills.mjs          # Local skill discovery and load_skill
│   ├── mcp.mjs             # MCP stdio / Streamable HTTP transports; per-server "tools" allowlist, ${VAR} in HTTP headers
│   └── init-project.mjs    # File selection for /init
├── scripts/
│   └── evaluate.mjs        # node scripts/evaluate.mjs --live: live model evaluation
└── tests/
    ├── agent.test.mjs
    ├── core.test.mjs
    ├── resilience.test.mjs # Repeated calls, calls written as text, endless output, pinned requests
    ├── tool-arguments.test.mjs
    ├── status-bar.test.mjs
    ├── worktree.test.mjs   # Real Git repositories in temporary folders
    ├── explore.test.mjs    # Subagents with scripted completions
    ├── background.test.mjs # Real background processes
    ├── sandbox.test.mjs    # Real sandbox; skipped where WSL or bubblewrap is missing
    ├── headless.test.mjs   # Runs a copy of the whole app with -p against a local fake endpoint
    └── mcp.test.mjs
```

### How the pieces connect

- `minagent.mjs` holds module-level state (`tools`, config, feature state) and wires the modules. The conversation lives in `createConversation()` (`conversation.mjs`): `messages` (system prompt first), `compactedSummary`, the context window with its compaction budgets (`budget`), and the endpoint's latest `prompt_tokens` used to calibrate `estimateTokens()`. `tools` starts as `BUILTIN_TOOLS` (`tools.mjs`) and gains `RUN_TERMINAL_TOOL`, skill tools, and MCP tools at startup; add a built-in tool's schema to `BUILTIN_TOOLS` and its case to `dispatchTool()`. `executeTool()` delegates to `createToolRunner()` (`tools.mjs`), which checkpoints `write_file`/`edit_file`/`delete_file` targets, then `dispatchTool()` routes built-in tools to `workspaceAccess`, `run_terminal` to `terminal-command.mjs`, skills to `skills.mjs`, and any other name to MCP (y/N/always approval).
- `requestAssistantTurn()` in `minagent.mjs` wires terminal callbacks into `runAgentTurn()` (`agent-turn.mjs`), which has no UI or global state: up to `MAX_TOOL_ROUNDS` (default 50) tool rounds per turn, then one tool-free summary request (`toolChoice: "none"`) instead of an error; 16 tool calls per response (later ones are dropped from the history and the last result asks for them again); one retry for an empty response; up to `MAX_OUTPUT_LIMIT_RETRIES` (2) retries after a response cut at the output limit (`finish_reason: "length"` throws with `outputLimitExceeded`, `completionTokens`, `discardedToolNames`; `outputLimitNote()` asks for shorter output, joined to a trailing user message so no two user messages are adjacent); cancellation of remaining calls on `Esc`, denial detection, and tool images as a follow-up user message. Before each round, `beforeRound` reloads `AGENTS.md` (and the inventory when enabled) and compacts automatically if needed.
- Context limits: `OPENAI_CONTEXT_WINDOW` is `auto` (`contextWindowLimit` null) or an upper limit; `chooseContextWindow()` (`config.mjs`) combines it with llama.cpp's `n_ctx` and `errorContextCap`. `syncServerProps()` reads `openAiClient.serverProps()` (`/props`) at startup (`reconcileContextWindow()`), on round 0 of each turn when `/props` answered before, after `/model`, and in `/context`; `updateContextWindow()` applies the result and `announceContextChange()` prints it. `/props` also gives its `model_alias` (llama-server `--alias`) becomes the displayed model name via `modelLabel()` while `OPENAI_MODEL` stays the requested id. `parseContextLimitError()` tags "prompt too long" HTTP errors with `contextLimitExceeded`, `contextSize`, and `promptTokens`; `callChatCompletions()` adopts them (`errorContextCap`, kept while `/props` reports the same `n_ctx`, and `conversation.recordPromptTokens()`), and `requestStreamedCompletion()` force-compacts and retries once.
- One session-wide `createReadTracker()` (`read-tracker.mjs`): a `read_file` for lines already returned from an unchanged file (same SHA-256) gets a short "Already read" note instead of the text (`repeatedRead: true`, not counted in `/metrics`). The same record is the read evidence: `withReadEvidence(readTracker, executeTool)` wraps the model's calls (`executeTrackedTool()` in `minagent.mjs`, and `evaluation.mjs`); `checkChange()` refuses `edit_file` on an existing file whose current version (SHA-256) was not read, or whose exact `old_text` lines lie outside the read ranges, and `write_file` unless every line was read; the error text starts with `<path> was not changed:`. `recordChange()` marks the model's own result as known (`changedByModel`, further edits allowed) without marking lines as returned. `trackedFileCall()` maps `read_plan`/`write_plan` to their `plans/` path, and text attachments add their lines via `rememberLines()` (`lines` on the `attached` event). `/init` calls the tool runner directly and is not checked. `readTracker.clear()` runs in `replaceConversation()` (compaction, `/resume`), `/new`, and after pruning.
- Kept history always has a plain-text user message: Qwen chat templates raise "No user query found in messages" without one, and compaction can cut inside a long tool turn. `conversation.replace()` runs `withUserAnchor()` (`context.mjs`), which prepends a `[MinAgent note: …]` user message when none is left; automatic compaction passes `{ continuingTurn: true }` so the note quotes the cut-off request (up to 4,000 characters) and becomes the turn message for pruning. `/resume` of an older session gets a generic note.
- Automatic compaction (`compactAutomaticallyIfNeeded()`) runs past 85% of the window (`compactionThresholdTokens`), in `beforeRound` and after the final answer (`turnFinished`), and is forced when a response filled the rest of the window. When the kept round still does not fit, shortens its tool results (`shortenToolResults()`). `joinUserMessages()` joins consecutive user messages in the request only; the history keeps them.
- `connectMcpServers()` connects all servers in parallel (`connectServer()`), then registers their tools in configuration order; servers past the tool limit are closed and reported as skipped.
- Commands and stdio MCP servers get `childEnvironment()` (`config.mjs`): the process environment without variables loaded from `.env`.
- Pruning: `beforeRound` calls `pruneOldToolResultsIfNeeded()`, which uses `conversation.pruneIfNeeded()`: past 50% of the context window, `pruneOldToolResults()` (`context.mjs`) replaces tool results of 2,000+ characters before the message passed to `conversation.startTurn()` with one-line notes and resets the usage calibration.
- Modes (`AGENT_MODES`, in `Tab` order: plan, build, yolo, persistent): `agentMode` is `build` (every configured tool) or `plan` (only `PLAN_MODE_TOOLS`: read/list/search/find, `update_todos`, and the plan-only `PLAN_TOOLS` `read_plan`/`write_plan`, limited by `planFilePath()` to `plans/<name>.md`; skills, MCP, `run_terminal`, and file-changing tools are hidden and blocked). `Tab`/`Shift+Tab` at the main prompt calls `cycleAgentMode()` in `main()` (ignored during requests and approval questions; the key is renamed so readline inserts nothing); `/mode <name>` sets one (`edit` is an alias). The prompt starts with a badge such as ` BUILD ` (`promptText()`), redrawn on change; the status line does not show the mode. The model is told with the next user message only if the mode differs from `modeSeenByModel`. `write_plan` runs as `write_file`, so it gets the same approval, checkpoint, and diff.
- The tool runner enforces plan mode (`PLAN_MODE_TOOLS`; `activeTools()`, via `toolsForMode()`, is what requests and token estimates use), then `approvals.requestChange()` for `EDIT_MODE=ask` (diff from `workspaceAccess.previewEdit()` or the current file; `y`/`n`/`a`, other text becomes feedback for the model), then `executeApprovedTool()` with checkpoints. `createApprovals()` (`approvals.mjs`) also owns MCP approval (`approveMcpCall()`, skipped when `mcpMode` is `auto`), skill approval (`approveSkillCall()`, called by `dispatchTool()` for `load_skill`/`read_skill_resource` when `skillsMode` is `ask`), and the "always" sets, including `terminalCommands` passed to `terminal-command.mjs`.
- Attachments: `path:start-end` (or `@path:start-end` typed) attaches only those lines (`lineRangeFor()` in `attachments.mjs`).
- `executeTool()` returns `{ toolText, displayText, diffLines }` for successful `edit_file`/`write_file`: the model gets `toolText` only. `changeView.printToolResult()` (`createChangeView()` in `change-view.mjs`) remembers the diff (latest 50 changes, tagged by turn via `beginTurn()`) and prints it only while the change view is open: `Ctrl+O` calls `toggle()` (opening reprints the latest turn's changes); `keypressCapture` renames the key to `unbound` so readline ignores it. Output triggered while a request streams is queued until `changeView.flush()`, and at the prompt the input line is redrawn.
- The system prompt is built from named sections in `system-prompt.mjs`: `buildBaseSystemPrompt()` once at startup, then `composeSystemPrompt()` from `refreshSystemPrompt()` whenever AGENTS.md, the summary, the inventory, or the mode changes; `/context` reports tokens per section.
- Extra request fields: `createOpenAiClient({ requestFields })` and `setRequestField()` add sampling values, `chat_template_kwargs` (`/think`), and `cache_prompt` (set by `reconcileContextWindow()` when `/props` answers). A field the endpoint rejects by name with HTTP 400/422 is dropped for the process (`onRejectedField` warns). `beforeRound(signal, { round })` refreshes the inventory only on round 0 so the system prompt, and llama.cpp's prompt cache, stay stable within a turn.
- Repeat guard (`repeat-guard.mjs`): one per `runAgentTurn()`. `check()` refuses a call after `REPEAT_LIMIT` identical results; `record()` counts results and resets on progress (a never-seen result from a tool that can change something). Read-only tools always run and are judged by their result, because a file may change outside; MCP tools are only warned about. Reset when compaction removes the oldest recorded result. A new built-in tool that changes something belongs in `REFUSED_TOOLS`, a read-only one in `READ_ONLY_TOOLS`.
- Tool calls written as text: `complete()` turns them into `message.tool_calls` (`withTextToolCalls()`), so they pass through the same checks as any call; only complete calls to an offered tool, at the end of the text and outside a code block. `payload.malformedToolCall` makes `runAgentTurn()` ask once more.
- Endless repetition: `readStreamingResponse()` throws with `repeatedOutput` when the tail is one repeated block; `runAgentTurn()` retries once.
- Compaction summary: `pinRequests()` keeps the first and latest summarized requests in an `<original-requests>` block at the start of `compactedSummary` (so sessions need no new field) and takes it out before the next summary. `usableCutSummary()` keeps a summary cut at its output limit (`error.partialText`). `complete()` accepts `requestFields` for one request, used to turn thinking off.
- Arguments: `invalidArgumentsError()` (`tool-arguments.mjs`) checks each call against its schema before it runs (required, type, limits, enum, unknown names; only required ones for MCP) and converts values that only have the wrong JSON type, such as `"20"`. It covers the schema keywords that the built-in tools use: add a new one there. A failed `edit_file` calls `readTracker.forget(path)`.
- Reasoning-only answers: `readStreamingResponse()` returns the reasoning text in `payload.reasoning` (never in the message); when a reply has no text and no tool calls, `runAgentTurn()` uses that reasoning as the answer.
- Tool arguments: `readStreamingResponse()` repairs malformed JSON with `repairToolArguments()`, except an unclosed string (a cut-off call must not run with truncated text); arguments that still fail become a tool error for the model, and the recorded call is reset to `{}` so the history stays valid.
- Activity line: `callChatCompletions(messages, { activityLabel, reasoningVisible })` creates `createActivityIndicator()` (`activity.mjs`), fed by the client's `onProgress` events (`readStreamingResponse()`: llama.cpp `prompt_progress`, reasoning, tool-call argument growth). It stops at the first visible text or reasoning and is cleared before retry warnings; `activityHints()` adds `Esc` and, once files changed, `Ctrl+O`. `return_progress: true` is set with `cache_prompt` when `/props` answers.
- All model requests go through `callChatCompletions()`, which also records `/metrics` data. The client requests `stream_options.include_usage` and drops it for the rest of the process if the endpoint rejects it with HTTP 400/422. HTTP 429/500/502/503/504 are retried up to 3 times (Retry-After honored, otherwise ~1/2/4 s, max 30 s) through `onRetry`, which prints a warning and feeds `/metrics`.
- Verification: `runAgentTurn({ verify, maxVerifyRetries })` calls `verify(signal)` after each final answer; `{ ok: false, report }` is pushed as a `[MinAgent note: …]` user message and the loop continues, up to `VERIFY_RETRIES` times. `verifyTurnChanges()` (`minagent.mjs`) returns null unless `verifyCommand` is set, a `FILE_CHANGE_TOOLS` call succeeded this turn (`turnChangedFiles`), and the mode is build; it runs `runVerification()` (`verification.mjs`, on `runShellCommand()` from `terminal-command.mjs`). A failure left at the end of the turn becomes a `pendingModelNotes` entry.
- Task list: `update_todos` (`todos.mjs`, in `BUILTIN_TOOLS`, allowed in plan mode) replaces `todoList` through `createToolRunner({ todoList })`. `todoPromptText` feeds the "Task list" system section but is synced only on round 0 and in `replaceConversation()`, so the prompt stays cache-stable within a turn. Saved with the session (`todos`), restored by `/resume`, cleared by `/new`.
- Interface language: every text people read goes through `t(key, params)` (`i18n.mjs`, `{name}` placeholders, English fallback); `setLanguage()` runs in `initializeConfiguration()`. Slash commands carry `descriptionKey` and `commandMenuEntries()` resolves it on demand. Text the model reads (system prompt, tool results, `[MinAgent note: …]`, denial strings matched by `isDenial()`) stays English; add new interface texts to both languages, which a test checks.
- Each user turn (and `/init`) is wrapped in `checkpoints.beginTurn()`/`endTurn()`; `/undo` restores the latest group and queues a note in `pendingModelNotes` that is prefixed to the next user message.
- Every file tool goes through `createWorkspaceAccess()` in `workspace.mjs`; new file tools must too.
- The conversation is saved by `saveCurrentSession()` after each turn, `/compact`, `/init`, `/new`, and `/resume`.
- `!command`: `parseUserCommand()` is checked in `main()` before slash commands; `runUserShellCommand()` runs it through `runUserCommand()` (`user-command.mjs`, `runShellCommand()`, 300 s, no approval, any mode), prints the output, and pushes its `note` (last 8 KiB, `redactLikelySecrets()`) to `pendingModelNotes`.
- `Esc` aborts `activeModelOperationController` during any operation except while `approvalPending` (questions go through `approvalTerminal`). `run_terminal` and MCP calls (`getSignal` in `createToolRunner()`) receive its signal. A stopped `runShellCommand()` returns after `STOP_GRACE_MS` even if a background process holds its output (`outputLeftOpen`).
- Status bar: `createStatusBar()` (`status-bar.mjs`) keeps the last row out of the scroll region and wraps `stdout.write` to redraw it after anything that erases to the end of the screen; `statusBarText()` is polled every 500 ms, so state changes need no call. The terminal has one saved cursor position: a draft uses it (`typeAhead.cursorSequence`), so do not use `ESC 7` elsewhere.
- `/model` list: `chooseModel()` sets `modelSelector`, whose keys `keypressCapture()` handles before any other.
- Message queue: `createTypeAhead()` (`type-ahead.mjs`). With no question open (`promptActive` and `approvalPending` false), a typed character opens a draft: an ordinary readline line, while `stdout.write` holds everything else. Readline writes through `createReadlineOutput()`, which is never held. Questions go through `approvalTerminal`, which waits for `settled()`; `main()` takes `queuedMessages` before it asks for input.
- Input history: `createInterface({ history, historySize, removeHistoryDuplicates })` loads `.minagent/history/<workspaceKey>.json` (`input-history.mjs`); the readline `history` event saves it, first dropping the newest entry when `promptActive` is false (approval answers). Entries keep readline's own multiline format.
- Plan handoff: successful `write_plan` calls are recorded in `plansWrittenInPlanMode`; the switch-to-build note in `prepareUserMessage()` names them, then the set is cleared (also by `/new`).
- Headless (`-p`): the module-level `stdout` in `minagent.mjs` is stderr, so all interface output goes there; only `writeHeadlessResult()` writes to `processStdout`. `runHeadless()` and the prompt loop share `runUserTurn()`. `interactiveTerminal` stays undefined, so every approval throws and becomes a tool error.
- YOLO: `agentMode` `yolo` offers the build tools (`modelMode()` hides it from the model) and approves only what stays in the working directory: file changes (`isYolo` in `createApprovals()`) and commands without an `outsideReference()` (`command-scope.mjs`, a text check, not a sandbox). Outside reads, MCP, and skills keep their own approval.
- `--worktree`: `rootDirectory` is the copy and `projectDirectory` the real folder (sessions and history use the latter). `snapshot()` records files through a temporary index as an unreferenced commit; changes are the diff between two snapshots. `finishWorktree()` runs after the MCP servers close, because an open folder cannot be removed on Windows.
- Sandbox: `runShellCommand({ sandbox })` spawns `sandbox.spawnArguments(command)` instead of the shell; `run_terminal` and the verification pass it, `!command` does not. `sandbox-runner.py` never mounts the workspace writable: Windows drives reach `.git` as `.GIT` or `GIT~1`, so changes go to an overlay and `copy_changes()` copies them back without `.git` or links. Any new path from sandbox to host must keep that rule.
- Subagents: `explore` runs one `runAgentTurn()` per question with its own messages, read tracker, and `EXPLORER_TOOLS` (a fixed allowlist, no tool runner), so its reads are not read evidence for the main conversation. `explorerConcurrency(serverSlots)` leaves one llama.cpp slot free, and the different tool order keeps the main conversation's slot from being reused.
- `/explore`: `exploreInstructions()` is added to the user message and `activeTools()` offers the tool, during one request (`exploreThisRequest`) or all (`exploreAlways`); off at startup. `sendMessage()` picks a turn or `pursueGoal()` by mode; commands get the selected `fileReferences` as the third argument.
- Background processes: `run_terminal` with `background: true` calls `startBackground` after the approval; `stopAll()` runs on `/new`, `/resume`, and exit, before the worktree is removed. The first one in the sandbox calls `shareNetwork()`: a holder process (`port-relay.py`) owns an empty network that later commands join, so they reach each other's servers.
- `/localhost`: `sandbox.openLocalPorts()` makes the holder listen on those ports; connections travel as frames over its stdin/stdout to `port-relay.mjs`, which connects on this computer, so WSL's network mode and the firewall do not matter. The allowlist is checked there, not in Linux. With port 3306, the holder also listens on a MySQL socket in its working directory, which `sandbox-runner.py` mounts as `/run/mysqld`, and a `my.cnf` without TLS for the MySQL clients. The model can only ask, with `open_local_servers` (`approvals.approveLocalPorts()`, in every mode, no "always"); `runTerminalCommand()` points to it when a command fails to connect.
- Persistent mode: build tools and approvals, but `main()` sends each message to `pursueGoal()`; after a `blocked` result (`goalBlocked`) the next message is a reply added to `unfinishedGoal`.
- Persistent goals: `runUserTurn(goal, { persistent: true })` loops `requestAssistantTurn()` through `runPersistentGoal()`, one `conversation.startTurn()` per answer (so earlier results can be pruned) inside one checkpoint group. The goal is repeated in every note because compaction may drop the first message.
- Slash commands live in one registry, `slashCommands`: `{ name, aliases?, description, run(argument, input) }`. `run` may return `{ exit: true }` or `{ newConversation: true }`. Autocomplete, the `/` menu, and dispatch in `main()` all read it; add a command only there. `/name` with an unknown name prints a warning; `/path/like/this` is sent to the model.

## Configuration

`.env` is read from the MinAgent install directory; variables already set in the environment take precedence.

| Variable | Description | Default |
|----------|-------------|---------|
| `OPENAI_BASE_URL` | Endpoint; `/chat/completions` is appended if missing | `https://api.openai.com/v1` |
| `OPENAI_API_KEY` | API key (optional) | empty |
| `OPENAI_MODEL` | Model identifier (required) | none |
| `OPENAI_INPUT` | `text` or `text,image`; `image` is dropped while `/props` reports `modalities.vision: false` (`syncServerProps()`, `configuredInputModalities`), and `callChatCompletions()` then sends history image parts as text (`withoutImageParts()`) | `text,image` |
| `OPENAI_CONTEXT_WINDOW` | `auto` follows llama.cpp `/props` `n_ctx` (re-read each turn; 262144 without `/props`); a number is an upper limit | `auto` |
| `OPENAI_SHOW_REASONING` | `on`/`off`: show reasoning as muted text | `off` |
| `OPENAI_THINKING` | `auto` (send nothing), `on`, or `off`: `chat_template_kwargs.enable_thinking` | `auto` |
| `OPENAI_TEMPERATURE`, `OPENAI_TOP_P`, `OPENAI_TOP_K`, `OPENAI_MIN_P`, `OPENAI_PRESENCE_PENALTY` | Sampling; only set values are sent | unset |
| `OPENAI_MAX_TOKENS` | `max_tokens` per response (1-1,000,000), sent with the sampling fields; a request's own `maxTokens` (compaction, `/init`) wins | unset (server default) |
| `WORKSPACE_LIST_LIMIT` | `0` no inventory, `-1` all entries, or per-directory limit | `0` |
| `TERMINAL_MODE` | `auto`, `ask`, or `off` (lowercase) | `ask` |
| `TERMINAL_SANDBOX` | `off`, `on` (no network), or `network`: run `run_terminal` and `VERIFY_COMMAND` in the Linux sandbox | `off` |
| `EDIT_MODE` | `auto`, or `ask` to approve each file change after seeing its diff | `auto` |
| `SKILLS_MODE` | `auto`, `ask` (approve each skill load), or `off`; searches `skills/` and `.agents/skills/` in the install directory and the workspace, then `~/.agents/skills` (first name wins, 24 skills max). Legacy `SKILLS_ENABLED=on` means `auto` | `off` |
| `MCP_MODE` | `auto`, `ask` (approve each call), or `off`. Legacy `MCP_ENABLED=on` means `ask` (`parseFeatureMode()`) | `off` |
| `MAX_TOOL_ROUNDS` | Tool rounds per turn before a tool-free summary (1-500) | `50` |
| `PERSISTENT_MAX_TURNS` | Answers per `/persistent` goal (1-1000) | `50` |
| `VERIFY_COMMAND` | Command run in the workspace after an answer in a turn that changed files; no approval, even with `TERMINAL_MODE=off`; 300 s timeout | empty (off) |
| `VERIFY_RETRIES` | Failed verifications per turn sent back to the model (0-10) | `2` |
| `UI_LANGUAGE` | `en` or `es`: language of the interface (not of what the model reads) | `en` |
| `NO_COLOR` | Disables colors when set (any value) | unset |

- Boolean settings accept only `on` and `off`.
- `WORKSPACE_LIST_LIMIT=0` injects no inventory, but `@` file autocomplete still works from a local index bounded to 10,000 entries. The index and inventory skip `.git`, `.hg`, `.svn`, `node_modules`, `.next`, `.cache`, `dist`, `build`, and `coverage`.
- Inventories stop at 10,000 entries or 128 KiB of text.

## Commands

| Command | Description |
|---------|-------------|
| `/context` | Approximate tokens per system section, tool schemas, and conversation |
| `/compact [instructions]` | Summarize history older than the recent window (~20,000 tokens, or 1/8 of the context window if smaller) |
| `/init [focus]` | Build a one-time inventory, read up to 24 files, and create or update `AGENTS.md` |
| `/undo` | Revert the model's file changes from the most recent turn that changed files; repeatable |
| `/model [id\|number]`, `/models` | Choose from the endpoint's `/models` list with the arrows, or switch model for this process |
| `/skills` | Loaded skills, searched directories, and skill warnings (or how to enable skills) |
| `/mcp` | MCP servers with transport, status and error, their tools, "always" approvals, and warnings |
| `/localhost [on\|off\|ports]` | Let sandboxed commands reach servers on this computer (off at startup) |
| `/processes [stop [id]]` | List or stop the background processes |
| `/worktree [apply\|discard]` | With `--worktree`: show, apply, or discard the changes |
| `/explore [request\|on\|off]` | Investigate with subagents for one request, or turn them on or off (off at startup) |
| `/persistent [goal]` | Work on a goal until it is met, or resume the last unfinished one |
| `/mode [plan\|build\|yolo\|persistent]` | Persistent takes every message as a goal. YOLO is build without questions inside the working directory. Build offers every configured tool; plan only reads the workspace and reads/writes `plans/*.md`. `Tab` goes through them |
| `/think [on\|off\|auto]` | Show or change the thinking mode; also shows sampling values |
| `/verify [command\|off]` | Show, set for this process, or disable the verification command |
| `/todos` | Show the model's task list |
| `/metrics` | Session statistics (see below) |
| `/resume [number\|id]` | List the 10 most recent saved sessions, or resume one |
| `/new` | Save, clear the screen, and start a new conversation |
| `/exit`, `/quit` | Close MinAgent |

### /metrics

Shows, for the current process: completed, failed, retried, and HTTP 429 requests; prompt, cached prompt, and completion tokens (endpoint-reported `usage`, or estimated and flagged when the stream has none); per-request token averages; total, average, p95, and p99 response time; attached text files, images, and bytes; successful `read_file`, `write_file`, and `edit_file` calls; uptime; RSS and heap memory; and average CPU since start as a percentage of one core. Statistics are not reset by `/new` and are not saved.

### /undo

Before `write_file`, `edit_file`, or `delete_file` runs, the target's current bytes are captured (first capture per file per turn). After the turn, `/undo` restores those files, recreates deleted ones, and removes files the turn created. A file whose contents changed after the model's change is skipped, not overwritten. Checkpoints stay in memory only (20 turns, 64 MiB) and survive `/new` and `/resume` but not exit. `delete_directory` and `run_terminal` are not covered.

### Approvals

`read_file` outside the workspace always asks (`approveOutsideRead()`, called by `dispatchTool()`); `a` allows that file until exit. In `TERMINAL_MODE=ask`, answering `a` allows that exact command text until exit; for MCP, `a` allows every call to that tool until exit.

### Saved sessions

Sessions are saved to `.minagent/sessions/<workspace hash>/<id>.json` in the install directory, separately for each workspace. They contain the conversation, compacted summary, and task list (the system prompt is rebuilt on resume). Image data is replaced by a placeholder. The 30 most recent sessions per workspace are kept. Files are unencrypted and may contain file contents and command output.

## Workspace Tools

| Tool | Purpose | Limits |
|------|---------|--------|
| `read_file` | Read a workspace file, or an outside file at an explicitly provided path; supported images when image input is enabled | 300 lines and 48 KiB per call; continue with `offset`/`column` |
| `list_directory` | List immediate entries, including hidden ones; no recursion | 500 entries by default, `limit` up to 10,000; 50 KiB |
| `search_files` | Recursive text search returning `path:line: text` | 100 matches by default (max 500); 48 KiB; 10,000 files; skips generated directories, links, binary/non-UTF-8 files, and files over 1 MiB |
| `find_files` | Find files and directories by name or glob, recursively | 200 paths by default (max 1,000); 10,000 entries; 48 KiB |
| `edit_file` | Replace a unique text block, or several with `edits` (all or nothing) | Up to 50 edits; exact match first, then CRLF, trailing-whitespace, and indentation-tolerant whole-line matches (`applyTextEdit()`); still must be unique; a miss is explained by `describeEditMismatch()` |
| `write_file` | Create or atomically replace a UTF-8 file | Creates parent folders |
| `delete_file` | Delete one regular file | |
| `delete_directory` | Recursively delete a subdirectory | Blocks linked or special entries; never the workspace root |
| `read_plan` | Plan mode only: read `plans/<name>.md`, or list the plans without `name` | As `read_file` |
| `write_plan` | Plan mode only: create or replace `plans/<name>.md` (`.md` added; no folders) | As `write_file`, including `EDIT_MODE=ask` and `/undo` |
| `update_todos` | Replace the task list shown to the user and added to the system prompt | 20 items, 200 characters each |
| `explore` | Answer 1-4 questions with parallel read-only subagents | 20 rounds each, reports up to 8,000 characters; only after `/explore`, also in plan mode |
| `open_local_servers` | Ask the user to open ports of this computer to the commands | Only with `TERMINAL_SANDBOX=on`; 80, 443, 3306 by default, up to 10 |
| `check_process` | New output, status, or stop of a process started with `background: true` | Offered with `run_terminal`; 8 running processes, waits up to 60 s |
| `run_terminal` | Run a shell command in the workspace | 120 s by default, `timeout_seconds` up to 600; keeps the first 2 KiB and last 14 KiB of output (`createOutputBuffer()`), cleaned by `commandOutputText()`. Only when `TERMINAL_MODE` is `auto` or `ask`; `ask` requires approval |

`search_files` options: `pattern` (plain case-insensitive text by default), `regex`, `case_sensitive`, `path` (directory or file), `glob` (without `/` it filters file names, e.g. `*.mjs`; with `/` it matches workspace-relative paths, e.g. `src/**/*.test.mjs`), and `limit`. Regular expressions run in a worker thread with a 3-second per-file timeout (`createWorkspaceAccess(..., { regexTimeoutMs })`).

### Safety checks

- Symbolic links, junctions, hard-linked files, and special files are rejected inside the workspace.
- Listing, searching, and file changes stay inside the workspace; only `read_file` (and explicitly written image paths in prompts) may read a specifically named outside file.
- Reads and writes are limited to 10 MiB each.
- Successful edits and writes are reread and compared before reporting success.

## Code Conventions

- ES modules only; built-in imports use the `node:` prefix; no external packages.
- Tabs for indentation, double quotes.
- Factories over classes (`createWorkspaceAccess`, `createSessionStore`, `createSessionMetrics`).
- Working tree uses CRLF line endings (`core.autocrlf=true`); keep them when editing.
- Use `approvalPreview()` / `redactLikelySecrets()` for anything echoed in approval prompts.
- Keep limits documented in `README.md` in sync with constants in code.

## Tests

- `node --test` runs all tests; `node --test tests/core.test.mjs` runs one file; `node --test --test-name-pattern="search_files"` runs matching tests.
- Tests use `node:test` and `node:assert/strict`, create temporary workspaces with `mkdtemp`, and fake SSE streams with `ReadableStream`, `Response`, or a local `node:http` server.
- `tests/agent.test.mjs` drives `runAgentTurn()` end to end: a local HTTP server streams scripted tool calls (arguments split across chunks), real workspace tools run, and the test checks files, message order, and requests. New loop behavior belongs there; pass `fetchImplementation` to `createOpenAiClient()` for HTTP-level cases.
- The symbolic-link test is skipped on hosts that cannot create symlinks.
- `node scripts/evaluate.mjs --live [--hard | --task name,...] [--explore]` sends real requests to the configured endpoint (never part of `node --test`). A new task in `evaluationTasks` needs `name`, `mode` (`build`/`plan`), `request`, `files`, and `check(root, answer)`; `terminal: true` offers `run_terminal`; `externalChange` rewrites a file after its first `read_file`.

## Relevant Checks

- Read a file before editing it; after a failed edit, reread before retrying. Successful edit and write results do not need to be reread.
- Use `search_files` to locate code before reading whole files.
- Inspect a directory before deleting it; never delete the workspace root.
- Run `node --test` after changes to `src/`.

## Starting MinAgent

Start it from the workspace directory it may modify; file paths are relative to that directory.

```powershell
Set-Location "C:\path\to\your\project"
& "C:\path\to\MinAgent\minagent.ps1"
```

```bat
cd /d C:\path\to\your\project
C:\path\to\MinAgent\minagent.cmd
```

```powershell
node "C:\path\to\MinAgent\src\minagent.mjs"
```

It requires an interactive terminal, except with `-p "request"`. Use `Tab` to go through the plan, build, YOLO, and persistent modes (the badge at the start of the prompt shows the current one), `Up`/`Down` for input history, `!command` to run a shell command yourself, `@` for file autocomplete, `/` for commands, `Ctrl+J` for a newline, `Esc` to stop a streaming response (a partial answer is kept) or a running command, MCP call, or verification, and `Ctrl+O` to open or close the change view (red/green diffs). Attachments: up to 8 files (10 MiB each, text excerpts up to 48 KiB) and 4 images per message.

## AGENTS.md Handling

When `AGENTS.md` exists in the workspace root, it is reloaded before each model request and included as project guidance up to 64 KiB. A larger file is omitted. The model follows it within user instructions and tool limits.
