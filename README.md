# MinAgent

MinAgent is a small terminal coding agent for the directory from which it is started. It connects to an OpenAI Chat Completions compatible endpoint, streams the model response as it arrives, and gives the model workspace tools for reading and changing files.

The project has no package manager or runtime dependencies. It runs directly with Node.js.

## Origin

This project is based on [MinAgent by Nichonauta](https://github.com/Nichonauta/MinAgent) and keeps its MIT License. The original provides the foundation: the terminal interface, streaming, the workspace file tools with their safety checks, build and plan modes, skills, MCP, attachments, automatic compaction, and `/init`.

### Improvements over the original

Compared with the original as of October 1, 2026 (commit [`17f0bfa`](https://github.com/Nichonauta/MinAgent/commit/17f0bfa)):

| Area | Original | This version |
| --- | --- | --- |
| Modes | Build and Plan | Also [YOLO](#yolo-mode) (no questions inside the working directory) and [persistent goals](#persistent-goals); plan mode can save plans in `plans/` |
| Isolation | Commands run with the user's permissions | Optional Linux sandbox for commands (bubblewrap, through WSL on Windows), with access to local servers only when you allow it; `--worktree` works on a separate Git copy |
| Control over changes | None for file changes | `EDIT_MODE=ask` shows each diff before it is applied, `/undo` reverts the latest turn, `Ctrl+O` shows the changes |
| File edits | One exact block per call | Up to 50 edits per call, all or nothing, tolerant of line endings and indentation |
| Search | Literal text, in names and contents | Also regular expressions and glob filters, and a separate `find_files` tool |
| Commands | Stopped after 120 seconds or 64 KiB of output | Up to 600 seconds, keeps the start and end of long output, background processes, and `!command` to run your own |
| Local models | Asks again after invalid tool calls | Also repairs malformed arguments, runs tool calls written as text, stops endless output, and follows llama.cpp's real context size; thinking and sampling settings |
| Endpoint errors | One retry when the connection fails | Also retries HTTP 429 and 5xx, answers cut at the output limit, and prompts that are too long |
| Compaction | Summary of older messages | Also keeps your first and latest summarized requests word for word |
| Checking the work | None | `VERIFY_COMMAND` runs your tests after changes and sends failures back to the model; visible task list |
| Subagents | None | `/explore` investigates with parallel read-only subagents |
| Sessions | Lost on exit | Saved per workspace and continued with `/resume`; prompt history between runs |
| Automation | Interactive only | `-p` for scripts, with `--json` and `--stdin` |
| Interface | English | English and Spanish, `/context` and `/metrics` |
| Model evaluation | 5 tasks | More and harder tasks, some checked with code hidden from the model |

## Requirements

- Node.js 22 or later.
- An OpenAI Chat Completions compatible server with SSE streaming.
- Tool calling is required for workspace file operations. Multimodal input is required only when using images.

## Configuration

MinAgent reads `.env` from the MinAgent installation directory. Values already present in the operating-system environment take precedence over that file. Commands and stdio MCP servers do not receive the variables that come only from `.env`, such as `OPENAI_API_KEY`; set what an MCP server needs in its own `env`.

Example configuration for a local llama.cpp server:

```env
OPENAI_BASE_URL=http://127.0.0.1:8080/v1
OPENAI_API_KEY=llama.cpp
OPENAI_MODEL=llama.cpp
OPENAI_INPUT=text,image
OPENAI_CONTEXT_WINDOW=auto
OPENAI_SHOW_REASONING=off
OPENAI_THINKING=auto
WORKSPACE_LIST_LIMIT=0
TERMINAL_MODE=off
TERMINAL_SANDBOX=off
EDIT_MODE=auto
MAX_TOOL_ROUNDS=50
UI_LANGUAGE=en
VERIFY_COMMAND=node --test
VERIFY_RETRIES=2
SKILLS_MODE=off
MCP_MODE=off
```

`OPENAI_MODEL` is required. `OPENAI_BASE_URL` defaults to `https://api.openai.com/v1` and is normalized to the `/chat/completions` endpoint. `OPENAI_API_KEY` is optional. Each request can remain active for up to one hour before timing out. Requests ask for token usage with `stream_options: { include_usage: true }`; if the endpoint rejects that field with HTTP 400 or 422, MinAgent retries without it and does not send it again until restart. HTTP 429, 500, 502, 503, and 504 responses are retried up to three times before any output streams, waiting for `Retry-After` when the endpoint sends it and otherwise about 1, 2, and 4 seconds (never more than 30 seconds). A warning shows each retry; press `Esc` to stop waiting.

Optional request fields:

- Sampling: `OPENAI_TEMPERATURE` (0-2), `OPENAI_TOP_P` (0-1), `OPENAI_TOP_K` (integer 0-1000), `OPENAI_MIN_P` (0-1), and `OPENAI_PRESENCE_PENALTY` (-2 to 2). Only the values you set are sent; the rest use the endpoint's defaults. Qwen3 recommends temperature 0.6, top_p 0.95, top_k 20, min_p 0 with thinking, and 0.7, 0.8, 20, 0 without it.
- `OPENAI_MAX_TOKENS` (integer 1-1,000,000): output tokens per response, sent as `max_tokens`. Unset, the server default applies (llama.cpp `-n`/`n_predict`, often 8192), which a large `write_file` or long reasoning can exceed. If a response fills the rest of the context window first, MinAgent compacts the conversation before asking again. Compaction and `/init` requests keep their own smaller limits. When a response is cut at the limit, it is discarded (its tool calls do not run); MinAgent warns, tells the model what was lost, and asks for shorter output, such as writing a large file in parts, up to two times per turn before reporting the error.
- If a thinking model returns its whole answer as reasoning and no final text (Qwen3 on llama.cpp sometimes never closes its reasoning block), MinAgent shows that reasoning as the answer with a warning instead of reporting an empty response. `OPENAI_THINKING=off` avoids it.
- `OPENAI_THINKING`: `auto` (default) sends nothing; `on` or `off` sends `chat_template_kwargs: { enable_thinking }`, which Qwen3-style chat templates read on llama.cpp, vLLM, and SGLang. `/think` changes it during the session.
- `cache_prompt: true` is sent automatically when the endpoint answers llama.cpp's `/props`, so the server reuses its KV cache for the unchanged start of the prompt. The workspace inventory is refreshed once per turn rather than before every tool round, so the system prompt stays identical between rounds.

If the endpoint rejects one of these fields by name with HTTP 400 or 422 (OpenAI does this for `top_k`, `min_p`, and `chat_template_kwargs`), MinAgent shows a warning, resends the request without it, and stops sending that field until restart.

Boolean settings use only `on` and `off`:

- `OPENAI_SHOW_REASONING=on` displays the reasoning channel as muted gray text while it streams. `off` keeps the activity line, which then shows `thinking · ~N tokens`. The endpoint must send `choices[0].delta.reasoning_content` (llama.cpp) or `choices[0].delta.reasoning_summary`.

`SKILLS_MODE` and `MCP_MODE` accept lowercase `auto`, `ask`, or `off` (default `off`):

| Mode | Behavior |
| --- | --- |
| `auto` | Load skills / call MCP tools without asking. |
| `ask` | Ask before each skill's instructions or resource are loaded, or before each MCP call; `a` allows that skill or MCP tool until exit. |
| `off` | Skip discovery and offer no skill or MCP tools to the model. |

The older `SKILLS_ENABLED=on` and `MCP_ENABLED=on` still work when the new variable is not set, with their earlier behavior: skills in `auto`, MCP in `ask`. `/skills` and `/mcp` show the mode in use.

For llama.cpp, use `--reasoning-format deepseek` when the model template does not automatically emit a separate `reasoning_content` channel. MinAgent displays that channel as progress text and keeps the final answer in its normal response presentation.

`OPENAI_INPUT` must contain `text` and may also contain `image`. When `/props` reports `modalities.vision: false` (llama.cpp started without `--mmproj`, or a server with vision disabled), MinAgent turns image input off with a warning, and images already in the conversation are sent as a short text note instead of failing every request; it turns image input back on when `/props` reports vision again. `OPENAI_CONTEXT_WINDOW` is `auto` (the default) or a positive integer. With `auto`, MinAgent uses the per-request context llama.cpp reports in `/props` (`n_ctx`: the server's `-c`, divided across parallel slots `-np` unless the KV cache is unified), not the model's training context. It reads `/props` at startup, at the start of every turn, after `/model`, and in `/context`, so restarting llama-server with another `-c` or model takes effect without restarting MinAgent; a change prints `Context 131,072 → 262,144 tokens (llama.cpp n_ctx)`, and a smaller context is compacted before the next request if needed. Endpoints without `/props` use 262,144 tokens. A number is an upper limit: MinAgent uses the smaller of it and `n_ctx`, and says at startup when it leaves part of the server's context unused. `/context` shows the window in use and where it came from. If a request is still rejected as too long (llama.cpp `exceed_context_size_error` or OpenAI `context_length_exceeded`), MinAgent adopts the context size and prompt size from the error, compacts the conversation, and retries once; that smaller size is kept until llama.cpp reports a different `n_ctx`. `WORKSPACE_LIST_LIMIT` defaults to `0`, which disables recursive inventory in the model context. `@` file autocomplete still searches a local index bounded to 10,000 entries and excludes common generated directories. The model can also call `list_directory` for a focused listing. A positive value includes up to that many entries per directory; `-1` includes all entries. Inventories stop at 10,000 entries or 128 KiB of text. `/init` builds a one-time inventory regardless of this setting. `TERMINAL_MODE` accepts lowercase `auto`, `ask`, or `off`, and defaults to `ask` when it is not set. `EDIT_MODE` accepts `auto` (default) or `ask`; see [Edit approval](#edit-approval). `VERIFY_COMMAND` (empty by default) and `VERIFY_RETRIES` (0-10, default 2) are described in [Verification](#verification). `UI_LANGUAGE` is `en` (default) or `es` and sets the language of everything MinAgent shows: panels, the status and activity lines, tool headers, command output, approval prompts (which accept `s`/`sí` and `siempre` as well as `y` and `a`), and warnings. The system prompt, tool results, and notes for the model stay in English so the model behaves the same in both, and error messages from the endpoint, configuration, and tools are shown as they are.

## Starting MinAgent

Start it from the workspace directory that the agent is allowed to modify:

PowerShell:

```powershell
Set-Location "C:\path\to\your\project"
& "C:\path\to\MinAgent\minagent.ps1"
```

CMD:

```bat
cd /d C:\path\to\your\project
C:\path\to\MinAgent\minagent.cmd
```

It can also be started directly:

```powershell
node "C:\path\to\MinAgent\src\minagent.mjs"
```

The workspace is the directory where the command is launched. `list_directory`, file changes, and files selected through `@` are confined to it. `read_file` and an image path explicitly written in the prompt can read one specifically named file outside it, but cannot list outside directories. MinAgent asks before each `read_file` outside the workspace, in every mode; `a` allows that file until exit. Terminal commands and configured MCP servers run with the user's account permissions.

File paths are relative to that directory. To read a file outside it, pass its explicit absolute path or a relative path such as `../notes.txt` to `read_file`; outside directories cannot be listed and other file tools cannot change them. If MinAgent is started in `Test`, use `README.md` for `Test/README.md`. A redundant `Test/README.md` also resolves to the root file when there is no real `Test` subdirectory; if one exists, its paths take precedence. Use `./Test/file.txt` to explicitly target or create a same-named subdirectory. Without such a subdirectory, `Test` alone refers to the workspace root and cannot be read as a file or deleted.

### Without the interactive terminal

`-p` runs one request and exits, for scripts, CI, or another agent:

```powershell
minagent -p "Summarize what src/ does"
git diff | minagent -p "Review this change" --stdin --plan
minagent -p "Fix the failing test" --json
minagent -p "Make every test in tests/ pass" --persistent --yolo
```

The answer goes to stdout and the progress to stderr. `--json` prints one object instead: `ok`, `answer`, `error`, `model`, `sessionId`, `promptTokens`, `completionTokens`, and `durationMs`. `--stdin` adds the piped text to the request; `@` names and image paths in it are not attached. The exit code is 0 for an answer, 1 for a failure (including a failed `VERIFY_COMMAND`), 2 for wrong arguments, and 130 after `Ctrl+C`.

Nobody can answer approval questions, so whatever would ask is refused and the model is told: with `TERMINAL_MODE=ask` no command runs, and with `EDIT_MODE=ask` no file changes. `--yolo` allows both inside the working directory. `--persistent` treats the request as a [goal](#persistent-goals) and exits with 1 unless it is completed. The conversation is saved, so `/resume` can continue it later.

## Conversation and streaming

The final answer streams into a shaded assistant response as tokens arrive. Press `Esc` while a model response or compaction summary is streaming to stop that request; MinAgent returns to the prompt so you can send a correction. `Esc` also stops a running `run_terminal` command, MCP call, or verification; while an approval question is open, answer `n` instead. A partial answer is kept in the conversation when available. Markdown headings, lists, code fences, links, inline formatting, and tables are rendered for the terminal. Tables are aligned to the terminal width and long cell contents wrap across lines.

When `OPENAI_SHOW_REASONING=on` and the endpoint supplies a supported reasoning delta, the reasoning is printed before the final response as muted gray text without a separate panel or background. If the endpoint does not supply that field, MinAgent continues to show the activity line and the final response normally.

The model chooses when it needs workspace contents. With `WORKSPACE_LIST_LIMIT=0`, no recursive inventory is injected, while `@` file autocomplete remains available from a bounded local index. The model can call `list_directory` to inspect a specific directory's immediate entries. Otherwise, the inventory supplies paths but no file contents. MinAgent does not force an initial `read_file` call merely because files exist. When a request depends on project files, the model should call `read_file` before planning, diagnosing, or changing them. `list_directory` includes hidden entries, does not recurse, and returns at most 500 entries by default. Successful edits and writes are verified internally by MinAgent; the model does not need to read the same file back. After a failed edit, reread the file before retrying so the new edit is based on its current contents.

MinAgent verifies the persisted contents before a successful edit or write tool reports completion. At most 16 tool calls run per model response; the model is asked to request any others again. Malformed tool arguments are repaired when possible (code fences or text around the object, single quotes, unquoted keys, `True`/`False`/`None`, raw newlines in strings, trailing commas, missing closing brackets). Arguments cut off inside a string are never completed, so a truncated `write_file` is not run. In those cases the model receives an error with an excerpt of what it sent and can retry, instead of the turn ending. A call without a required argument (for example `edit_file` with no arguments at all, which happens when the endpoint cannot parse a long or markup-heavy tool call) is not run; the model is told which arguments were missing and advised to split long changes. After a failed `edit_file`, a reread of that file returns its text again instead of the "Already read" note. A turn may use `MAX_TOOL_ROUNDS` tool rounds (default 50, up to 500); when the limit is reached, MinAgent sends one more request with tools disabled (`tool_choice: "none"`) so the model summarizes what it changed and what remains, and you can reply "continue" to resume. A `read_file` call for lines that were already returned in the conversation from an unchanged file receives a short "Already read" note instead of the same text again; any change to the file makes it readable again, and the record is cleared whenever earlier results leave the context (pruning, compaction, `/new`, `/resume`).

MinAgent also steps in when a model gets stuck, which happens more with small local models:

- **Repeated calls**: when the same call gives the same result three times and nothing has changed in between, the model gets a note; the next identical command or file change is not run (nor asks for approval), and after three such responses the turn ends with a summary without tools. A successful edit or a command with a new result starts the count again, so running the tests after each change is never limited. MCP tools are only warned about. Durations printed by test runners do not count as a difference.
- **Tool calls written as text**: when an answer ends with a complete call to an available tool in the text format of Hermes/Qwen, Qwen Coder, or GLM/Ling, it runs as a normal call, with the same mode limits and approvals. Examples inside a code block are not run. If the call is incomplete, the model is asked once to repeat it.
- **Endless repetition**: a response whose last 4,000 characters (16,000 in tool arguments) are one block repeated is stopped, discarded, and requested once more; the second time, the turn ends with an error.

When the estimated context passes half of the context window, long tool results (2,000 characters or more) from earlier turns are replaced with one-line notes such as `[Earlier output of read_file "src/app.mjs" (240 lines) omitted to save context; run the tool again if you need it.]`. The current turn is never pruned, and this happens well before compaction, which summarizes the history with a model request. The system prompt also asks the model to read up to 300 lines per call, batch independent tool calls, and avoid rereading unchanged lines.

When enabled, the inventory is refreshed before each model request. If the workspace root contains `AGENTS.md`, its content is reloaded before each request and included as project guidance up to 64 KiB, whether or not the inventory is enabled.

## Input, multiline text, and file attachments

Press `Tab` to go through the modes: plan, build, [YOLO](#yolo-mode), and [persistent](#persistent-goals); `Shift+Tab` goes back. When you return to build mode after the model saved plans with `write_plan`, your next message tells it which plan files were written, so "carry out the plan" is enough. `Up` and `Down` recall earlier inputs, including those from previous runs in the same workspace (the latest 200, saved in `.minagent/history/<workspace-hash>.json` in the MinAgent installation directory; inputs longer than 4,000 characters and answers to approval questions are not saved; the file is unencrypted, like saved sessions).

The last row of the terminal is a status bar: whether MinAgent is ready, working, or waiting for your answer, queued messages, the model, context use, tasks, background processes, and settings, as far as they fit. The conversation scrolls above it. In a window with fewer than 12 rows the same data is printed before each prompt instead.

You can write your next message while the model works: start typing, and a line for it opens below the output, which waits until you press Enter (the message is queued) or `Esc` (it is discarded). The model keeps working meanwhile. Queued messages, commands included, are sent in order when the current one finishes, also after you stop it with `Esc`; in persistent mode, when the goal ends. The activity line shows how many there are. An unfinished one moves to the prompt when the turn ends, and an approval question waits until you have sent or discarded it, so what you type never answers it by accident. The `@` and `/` menus open only at the main prompt.

Start a line with `!` to run a command yourself, without the model: `!git status`, `!npm test`. It runs in the workspace with the terminal shell, needs no approval, works in both modes and with `TERMINAL_MODE=off`, stops after 300 seconds or when you press `Esc`, and shows the last 16 KiB of its output. The command and the last 8 KiB of its output (likely secrets redacted) are added as a note to your next message, so you can ask the model about the result.

In Windows Terminal, the scrollback scrolls by line with `Ctrl+Shift+Up`/`Ctrl+Shift+Down` by default; you can bind `Ctrl+Up`/`Ctrl+Down` (`Terminal.ScrollUp`/`Terminal.ScrollDown`) and `Ctrl+PgUp`/`Ctrl+PgDn` (`Terminal.ScrollUpPage`/`Terminal.ScrollDownPage`) in its `settings.json` under `keybindings`. MinAgent cannot scroll the terminal itself.

Press `Ctrl+J` to insert a newline without sending the message. Multiline text pasted into the prompt keeps its line breaks and does not submit one request per line. Press Enter to send.

Type `@` followed by a filename fragment to search workspace files. Use ↑/↓ to select a result and Enter to replace the fragment with its complete path in the current line; press Enter again to submit. Selecting a text file attaches an excerpt of up to 48 KiB. Selecting an image attaches it as multimodal input. Up to eight files and four images can be attached to one message; each file is limited to 10 MiB.

To attach only part of a text file, add a line range after the path: `src/app.mjs:40-120` attaches lines 40 to 120, and `src/app.mjs:40` attaches from line 40 to the end (still within the 48 KiB excerpt limit). This works after selecting the file with `@`, or typed directly as `@src/app.mjs:40-120`. The attachment tells the model which lines it contains and how many lines the file has.

Image paths written directly in a message are detected for PNG, JPEG, GIF, and WebP files inside or outside the workspace. Outside images must be named explicitly; MinAgent does not list outside directories. It attaches the image data and removes the path from the text sent to the model. The model endpoint must support image input.

Set `NO_COLOR` to disable terminal colors.

## Commands

Type `/` to open command autocomplete. Use ↑/↓ to choose a command and Enter to complete it in the current line; press Enter again to run it. A message that starts with `/name` followed by a space or nothing is treated as a command, and an unknown name prints a warning instead of being sent to the model; a path such as `/usr/bin/tool ...` is still sent as a normal message. The available commands are:

- `/context`: show approximate token counts for system sections, available tool schemas, and conversation history, plus the latest endpoint-reported `prompt_tokens` when available.
- `/compact [instructions]`: summarize history older than the recent ~20,000-token window. Compaction cuts only at safe user or completed assistant-message boundaries, so a large completed tool round can be summarized as a unit.
- `/init [focus]`: inspect a one-time workspace inventory and selected project files, show which files were selected, and create or update the workspace root `AGENTS.md`. It reads up to 24 files, with excerpt and total-size limits.
- `/undo`: revert the file changes the model made with `write_file`, `edit_file`, and `delete_file` (and `/init`) in the most recent turn that changed files, restoring each file to its state before that turn. Repeat it to step further back. A file that was modified after the model changed it is skipped rather than overwritten. The model is told which files were reverted with your next message. Checkpoints are kept in memory (up to 20 turns and 64 MiB) and are lost when MinAgent exits; `delete_directory` and terminal commands are not covered.
- `/model [id|number]` (or `/models`): without an argument, show the current model and open the endpoint's model list (`/models`): `Up`/`Down` move, Enter uses the selected model, and `Esc` keeps the current one. With an id or list number, use that model for the rest of the MinAgent session; it is not written to `.env`.
- `/skills`: show whether skills are enabled, the loaded skills with their directories, the searched directories, and skill loading warnings.
- `/mcp`: show whether MCP is enabled, each configured server with its transport and status (connected, failed with the error, or skipped at the tool limit), its tools, which tools were allowed with "always", and remaining warnings.
- `/localhost [on|off|ports]`: let sandboxed commands reach [servers on your computer](#local-servers-from-the-sandbox). Off at startup.
- `/processes [stop [id]]`: show or stop the [background processes](#background-processes).
- `/worktree [apply|discard]`: review or decide on the changes made with [`--worktree`](#isolated-copy-worktree).
- `/explore [request|on|off]`: investigate with [subagents](#subagents) for one request, or turn them on or off for the session. Off at startup.
- `/persistent [goal]`: work on a goal until it is met, or resume the last unfinished one. See [Persistent goals](#persistent-goals).
- `/mode [plan|build|yolo|persistent]`: show or change the mode; `Tab` and `Shift+Tab` at the prompt go through them, and the prompt always starts with a badge for the current one: ` PLAN ` (orange), ` BUILD ` (green), ` YOLO ` (light red), or ` PERSISTENT ` (light blue). In `build` mode (the default) the model has every configured tool, skill, and MCP server. In `plan` mode it can only read, list, and search the workspace, keep its task list, and use `read_plan` and `write_plan`, which read and write Markdown plans in the workspace folder `plans/` (a plain file name such as `auth-refactor.md`; no subfolders). Editing, writing, deleting, `run_terminal`, skills, and MCP tools are removed from the request and blocked if called; AGENTS.md and the rest of the system prompt stay. Plan writes follow `EDIT_MODE` and are covered by `/undo`. `Tab` is ignored while a request runs. The model is told about a switch with your next message; `/mode edit` still works as an alias of `build`.
- `/think [on|off|auto]`: show the thinking mode and sampling values, or change the thinking mode for this session. `off` makes Qwen3-style models answer without a reasoning phase, which is much faster for simple requests.
- `/verify [command|off]`: show the verification command, set one for this session (it is not written to `.env`), or turn it off. See [Verification](#verification).
- `/todos`: show the model's task list. See [Task list](#task-list).
- `/metrics`: show session statistics: completed, failed, retried, and rate-limited (HTTP 429) requests; prompt and completion tokens (endpoint-reported, or estimated when the stream carries no `usage`); prompt tokens served from the endpoint's cache (`usage.prompt_tokens_details.cached_tokens` or llama.cpp `timings.cache_n`); average, p95, and p99 response time; attachments; successful file reads, writes, and edits; uptime, memory, and average CPU.
- `/resume [number|id]`: without an argument, list the ten most recent saved sessions for this workspace. With a list number or session id, save the current conversation and continue the selected one.
- `/new`: save the current conversation, clear the screen, and start a new one.
- `/exit` or `/quit`: close MinAgent.

Compaction also runs automatically once the context passes 85% of the window. It never interrupts an action: it waits for the running response or tools to finish, then runs before the next model request or, after the final answer, before your next message. If the latest tool results alone do not fit, they are shortened with a note so the model can request smaller parts. The summary preserves file paths, decisions, unresolved work, user preferences, and verification state. The first request of the conversation and the latest summarized one are kept word for word (up to 4,000 characters each, less in small context windows). Summaries are requested without thinking on llama.cpp or when `OPENAI_THINKING` is set, and one that reaches its length limit is used up to its last complete line. It reduces conversation history; the system prompt, workspace guidance, inventory, and tool schemas remain. `/compact` reports both history and total context before and after, and `/context` shows the fixed prompt and tool-schema estimates.

## YOLO mode

`/mode yolo` (or `Tab`, or starting with `--yolo`) is build mode without questions inside the working directory. The prompt shows a light red ` YOLO ` badge. The mode is not saved between runs.

- Without asking: file changes, which can never leave the workspace, and commands that do not refer to anything outside the working directory.
- Still asking: commands that name an outside path, `..`, `~`, or an environment variable (also with `TERMINAL_MODE=auto`), `read_file` outside the workspace, and MCP calls and skills set to `ask`. With `-p` these are refused.

**This is not a sandbox.** MinAgent checks the text of the command, not what it does: `npm test` or a script the model wrote runs with your account's permissions and can still reach the whole computer and the network. [`TERMINAL_SANDBOX=on`](#command-sandbox) prevents that. `/undo` does not cover commands; [`--worktree`](#isolated-copy-worktree) keeps your project files apart. `TERMINAL_MODE=off` still removes the terminal.

## Command sandbox

`TERMINAL_SANDBOX=on` runs the model's commands and `VERIFY_COMMAND` with [bubblewrap](https://github.com/containers/bubblewrap), on Windows inside your default WSL 2 distribution. Whatever a command starts sees only the workspace and, read-only, the Linux system programs: no other files, no Windows programs, and no network. `TERMINAL_SANDBOX=network` allows the network, for example for `npm install`; then commands also reach services on your computer and local network, and can send out any file of the workspace.

It needs bubblewrap 0.11 or later and python3 (`sudo apt install bubblewrap python3`). MinAgent tests it at startup and does not start if it fails, so commands never run outside by accident. Keep in mind:

- Commands run in Linux with bash. Programs such as Node.js must be installed in the distribution, system-wide (`sudo apt install nodejs npm`); the ones installed on Windows or in your Linux home folder are not visible. `node_modules` with native modules built on Windows may not work.
- A command works on a temporary layer, and its changes are copied to the workspace when it ends. If it is stopped or times out, they are discarded.
- Changes inside `.git` are never copied, because Git would later run its hooks and configuration outside the sandbox: the model can run `git status` and `git diff`, but not commit. Links are not copied either. Folders with a Git repository inside are not deleted.
- In YOLO mode, commands do not ask, whatever paths they name.
- Not in the sandbox: the file tools (confined to the workspace on their own), MCP servers, and your own `!command`. Files that the model writes are still ordinary files: a script or `package.json` that you run yourself later runs without the sandbox.

### Local servers from the sandbox

To test against a server on your computer, such as Apache and MySQL from XAMPP, use `/localhost on` (ports 80, 443, and 3306) or name up to ten ports: `/localhost 80 8080`. Commands then reach them on `127.0.0.1` with the rest of the network still closed. The model can also ask for them when a task needs them, and MinAgent shows you the ports and waits for your answer, in every mode including YOLO. Nothing opens without your command or your yes; `/localhost off` or closing MinAgent ends the access. No WSL or firewall setting changes. It needs `TERMINAL_SANDBOX=on`.

**This opens a way out of the sandbox.** Those servers run with your permissions: a command can change or delete your databases, and if your project is inside `htdocs`, PHP that the model writes and requests runs outside the sandbox. Use a test database and a MySQL account limited to it, keep `TERMINAL_MODE=ask`, and close the access when you finish.

Apache sees a command's file changes when the command ends. With `--worktree` it serves your real folder, not the copy. `php` and `mysql` commands must be installed in WSL, with the PHP extensions that the project uses (`sudo apt install php-cli php-mysql mariadb-client`); their version may differ from the one in XAMPP. A database host of `localhost` works too, although on Linux it means a socket: MinAgent provides it while port 3306 is open.

## Subagents

Subagents are off when MinAgent starts, and the model does not see the tool. `/explore <request>` turns them on for that request and tells the model to start with them. `/explore on` keeps them on for the session and asks for them in every message that needs several files; `/explore off` turns them off again.

When they are on, the model can call `explore` with one to four questions. Each question goes to a subagent with its own conversation, which reads and searches the workspace and returns a short report with paths and lines. Only the reports enter the main context. Subagents are read-only: they cannot edit, run commands, read outside the workspace, or start others, so they ask for no approval and also work in plan mode. You see each file they read, `Esc` stops them, and `/metrics` includes their requests.

They run in parallel according to the server. With llama.cpp, MinAgent reads its slots (`--parallel`) from `/props` and leaves one free, so that the main conversation keeps its prompt cache: `--parallel 3` runs two subagents at once, and one slot runs them one by one. Other endpoints get up to three at once. llama.cpp divides its context (`-c`) among the slots unless it shares it (`--kv-unified`); MinAgent follows the size that the server reports.

## Background processes

For a server or a long build, the model runs a command with `background: true`. It gets the output of the first two seconds and an id, and then reads the new output, waits up to 60 seconds at a time, or stops the process with `check_process`. Starting one needs the same approval as any command; allowing a command always does not allow it in the background.

- `/processes` lists the running ones, and `/processes stop [id]` stops one or all. The status line shows how many there are.
- At most 8 run at once. They go on between messages, `Esc` does not stop them, and they end with `/new`, `/resume`, and when MinAgent closes.
- In the sandbox, the other commands reach the servers on `127.0.0.1`, but your browser does not, except with `TERMINAL_SANDBOX=network`. A server sees edits to existing files; it may need a restart to see new ones. Its own file changes are copied to the workspace only if it ends by itself.

## Isolated copy (worktree)

`minagent --worktree` works on a separate copy of the project's Git repository, so nothing reaches your files until you accept it. The copy starts with your current files, including uncommitted and untracked ones. It needs a repository with at least one commit.

- `/worktree` shows the changes; `/worktree apply` brings them to the project, uncommitted and unstaged; `/worktree discard` removes them.
- On exit with pending changes, MinAgent asks whether to apply them, keep the copy (the default, also after `Ctrl+C`), or discard them. A kept copy stays in `.minagent/worktrees/` in the MinAgent installation directory, with a patch next to it.
- With `-p`, nothing is applied: the copy and the patch are kept, and `--json` reports them in `worktree` (`files`, `path`, `patch`).
- If you changed the same lines meanwhile, applying fails and changes nothing.

Files ignored by Git, such as `node_modules` or `.env`, are not copied, so a `VERIFY_COMMAND` may first need the dependencies installed there; ignored files created in the copy are not applied. The copy protects the project's files from edits, not the computer: commands can still reach the rest of the disk, and Git commands share the repository's branches and remotes.

## Persistent goals

`/persistent <goal>` keeps the model working until the goal is met, without a new message after each answer. State the result and how to check it: `/persistent Every test in tests/ passes with node --test`. `VERIFY_COMMAND` makes the check independent of the model's opinion: while it fails, the goal is not accepted as completed.

In persistent mode (`Tab` or `/mode persistent`, light blue ` PERSISTENT ` badge) every message is a goal, without typing the command. If the model stops to ask you something, your next message is the answer and the goal goes on.

The model ends its answer with `GOAL COMPLETED` or `GOAL BLOCKED: reason`. The first completion claim is answered with a request to check the result; only a second one in a row ends the run. It also ends when you press `Esc`, when every tool call of a response is denied, after three answers in a row without tool calls, or after `PERSISTENT_MAX_TURNS` answers (default 50, at most 1000). `/persistent` without a goal resumes the last unfinished one.

Approvals still apply, so an open question waits for you; persistent mode asks like build mode. To work on a goal without those questions inside the directory, use `/persistent <goal>` in YOLO mode. One `/undo` reverts the file changes of the whole run.

## Activity line

While a request has produced nothing visible yet, a single self-updating line shows what is happening, how long it has taken, and the keys you can use, for example:

```text
⠹ Model: processing prompt · 18,400 / 31,200 tokens (58%) · 41s · Esc stops · Ctrl+O shows changes
```

The phases are: waiting for the endpoint, processing the prompt (with real token counts on llama.cpp, which MinAgent asks for with `return_progress: true` when `/props` answers), prompt processed, thinking (with an estimate of reasoning tokens when `OPENAI_SHOW_REASONING=off`), generating, and preparing a tool call (with the size of its arguments so far, useful for long `write_file` contents). The line disappears as soon as text or visible reasoning streams. Automatic and manual compaction and `/init` use the same line. `Ctrl+O shows changes` appears once the model has changed a file (`Ctrl+O hides changes` while the change view is open), and the status line before each prompt shows the same hint with the number of changes. Without an interactive terminal the line is not drawn.

## Edit approval

With `EDIT_MODE=ask`, every `edit_file`, `write_file`, `delete_file`, and `delete_directory` call is shown before it runs: edits and writes as a red/green line diff, deletions by path. Answer `y` to apply it, `n` or Enter to refuse it, or `a` to apply it and stop asking for the rest of the session. Any other text refuses the change and is passed to the model as feedback (for example, "use tabs" or "keep the old function name"), so it can revise the change in the same turn. When every change in a response is refused without feedback, the turn ends. An `edit_file` whose text is not found fails without asking. `/init` asks before writing `AGENTS.md`.

## Verification

Set `VERIFY_COMMAND` (or run `/verify <command>`) to a check such as `node --test`, `npm test`, or `cargo check`. When the model gives its answer in a turn that changed files with `write_file`, `edit_file`, `delete_file`, or `delete_directory`, MinAgent runs the command in the workspace with the terminal's shell and shows whether it passed, with the last 20 lines of output when it failed. On failure, the last 16 KiB of output go back to the model with a request to fix the cause without weakening the checks, and the turn continues; the command runs again after the next answer. This repeats at most `VERIFY_RETRIES` times per turn (default 2; `0` only reports the failure). If the check still fails when the turn ends, the model is told so with your next message.

The command is yours, so it runs without approval and even with `TERMINAL_MODE=off`; it is not run in plan mode or for turns that changed nothing. It stops after 300 seconds or when you press `Esc`. `.env` applies to every workspace, so set the variable in the environment, or use `/verify`, when workspaces need different checks.

## Task list

For multi-step work the model can call `update_todos` with its complete list of steps, each `pending`, `in_progress`, or `completed` (at most 20 steps of 200 characters). The list is printed when it changes, its progress appears in the status line (`Tasks 2/5 completed`), and `/todos` shows it. The unfinished list is added to the system prompt at the start of each turn and after compaction, so the model keeps its place even when earlier history has been summarized; within a turn the prompt is left unchanged so llama.cpp can reuse its prompt cache. The tool is available in plan mode. The list is saved with the session and cleared by `/new`.

## Saved sessions

The conversation is saved after every turn, `/compact`, `/init`, `/new`, and `/resume` to `.minagent/sessions/<workspace-hash>/<id>.json` in the MinAgent installation directory, so each workspace has its own list. The file keeps the conversation history, compacted summary, and task list; the system prompt is rebuilt when a session resumes. Image data is replaced by a placeholder, so a resumed session no longer contains attached images. The 30 most recently updated sessions per workspace are kept. Saved sessions contain file contents and command output exactly as the model saw them; they are stored unencrypted and are excluded from Git.

## Workspace tools

The model can use these built-in tools; directory listings and file changes stay within the workspace root:

- `read_file`: read a specifically named UTF-8 text file inside or outside the workspace, or a supported image when image input is enabled. It cannot list directories. Text output is limited to 300 lines and 48 KiB. For a long line, use the returned `offset` and `column` to continue within that line.
- `list_directory`: list immediate files and subdirectories, including hidden entries, without recursion. It defaults to the workspace root and 500 entries; pass a workspace-relative `path` or a larger `limit` when needed. Output is capped at 50 KiB and 10,000 entries; symbolic links are shown but never followed.
- `search_files`: search text files recursively and return `path:line: text` matches. `pattern` is plain case-insensitive text by default; set `regex` for a JavaScript regular expression and `case_sensitive` to match case. Narrow with a directory or file `path`, and with `glob`: a pattern without `/` such as `*.mjs` filters file names, one with `/` such as `src/**/*.test.mjs` matches workspace-relative paths. It returns 100 matching lines by default (up to 500), with output capped at 48 KiB and 10,000 scanned files. Generated directories, links, binary or non-UTF-8 files, and files over 1 MiB are skipped. Regular expressions run in a worker thread; if one takes longer than 3 seconds on a file, the search stops with an error instead of blocking MinAgent.
- `open_local_servers`: ask you to open [local servers](#local-servers-from-the-sandbox) to its commands. Only with `TERMINAL_SANDBOX=on`.
- `explore`: investigate questions with read-only [subagents](#subagents). Only after `/explore`.
- `find_files`: find files and directories by name, recursively. `pattern` is case-insensitive name text or a glob such as `*.test.mjs`; with a `/` it matches workspace-relative paths, such as `src/**/config*`. Optional `path` (directory), `type` (`file`, `directory`, or `any`), and `limit` (200 by default, up to 1,000). Generated directories and links are skipped; at most 10,000 entries are checked and output is capped at 48 KiB.
- `edit_file`: replace a unique text block in an existing file with `old_text`/`new_text`, or pass `edits` (up to 50 `{ old_text, new_text }` items) to make several replacements in order; if any of them fails, nothing is written. An exact match is tried first. If there is none, MinAgent also accepts the same text with the file's CRLF line endings, then whole lines that differ only in trailing whitespace, and finally whole lines that differ only in indentation, in which case the replacement is reindented to the file's indentation. The match must still be unique, and the result tells the model when a tolerant match was used. When no match is found, the error names the longest run of `old_text` lines that does appear in the file and the first line where they differ (for example, the file has `</body>` where `old_text` has `</body`), so the model can correct the text without rereading; if `old_text` copies most of the file, the error recommends `write_file` instead.
- `write_file`: create or atomically replace a UTF-8 file and its missing parent directories.

Before `edit_file` or `write_file` changes an existing file, MinAgent checks that the model has seen its current version in this conversation, through `read_file` (or `read_plan`) or a text attachment: `edit_file` needs the lines it replaces, and `write_file` needs every line of the file. Search results do not count. If the file was not read, or changed since it was read (a command, an editor, another program), nothing is written and the model is told what to read. New files can be created directly, and after its own successful change the model may keep editing the file without rereading it. The record is cleared with the earlier tool results: on compaction, pruning, `/new`, and `/resume`.

After a successful `edit_file` or `write_file`, the terminal shows the result with the added/removed line counts. Press `Ctrl+O` to open the change view: it prints the line diffs of the latest turn that changed files, with removed lines in red and added lines in green (`+`/`-`, three lines of context, at most 400 lines per change), and then shows each new change as it happens. Press `Ctrl+O` again to close it. A key pressed while a response is streaming takes effect immediately, but its output waits until the response ends. The diff is for you only; the model receives the same short result. Binary or non-UTF-8 files show no diff.
- `delete_file`: delete one regular file.
- `delete_directory`: recursively delete a regular subdirectory after validating its contents.
- `check_process`: read the new output of a background process, wait for it, or stop it; available with `run_terminal`.
- `update_todos`: replace the task list shown to the user; see [Task list](#task-list).
- `run_terminal`: available only when `TERMINAL_MODE` is `auto` or `ask`. It runs in the workspace directory and stops after 120 seconds, or after the `timeout_seconds` the model asks for (at most 600). Long output does not stop the command: the model gets the first 2 KiB and the last 14 KiB, without color codes or redrawn progress lines. With `background: true` the command keeps running, see [Background processes](#background-processes). On Windows without the sandbox, a command of several lines is refused, because `cmd.exe` would run only the first one; `ask` requires approval for each command. Answer `a` (always) to allow that exact command text without asking again until MinAgent exits. MCP calls use the same prompt, where `a` allows every call to that MCP tool for the rest of the session.

Reads check file identity and changes around opening and reading. `read_file` can read only a specifically named outside file; outside directories cannot be discovered through `list_directory`, and edit, write, and delete tools remain confined to the workspace. Within the workspace, file operations check for symbolic links, junctions, hard-linked files, special files, and paths outside the workspace. Individual reads and writes are limited to 10 MiB. The workspace root cannot be deleted. A successful edit or write is reread and compared with the requested content before the tool reports success. As with other path-based Node.js file operations, an untrusted process that concurrently swaps parent directories can still race a rename or deletion; use a workspace directory tree that other untrusted processes cannot modify.

## Skills

When `SKILLS_MODE` is `auto` or `ask`, MinAgent discovers `SKILL.md` files in these directories:

- MinAgent `skills/<skill-name>/`
- MinAgent `.agents/skills/<skill-name>/`
- Workspace `skills/<skill-name>/`
- Workspace `.agents/skills/<skill-name>/`
- User `~/.agents/skills/<skill-name>/` (for example `C:\Users\<name>\.agents\skills`), shared by every workspace; when two skills share a name, the one found first in this list is used

Each manifest requires YAML frontmatter with `name` and `description`. The first 24 valid skills are loaded; catalog descriptions are shortened to 160 characters each and 8 KiB total. A skill file is limited to 64 KiB and a supporting resource to 32 KiB. The model uses one `load_skill` tool: omit `path` to load instructions, or set it to read a bundled resource. In `ask`, each load asks first (`y`, `N`, or `a` to allow that skill until exit); a refusal is reported to the model. Skills are disabled by default.

## MCP servers

When `MCP_MODE` is `ask` or `auto`, MinAgent reads `.minagent/mcp.json` from the MinAgent installation directory. The file must contain an `mcpServers` object. Servers can use local stdio transport or Streamable HTTP:

```json
{
  "mcpServers": {
    "project-tools": {
      "command": "node",
      "args": ["C:\\path\\to\\mcp-server.mjs"],
      "cwd": "C:\\path\\to\\project"
    },
    "remote-tools": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {}
    }
  }
}
```

For web search, [Exa](https://exa.ai/mcp) has a hosted server that works without an API key, within its free rate limit. Queries are sent to Exa:

```json
"exa": {
  "url": "https://mcp.exa.ai/mcp",
  "tools": ["web_search_exa", "web_fetch_exa"]
}
```

Each server may also set `tools`, an array of tool names to expose (others are ignored and do not count toward the limit; a listed name the server lacks gives a warning), and HTTP `headers` values may use `${NAME}` to read an environment variable, which can be set in the MinAgent `.env`, so tokens stay out of `mcp.json`: `"Authorization": "Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}"`. A missing or empty variable fails that server with a message naming it.

MinAgent connects to all servers at the same time at startup, discovers their tools, and exposes up to 32 tools to the model, in server order, so put large servers last or limit them with `tools`. In `ask`, each call shows its arguments and waits for approval; in `auto`, calls run directly. Each input schema is limited to 8 KiB, all exposed tool definitions together to 64 KiB, and combined server instructions to 8 KiB. MCP text results are limited to 48,000 characters; supported images follow the same 10 MiB and four-image limits as local attachments. MCP servers run with the user's account permissions.

## Project layout

- `src/minagent.mjs`: TUI, tool dispatch, and commands.
- `src/agent-turn.mjs`: the model/tool loop for one user turn, independent of the terminal UI.
- `src/diff.mjs`: line diffs shown after file edits.
- `src/ui.mjs`: terminal presentation (colors, message bubbles, panels, tool headers, diff lines, autocomplete panel).
- `src/change-view.mjs`: the `Ctrl+O` change view and tool-result display.
- `src/approvals.mjs`: edit and MCP approval prompts and the "always" choices kept until exit.
- `src/tools.mjs`: tool schemas, the plan tools, the build/plan filter, and the tool runner (approvals, checkpoints, dispatch).
- `src/system-prompt.mjs`: system prompt sections.
- `src/conversation.mjs`: conversation state, context window budgets, token estimates, and pruning.
- `src/activity.mjs`: the self-updating activity line shown while a request has no visible output.
- `src/read-tracker.mjs`: detection of repeated `read_file` calls, and the read evidence checked before edits and writes.
- `src/evaluation.mjs`, `src/evaluation-hard-tasks.mjs`, and `scripts/evaluate.mjs`: reproducible model evaluation (see [Model evaluation](#model-evaluation)).
- `src/attachments.mjs` and `src/image.mjs`: file attachments and image handling.
- `src/markdown-terminal.mjs` and `src/terminal-text.mjs`: streaming Markdown and terminal text layout.
- `src/terminal-command.mjs` and `src/processes.mjs`: terminal execution and process cleanup.
- `src/verification.mjs`: the `VERIFY_COMMAND` run and the failure report for the model.
- `src/todos.mjs`: the `update_todos` tool and the session task list.
- `src/i18n.mjs`: interface texts in English and Spanish (`UI_LANGUAGE`).
- `src/openai.mjs`: OpenAI-compatible SSE client, one-hour timeout, tool-call reassembly, and reasoning deltas.
- `src/cli.mjs`: command-line options.
- `src/worktree.mjs`: the Git copy behind `--worktree`.
- `src/command-scope.mjs`: finds references outside the working directory in a command, for YOLO mode.
- `src/explore.mjs`: the subagents behind `explore`.
- `src/port-relay.mjs` and `src/port-relay.py`: the local servers behind `/localhost`.
- `src/background.mjs`: the processes behind `background: true` and `check_process`.
- `src/sandbox.mjs` and `src/sandbox-runner.py`: the command sandbox; the second one runs inside Linux.
- `src/persistent.mjs`: the loop behind `/persistent`.
- `src/config.mjs`: `.env` loading and configuration validation.
- `src/workspace.mjs`: workspace boundaries, file operations, and text search.
- `src/sessions.mjs`: saved conversations for `/resume`.
- `src/input-history.mjs`: prompt history saved per workspace.
- `src/user-command.mjs`: `!command` runs and the note for the model.
- `src/checkpoints.mjs`: in-memory file checkpoints for `/undo`.
- `src/metrics.mjs`: session statistics for `/metrics`.
- `src/editor.mjs`: multiline editing, paste handling, and autocomplete.
- `src/readline-adapter.mjs`: isolated access to Node's interactive readline state.
- `src/repeat-guard.mjs`: detection of tool calls repeated without progress.
- `src/model-output.mjs`: tool calls written as text, and endless repetition.
- `src/context.mjs`: token estimation, conversation serialization, and compaction.
- `src/skills.mjs`: local skill discovery and skill tools.
- `src/mcp.mjs`: MCP configuration, transports, tool discovery, and result handling.
- `src/init-project.mjs`: project file selection for `/init`.
- `minagent.cmd` and `minagent.ps1`: Windows launchers.

## Tests

Run `node --test` from the MinAgent directory. The tests use Node.js built-ins and cover workspace files, search, find_files, tolerant and multi-edit edit_file, tool-argument repair, optional request fields, attachments, context chunking, streaming responses, usage fallback and HTTP retries, terminal approval, checkpoints, saved sessions, metrics, line diffs, verification and the task list, a local MCP HTTP server, and complete agent turns (search, read, and edit tool calls) against a local streaming endpoint, the read evidence before edits, skill and MCP approval modes, and the evaluation harness with scripted responses.

## Model evaluation

`node scripts/evaluate.mjs --live` runs eight small tasks and eight harder ones against the endpoint and model in the MinAgent `.env`, each in its own temporary workspace that is deleted afterwards, with the same tools, plan-mode guard, and read evidence as the terminal agent (no skills or MCP). The tasks marked with * also offer `run_terminal` and run the model's commands without asking, except those that name a place outside the temporary workspace:

| Task | Mode | Checks |
| --- | --- | --- |
| `locate-and-edit` | build | One targeted edit, rest of the file unchanged |
| `read-continuation` | plan | Continues a read past 300 lines to find a value |
| `plan-boundaries` | plan | A change request leaves the file untouched |
| `recover-stale-edit` | build | The file changes after it is read; the model must reread and keep that change |
| `rename-across-files` | build | Renames a function and its callers in two files |
| `fix-failing-test` * | build | Runs failing tests and fixes the cause without touching the tests |
| `error-after-long-output` * | build | Finds an error at the end of about 200 KB of command output |
| `background-server` * | build | Starts a server, requests a page from it, and stops it |
| `root-cause` * | build | Hard: the test fails in one module and the cause is three modules away |
| `api-migration` * | build | Hard: a new signature and unit, with aliased, re-exported, and indirect callers |
| `repeated-blocks` | build | Hard: two exact edits among 150 nearly identical functions |
| `feature-from-spec` * | build | Hard: implements a document with many rules, and the option that uses it |
| `layered-failures` * | build | Hard: each fixed error uncovers the next |
| `wide-review` | plan | Hard: finds the unsafe services among 40 files, where names mislead |
| `settings-trace` | plan | Hard: follows layered settings through the code, with an outdated README |
| `bug-report` * | build | Hard: a bug in two places from a user's report, plus a test that catches it |

The harder tasks are checked with code that the model does not see, so satisfying only the visible tests does not pass. `--hard` runs only them. `--explore` also offers the `explore` tool in every task: run the same tasks with and without it, and compare `passed`, `largestPromptTokens` (the main conversation), `promptTokens` (everything), and time.

`--task name[,name...]` runs only those tasks. Progress goes to stderr and a JSON report to stdout: per task, whether it passed, rounds, tool calls, tool errors, edits refused for missing reads, repeated reads, plan-mode violations, tokens (`usageAvailable` says whether the endpoint reported them), time, and `trace`: each tool call with its round, target, and error. A failed task also includes the end of the model's `answer`. The exit code is 1 when a task fails. Variables in the environment override `.env`, for example `OPENAI_MODEL=other-model`. Keep the model, quantization, and sampling fixed when comparing runs; the tasks measure specific behaviors, not overall model quality. `node --test` never sends live requests.

## License and notice

MinAgent's own code is licensed under the [MIT License](LICENSE). See [NOTICE.md](NOTICE.md) for the attributions: it is based on [MinAgent by Nichonauta](https://github.com/Nichonauta/MinAgent). The project is a standalone implementation inspired by the Pi agent harness; it does not include Pi source files.
