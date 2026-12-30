import { CHANGE_VIEW_MAX_LINES } from "./change-view.mjs";
import { formatLineDiff } from "./diff.mjs";
import { executeMcpTool } from "./mcp.mjs";
import { executeSkillTool } from "./skills.mjs";
import { DEFAULT_COMMAND_TIMEOUT_SECONDS, MAX_COMMAND_TIMEOUT_SECONDS } from "./terminal-command.mjs";
import { UPDATE_TODOS_TOOL } from "./todos.mjs";

// Schemas of the built-in workspace tools sent to the model; run_terminal is added only when TERMINAL_MODE allows it.
export const BUILTIN_TOOLS = [
	{
		type: "function",
		function: {
			name: "read_file",
			description: "Read a workspace file or a specifically user-provided file path outside it; never list outside directories.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					offset: { type: "integer", minimum: 1, description: "First line to return, starting at 1" },
					limit: { type: "integer", minimum: 1, description: "Maximum number of lines to return" },
					column: { type: "integer", minimum: 1, description: "Character position within the first returned line, starting at 1; use the continuation value for long lines" },
				},
				required: ["path"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "list_directory",
			description: "List immediate workspace entries (default: root), including hidden entries; do not follow links. Raise limit if truncated.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					limit: { type: "integer", minimum: 1, maximum: 10000, description: "Maximum entries to return; defaults to 500" },
				},
			},
		},
	},
	{
		type: "function",
		function: {
			name: "search_files",
			description: "Search workspace text files recursively and return path:line matches. Skips generated directories, links, binary files, and files over 1 MiB.",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", description: "Text to find; a JavaScript regular expression when regex is true" },
					path: { type: "string", description: "Directory or file to search; defaults to the workspace root" },
					glob: { type: "string", description: "File filter such as *.mjs, or a path pattern such as src/**/*.test.mjs" },
					regex: { type: "boolean", description: "Treat pattern as a regular expression; defaults to false" },
					case_sensitive: { type: "boolean", description: "Defaults to false" },
					limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum matching lines; defaults to 100" },
				},
				required: ["pattern"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "find_files",
			description: "Find workspace files and directories by name, recursively. Skips generated directories and links.",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", description: "Name text or glob such as *.test.mjs; with a slash it matches relative paths, e.g. src/**/config*" },
					path: { type: "string", description: "Directory to search; defaults to the workspace root" },
					type: { type: "string", enum: ["file", "directory", "any"], description: "Defaults to any" },
					limit: { type: "integer", minimum: 1, maximum: 1000, description: "Maximum paths; defaults to 200" },
				},
				required: ["pattern"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "edit_file",
			description: "Replace a unique text block in an existing workspace file. Keep old_text short: the lines that change plus a little context; to rewrite most of a file, use write_file. For several changes to one file, pass edits; they apply in order and all succeed or none do.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					old_text: { type: "string", description: "Non-empty text to replace, copied from the file; it must occur once" },
					new_text: { type: "string", description: "Replacement text" },
					edits: {
						type: "array",
						description: "Several replacements, instead of old_text/new_text",
						items: {
							type: "object",
							properties: { old_text: { type: "string" }, new_text: { type: "string" } },
							required: ["old_text", "new_text"],
						},
					},
				},
				required: ["path"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "write_file",
			description: "Create or replace a workspace file.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					content: { type: "string", description: "Complete file contents" },
				},
				required: ["path", "content"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "delete_file",
			description: "Delete one regular file inside the workspace.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
				},
				required: ["path"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "delete_directory",
			description: "Recursively delete a workspace subdirectory; linked or special entries are blocked.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
				},
				required: ["path"],
			},
		},
	},
	UPDATE_TODOS_TOOL,
];

export const RUN_TERMINAL_TOOL = {
	type: "function",
	function: {
		name: "run_terminal",
		description: "Run a shell command in the workspace and wait for it to finish; for one that does not end, such as a server, use background: true. Each call starts a new shell in the workspace root, with no input; long output keeps its start and end.",
		parameters: {
			type: "object",
			properties: {
				command: { type: "string" },
				timeout_seconds: { type: "integer", minimum: 1, maximum: MAX_COMMAND_TIMEOUT_SECONDS, description: `Stop the command after this time; defaults to ${DEFAULT_COMMAND_TIMEOUT_SECONDS}. Raise it for long builds, installs, or tests` },
				background: { type: "boolean", description: "Leave the command running and return its process id for check_process" },
			},
			required: ["command"],
		},
	},
};

// Plan files live in this workspace folder; read_plan and write_plan accept only a file name inside it.
export const PLANS_DIRECTORY = "plans";

// Offered only in plan mode; in build mode the model reads plans with read_file.
export const PLAN_TOOLS = [
	{
		type: "function",
		function: {
			name: "read_plan",
			description: `Read a Markdown plan from ${PLANS_DIRECTORY}/. Without name, list the saved plans.`,
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "Plan file name such as auth-refactor.md" },
					offset: { type: "integer", minimum: 1, description: "First line to return, starting at 1" },
					limit: { type: "integer", minimum: 1, description: "Maximum number of lines to return" },
				},
			},
		},
	},
	{
		type: "function",
		function: {
			name: "write_plan",
			description: `Create or replace a Markdown plan in ${PLANS_DIRECTORY}/. Use it when the user asks to save or update a plan.`,
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "Plan file name such as auth-refactor.md; .md is added if missing" },
					content: { type: "string", description: "Complete plan in Markdown" },
				},
				required: ["name", "content"],
			},
		},
	},
];

// Plan mode offers only these tools: reading the workspace, the task list, and the plan tools. Skills, MCP,
// run_terminal, and the file-changing tools are hidden and blocked.
export const PLAN_MODE_TOOLS = new Set(["read_file", "list_directory", "search_files", "find_files", "explore", "update_todos", ...PLAN_TOOLS.map((tool) => tool.function.name)]);
const CHECKPOINTED_TOOLS = new Set(["write_file", "edit_file", "delete_file"]);
const APPROVED_CHANGE_TOOLS = new Set([...CHECKPOINTED_TOOLS, "delete_directory"]);

// The tools sent to the model in the given mode: build sends every configured tool, plan the read-only and plan tools.
export function toolsForMode(tools, mode) {
	if (mode !== "plan") return tools;
	return [...tools.filter((tool) => PLAN_MODE_TOOLS.has(tool.function.name)), ...PLAN_TOOLS];
}

// Turns a plan name into its workspace path, plans/<name>.md; rejects folders and anything but a plain file name.
export function planFilePath(name) {
	const trimmed = typeof name === "string" ? name.trim().replace(/^plans[\\/]/i, "") : "";
	if (!/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,99}$/u.test(trimmed) || trimmed.includes("..")) {
		throw new Error(`Invalid plan name ${JSON.stringify(String(name ?? ""))}: use a file name such as auth-refactor.md, without folders.`);
	}
	return `${PLANS_DIRECTORY}/${/\.md$/i.test(trimmed) ? trimmed : `${trimmed}.md`}`;
}

// Runs one tool call: plan-mode guard, EDIT_MODE=ask approval, /undo checkpoints, terminal diff, and dispatch to the
// workspace, run_terminal, skills, or MCP. Getters cover state that changes after startup.
export function createToolRunner({ workspaceAccess, checkpoints, approvals, runTerminalCommand, getAgentMode, getInputModalities, getSkills, getMcpConnections, getSignal = () => undefined, todoList, checkProcess, explore, openLocalServers }) {
	async function executeTool(name, args) {
		if (getAgentMode() === "plan" && !PLAN_MODE_TOOLS.has(name)) {
			throw new Error(`Plan mode only reads the workspace and writes plans, so ${name} was not run. Put the change in your plan instead; the user switches to build mode with Tab.`);
		}
		// write_plan is a write_file limited to plans/, so it gets the same approval, checkpoint, and diff.
		if (name === "write_plan") {
			args = { path: planFilePath(args.name), content: args.content };
			name = "write_file";
		}
		let diffShown = false;
		if (APPROVED_CHANGE_TOOLS.has(name) && approvals.editMode === "ask") {
			const approval = await approvals.requestChange(name, args);
			if (approval.denial) return approval.denial;
			diffShown = approval.diffShown;
		}
		const result = await executeApprovedTool(name, args);
		if (diffShown && result && typeof result === "object") result.diffShown = true;
		return result;
	}

	async function executeApprovedTool(name, args) {
		if (!CHECKPOINTED_TOOLS.has(name) || typeof args.path !== "string") return dispatchTool(name, args);
		const capture = await checkpoints.capture(args.path);
		let result;
		try {
			result = await dispatchTool(name, args);
		} catch (error) {
			await checkpoints.record(capture);
			throw error;
		}
		const after = await checkpoints.record(capture);
		return name === "delete_file" ? result : withDisplayDiff(result, capture?.current, after);
	}

	// Keeps the model's tool text unchanged and adds a line diff for the terminal only.
	function withDisplayDiff(result, before, after) {
		if (typeof result !== "string" || before === undefined || !Buffer.isBuffer(after)) return result;
		let beforeText;
		let afterText;
		try {
			const decoder = new TextDecoder("utf-8", { fatal: true });
			beforeText = before === null ? "" : decoder.decode(before);
			afterText = decoder.decode(after);
		} catch {
			return result;
		}
		const diff = formatLineDiff(beforeText, afterText, { context: 3, maxLines: CHANGE_VIEW_MAX_LINES });
		return {
			toolText: result,
			displayText: `${result} · +${diff.added} -${diff.removed}${before === null ? " · new file" : ""}`,
			diffLines: diff.lines,
		};
	}

	async function dispatchTool(name, args) {
		const inputModalities = getInputModalities();
		switch (name) {
			case "read_file": {
				const outsidePath = workspaceAccess.outsidePath(args.path);
				const denial = outsidePath && await approvals.approveOutsideRead(outsidePath);
				if (denial) return denial;
				return workspaceAccess.readFile(args, { imageEnabled: inputModalities.includes("image") });
			}
			case "list_directory":
				return workspaceAccess.listDirectory(args);
			case "search_files":
				return workspaceAccess.searchFiles(args);
			case "find_files":
				return workspaceAccess.findFiles(args);
			case "edit_file":
				return workspaceAccess.editFile(args);
			case "write_file":
				return workspaceAccess.writeFile(args);
			case "delete_file":
				return workspaceAccess.deleteFile(args);
			case "delete_directory":
				return workspaceAccess.deleteDirectory(args);
			case "run_terminal":
				return runTerminalCommand(args);
			case "explore":
				if (!explore) throw new Error("Subagents are not available.");
				return explore(args);
			case "open_local_servers":
				if (!openLocalServers) throw new Error("Commands do not run in the sandbox, so there is nothing to open.");
				return openLocalServers(args);
			case "check_process":
				if (!checkProcess) throw new Error("There are no background processes.");
				return checkProcess(args);
			case "read_plan":
				return readPlan(args);
			case "update_todos":
				if (!todoList) throw new Error("The task list is not available.");
				return todoList.replace(args.todos);
			case "load_skill":
			case "read_skill_resource": {
				const denial = await approvals.approveSkillCall?.(name, args);
				if (denial) return denial;
				return executeSkillTool(name, args, getSkills());
			}
			default:
				const mcpConnections = getMcpConnections();
				const mcpTool = mcpConnections.toolLookup.get(name);
				if (mcpTool) {
					const denial = await approvals.approveMcpCall(name, `${mcpTool.serverName}/${mcpTool.remoteToolName}`, args);
					if (denial) return denial;
					return executeMcpTool(name, args, mcpConnections.toolLookup, inputModalities.includes("image"), getSignal());
				}
				throw new Error(`Tool is not available: ${name}`);
		}
	}

	async function readPlan(args) {
		if (args.name !== undefined && args.name !== "") {
			return workspaceAccess.readFile({ path: planFilePath(args.name), offset: args.offset, limit: args.limit });
		}
		let listing;
		try {
			listing = await workspaceAccess.findFiles({ pattern: "*.md", path: PLANS_DIRECTORY, type: "file" });
		} catch (error) {
			if (/does not exist/.test(error.message)) return `No plans saved yet; ${PLANS_DIRECTORY}/ does not exist.`;
			throw error;
		}
		return listing;
	}

	return { executeTool };
}
