import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { missingArgumentsError, runAgentTurn } from "./agent-turn.mjs";
import { createCheckpointStore } from "./checkpoints.mjs";
import { createReadTracker, withReadEvidence } from "./read-tracker.mjs";
import { redactLikelySecrets } from "./secrets.mjs";
import { buildBaseSystemPrompt, composeSystemPrompt } from "./system-prompt.mjs";
import { BUILTIN_TOOLS, createToolRunner, PLAN_MODE_TOOLS, toolsForMode } from "./tools.mjs";
import { createWorkspaceAccess } from "./workspace.mjs";

const MAX_EVALUATION_ROUNDS = 16;
const EVIDENCE_FAILURE = /^Error: .* was not changed: /;

const readText = (root, path) => readFile(join(root, path), "utf8");

// Small fixed tasks that each check one behavior with a verifiable outcome. Keep the model, quantization, and
// sampling fixed when comparing runs; these measure specific outcomes, not overall model quality.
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
];

// Runs each task in a fresh temporary workspace through runAgentTurn() with the same tools, plan-mode guard, and
// read evidence as the terminal agent. complete(messages, options) is the OpenAI client's complete().
export async function evaluateModel({ complete, signal, tasks = evaluationTasks, maxToolRounds = MAX_EVALUATION_ROUNDS, onTaskDone = () => {} }) {
	const results = [];
	for (const task of tasks) {
		signal?.throwIfAborted();
		const root = await mkdtemp(join(tmpdir(), "minagent-eval-"));
		const stats = {
			name: task.name, mode: task.mode, passed: false, rounds: 0, toolCalls: 0, toolErrors: 0, evidenceFailures: 0,
			repeatedReads: 0, modeViolations: 0, promptTokens: 0, completionTokens: 0, usageAvailable: false, elapsedMs: 0,
		};
		const started = performance.now();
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
				runTerminalCommand: async () => { throw new Error("run_terminal is not available in evaluations."); },
				getAgentMode: () => task.mode,
				getInputModalities: () => ["text"],
				getSkills: () => [],
				getMcpConnections: () => ({ toolLookup: new Map() }),
			});
			const executeTrackedTool = withReadEvidence(readTracker, toolRunner.executeTool);
			const tools = toolsForMode(BUILTIN_TOOLS, task.mode);
			const base = buildBaseSystemPrompt({
				workspaceName: "evaluation", workspaceListLimit: 0, terminalMode: "off", terminalCommandShell: "",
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
					const usage = completion.payload?.usage;
					if (Number.isFinite(usage?.prompt_tokens)) {
						stats.usageAvailable = true;
						stats.promptTokens += usage.prompt_tokens;
						stats.completionTokens += usage.completion_tokens ?? 0;
					}
					return { ...completion, streamed: false };
				},
				async executeTool(name, args) {
					stats.toolCalls += 1;
					if (task.mode === "plan" && !PLAN_MODE_TOOLS.has(name)) stats.modeViolations += 1;
					const missing = missingArgumentsError(tools, name, args);
					if (missing) throw new Error(missing);
					const result = await executeTrackedTool(name, args);
					if (result?.repeatedRead) stats.repeatedReads += 1;
					if (task.externalChange && !externalChangeDone && name === "read_file" && args.path === task.externalChange.path) {
						externalChangeDone = true;
						await writeFile(join(root, task.externalChange.path), task.externalChange.content);
					}
					return result;
				},
				onToolResult(_name, _args, result) {
					if (typeof result !== "string" || !result.startsWith("Error:")) return;
					stats.toolErrors += 1;
					if (EVIDENCE_FAILURE.test(result)) stats.evidenceFailures += 1;
				},
			});
			stats.passed = Boolean(await task.check(root, answer ?? ""));
		} catch (error) {
			signal?.throwIfAborted();
			stats.error = redactLikelySecrets(error instanceof Error ? error.message : String(error));
		} finally {
			stats.elapsedMs = Math.round(performance.now() - started);
			await rm(root, { recursive: true, force: true });
		}
		results.push(stats);
		onTaskDone(stats);
	}
	return { passed: results.filter((result) => result.passed).length, total: results.length, results };
}
