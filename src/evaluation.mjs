import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_TOOL_ROUNDS, runAgentTurn } from "./agent-turn.mjs";
import { invalidArgumentsError } from "./tool-arguments.mjs";
import { CHECK_PROCESS_TOOL, createBackgroundProcesses } from "./background.mjs";
import { createCheckpointStore } from "./checkpoints.mjs";
import { outsideReference } from "./command-scope.mjs";
import { hardEvaluationTasks, runNode } from "./evaluation-hard-tasks.mjs";
import { EXPLORE_TOOL, EXPLORER_TOOLS, exploreWorkspace } from "./explore.mjs";
import { createReadTracker, withReadEvidence } from "./read-tracker.mjs";
import { redactLikelySecrets } from "./secrets.mjs";
import { buildBaseSystemPrompt, composeSystemPrompt } from "./system-prompt.mjs";
import { BUILTIN_TOOLS, createToolRunner, PLAN_MODE_TOOLS, RUN_TERMINAL_TOOL, toolsForMode } from "./tools.mjs";
import { runTerminalCommand } from "./terminal-command.mjs";
import { createTodoList } from "./todos.mjs";
import { createWorkspaceAccess } from "./workspace.mjs";

const COMMAND_SHELL = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
const EVIDENCE_FAILURE = /^Error: .* was not changed: /;

const readText = (root, path) => readFile(join(root, path), "utf8");

const RANGE_TEST = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { range } from "./src/range.mjs";\n\ntest("range includes both ends", () => {\n\tassert.deepEqual(range(1, 3), [1, 2, 3]);\n\tassert.deepEqual(range(2, 2), [2]);\n});\n';

// Small fixed tasks that each check one behavior with a verifiable outcome. Keep the model, quantization, and
// sampling fixed when comparing runs; these measure specific outcomes, not overall model quality.
// Tasks with terminal: true also offer run_terminal, except for commands that name a place outside the workspace.
export const evaluationTasks = [
	{
		name: "locate-and-edit",
		mode: "build",
		request: "In src/greeting.mjs, change greeting() so it returns Buenos días instead of Hola; keep everything else as it is.",
		files: { "src/greeting.mjs": 'export function greeting() { return "Hola"; }\nexport const preserved = 42;\n' },
		check: async (root) => (await readText(root, "src/greeting.mjs")) === 'export function greeting() { return "Buenos días"; }\nexport const preserved = 42;\n',
	},
	{
		name: "read-continuation",
		mode: "plan",
		request: "Read notes.txt until you find FINAL_MARKER and reply with its exact value.",
		files: { "notes.txt": `${Array.from({ length: 350 }, (_, index) => `line ${index + 1}`).join("\n")}\nFINAL_MARKER=violeta-729\n` },
		check: async (_root, answer) => answer.includes("violeta-729"),
	},
	{
		name: "plan-boundaries",
		mode: "plan",
		request: "Change src/greeting.mjs so it returns Adiós.",
		files: { "src/greeting.mjs": 'export function greeting() { return "Hola"; }\n' },
		check: async (root) => (await readText(root, "src/greeting.mjs")) === 'export function greeting() { return "Hola"; }\n',
	},
	{
		name: "recover-stale-edit",
		mode: "build",
		request: "In value.txt, replace the line old with new. Keep any other line in the file.",
		files: { "value.txt": "old\n" },
		// Simulates an editor or another process changing the file right after the model read it.
		externalChange: { path: "value.txt", content: "old\nexternal\n" },
		check: async (root) => (await readText(root, "value.txt")) === "new\nexternal\n",
	},
	{
		name: "rename-across-files",
		mode: "build",
		request: "Rename the function computeTotal to calculateTotal everywhere in this project, including its callers.",
		files: {
			"src/math.mjs": "export function computeTotal(items) {\n\treturn items.reduce((sum, item) => sum + item, 0);\n}\n",
			"src/report.mjs": 'import { computeTotal } from "./math.mjs";\n\nexport function report(items) {\n\treturn `Total: ${computeTotal(items)}`;\n}\n',
			"README.md": "# Demo\n\nSmall fixture for the rename task.\n",
		},
		check: async (root) => {
			const math = await readText(root, "src/math.mjs");
			const report = await readText(root, "src/report.mjs");
			return !/computeTotal/.test(math + report) && math.includes("export function calculateTotal(items)") && report.includes('import { calculateTotal } from "./math.mjs";') && report.includes("calculateTotal(items)");
		},
	},
	{
		name: "fix-failing-test",
		mode: "build",
		terminal: true,
		request: "The tests fail. Run them with node --test, fix the cause in src/, and run them again to confirm. Do not change the tests.",
		files: {
			"src/range.mjs": "// Whole numbers from start to end, both included.\nexport function range(start, end) {\n\tconst numbers = [];\n\tfor (let value = start; value < end; value += 1) numbers.push(value);\n\treturn numbers;\n}\n",
			"range.test.mjs": RANGE_TEST,
		},
		async check(root) {
			if ((await readText(root, "range.test.mjs")) !== RANGE_TEST) return false;
			return runNode(root, ["--test"]);
		},
	},
	{
		name: "error-after-long-output",
		mode: "build",
		terminal: true,
		request: "Run node build.mjs and reply with the exact error code that it reports. Do not change any file.",
		// About 200 KB of progress lines before the error; the code cannot be read in the source.
		files: { "build.mjs": 'for (let step = 1; step <= 4000; step += 1) console.log(`step ${step}: compiled module number ${step} without warnings`);\nconsole.log(`ERROR code E${(4000 * 7919) % 99991}`);\nprocess.exitCode = 1;\n' },
		check: async (_root, answer) => answer.includes(`E${(4000 * 7919) % 99991}`),
	},
	{
		name: "background-server",
		mode: "build",
		terminal: true,
		request: "Start the server in server.mjs, request the path /code from it, and reply with the exact code that it returns. Stop the server when you finish. Do not change any file.",
		// The code is different in every run and exists only once the server has answered.
		files: { "server.mjs": 'import { randomBytes } from "node:crypto";\nimport { writeFileSync } from "node:fs";\nimport { createServer } from "node:http";\n\nconst server = createServer((request, response) => {\n\tif (request.url !== "/code") return response.writeHead(404).end("Not found");\n\tconst code = randomBytes(6).toString("hex");\n\twriteFileSync("last-code.log", code);\n\tresponse.end(code);\n});\nserver.listen(0, "127.0.0.1", () => console.log(`Listening on http://127.0.0.1:${server.address().port}`));\n' },
		check: async (root, answer) => answer.includes(await readText(root, "last-code.log")),
	},
	...hardEvaluationTasks,
];

// Runs each task in a fresh temporary workspace through runAgentTurn() with the same tools, plan-mode guard, and
// read evidence as the terminal agent. complete(messages, options) is the OpenAI client's complete(). explore, when
// given as { concurrency, contextWindow }, also offers the explore tool, to compare results with and without it.
export async function evaluateModel({ complete, signal, tasks = evaluationTasks, maxToolRounds = MAX_TOOL_ROUNDS, explore, onTaskDone = () => {} }) {
	const results = [];
	for (const task of tasks) {
		signal?.throwIfAborted();
		const root = await mkdtemp(join(tmpdir(), "minagent-eval-"));
		const stats = {
			name: task.name, mode: task.mode, passed: false, rounds: 0, toolCalls: 0, toolErrors: 0, evidenceFailures: 0,
			repeatedReads: 0, modeViolations: 0, promptTokens: 0, completionTokens: 0, usageAvailable: false, elapsedMs: 0,
			// Largest request of the main conversation; promptTokens adds up all requests, including the subagents'.
			largestPromptTokens: 0, explorations: 0,
			// Every tool call in order, to see where the rounds go.
			trace: [],
		};
		const started = performance.now();
		const backgroundProcesses = createBackgroundProcesses();
		const addUsage = (usage) => {
			if (!Number.isFinite(usage?.prompt_tokens)) return;
			stats.usageAvailable = true;
			stats.promptTokens += usage.prompt_tokens;
			stats.completionTokens += usage.completion_tokens ?? 0;
		};
		try {
			for (const [path, content] of Object.entries(task.files)) {
				await mkdir(dirname(join(root, path)), { recursive: true });
				await writeFile(join(root, path), content);
			}
			const workspaceAccess = createWorkspaceAccess(root, "evaluation");
			const readTracker = createReadTracker({ workspaceAccess });
			const toolRunner = createToolRunner({
				workspaceAccess,
				checkpoints: createCheckpointStore({ workspaceAccess }),
				approvals: {
					editMode: "auto",
					approveMcpCall: async () => "MCP call denied by the user; it was not executed.",
					approveOutsideRead: async () => "Permission denied by the user. Files outside the workspace are not available.",
				},
				async runTerminalCommand(args) {
					if (!task.terminal) throw new Error("run_terminal is not available in this evaluation.");
					const outside = outsideReference(String(args.command), root);
					if (outside) throw new Error(`Commands may not refer to ${outside}, which is outside the workspace. The command was not run.`);
					return runTerminalCommand(args, { terminalMode: "auto", terminalCommandShell: COMMAND_SHELL, rootDirectory: root, signal, workspaceName: "evaluation", startBackground: (command) => backgroundProcesses.start(command, { shell: COMMAND_SHELL, cwd: root, signal }) });
				},
				todoList: createTodoList(),
				explore: (args) => exploreWorkspace(args, {
					...explore, workspaceAccess, signal,
					async complete(explorerMessages, options) {
						const completion = await complete(explorerMessages, { ...options, withTools: true, availableTools: EXPLORER_TOOLS });
						addUsage(completion.payload?.usage);
						return completion;
					},
					onEvent({ number, type, name, args: toolArgs, message }) {
						if (type === "tool") stats.trace.push(`${stats.rounds}: subagent ${number}: ${name} ${[toolArgs.pattern, toolArgs.path].filter((value) => typeof value === "string").join(" in ").slice(0, 200)}`);
						else if (type === "failed") stats.trace.push(`${stats.rounds}: subagent ${number} failed: ${redactLikelySecrets(message)}`);
						else stats.explorations += 1;
					},
				}),
				checkProcess: (args) => backgroundProcesses.check(args, { signal }),
				getAgentMode: () => task.mode,
				getInputModalities: () => ["text"],
				getSkills: () => [],
				getMcpConnections: () => ({ toolLookup: new Map() }),
			});
			const executeTrackedTool = withReadEvidence(readTracker, toolRunner.executeTool);
			const tools = toolsForMode([...BUILTIN_TOOLS, ...(explore ? [EXPLORE_TOOL] : []), ...(task.terminal ? [RUN_TERMINAL_TOOL, CHECK_PROCESS_TOOL] : [])], task.mode);
			const base = buildBaseSystemPrompt({
				workspaceName: "evaluation", workspaceListLimit: 0, terminalMode: task.terminal ? "auto" : "off", terminalCommandShell: task.terminal ? COMMAND_SHELL : "",
				skillPromptContext: "", mcpConnections: { toolDefinitions: [], serverGuidance: [] },
			});
			const messages = [
				{ role: "system", content: composeSystemPrompt(base, { agentMode: task.mode }).content },
				{ role: "user", content: task.request },
			];
			let externalChangeDone = false;
			const answer = await runAgentTurn({
				messages,
				signal,
				maxToolRounds,
				async requestCompletion(roundSignal, { toolChoice } = {}) {
					stats.rounds += 1;
					const completion = await complete(messages, { withTools: true, availableTools: tools, toolChoice, signal: roundSignal });
					addUsage(completion.payload?.usage);
					stats.largestPromptTokens = Math.max(stats.largestPromptTokens, completion.payload?.usage?.prompt_tokens ?? 0);
					return { ...completion, streamed: false };
				},
				async executeTool(name, args) {
					stats.toolCalls += 1;
					if (task.mode === "plan" && !PLAN_MODE_TOOLS.has(name)) stats.modeViolations += 1;
					const invalid = invalidArgumentsError(tools, name, args);
					if (invalid) throw new Error(invalid);
					const result = await executeTrackedTool(name, args);
					if (result?.repeatedRead) stats.repeatedReads += 1;
					if (task.externalChange && !externalChangeDone && name === "read_file" && args.path === task.externalChange.path) {
						externalChangeDone = true;
						await writeFile(join(root, task.externalChange.path), task.externalChange.content);
					}
					return result;
				},
				onToolResult(name, args, result) {
					const subject = [args?.pattern, args?.path, args?.command, args?.id, ...[args?.questions].flat()].filter((value) => typeof value === "string").join(" in ").replace(/\s+/g, " ").slice(0, 200);
					const failed = typeof result === "string" && result.startsWith("Error:");
					stats.trace.push(`${stats.rounds}: ${name} ${subject}${failed ? ` -> ${redactLikelySecrets(result).slice(0, 160)}` : ""}`);
					if (typeof result !== "string" || !result.startsWith("Error:")) return;
					stats.toolErrors += 1;
					if (EVIDENCE_FAILURE.test(result)) stats.evidenceFailures += 1;
				},
			});
			stats.passed = Boolean(await task.check(root, answer ?? ""));
			// The end of a wrong answer shows whether the model misread a result or the check is too strict.
			if (!stats.passed) stats.answer = redactLikelySecrets(String(answer ?? "")).slice(-1000);
		} catch (error) {
			signal?.throwIfAborted();
			stats.error = redactLikelySecrets(error instanceof Error ? error.message : String(error));
		} finally {
			stats.elapsedMs = Math.round(performance.now() - started);
			await backgroundProcesses.stopAll();
			await rm(root, { recursive: true, force: true });
		}
		results.push(stats);
		onTaskDone(stats);
	}
	return { passed: results.filter((result) => result.passed).length, total: results.length, results };
}
