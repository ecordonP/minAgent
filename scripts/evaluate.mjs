import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfiguration } from "../src/config.mjs";
import { evaluateModel, evaluationTasks } from "../src/evaluation.mjs";
import { hardEvaluationTasks } from "../src/evaluation-hard-tasks.mjs";
import { explorerConcurrency } from "../src/explore.mjs";
import { createOpenAiClient } from "../src/openai.mjs";
import { BUILTIN_TOOLS } from "../src/tools.mjs";

const usage = `Usage: node scripts/evaluate.mjs --live [--hard | --task name[,name...]] [--explore]
Runs ${evaluationTasks.length} small tasks against the endpoint configured in the MinAgent .env, each in its own temporary
workspace, and prints JSON metrics. It sends real requests; no files of your projects are read or changed.
Tasks that use the terminal run the model's commands without asking, only in that workspace unless a program leaves it.
--explore also offers the explore tool (subagents), to compare the results with and without it.
--hard runs only the harder tasks: ${hardEvaluationTasks.map((task) => task.name).join(", ")}.
Tasks: ${evaluationTasks.map((task) => task.name).join(", ")}`;

const argv = process.argv.slice(2);
if (!argv.includes("--live")) {
	console.log(usage);
} else {
	const taskIndex = argv.indexOf("--task");
	const names = taskIndex >= 0 ? (argv[taskIndex + 1] ?? "").split(",").filter(Boolean) : [];
	const unknown = names.filter((name) => !evaluationTasks.some((task) => task.name === name));
	if (unknown.length > 0) {
		console.error(`Unknown task: ${unknown.join(", ")}\n\n${usage}`);
		process.exit(2);
	}
	const tasks = names.length > 0 ? evaluationTasks.filter((task) => names.includes(task.name)) : argv.includes("--hard") ? hardEvaluationTasks : evaluationTasks;
	const config = await loadConfiguration({ appDirectory: join(dirname(fileURLToPath(import.meta.url)), "..", "src") });
	const thinking = config.thinkingMode === "auto" ? undefined : { enable_thinking: config.thinkingMode === "on" };
	const client = createOpenAiClient({
		endpoint: config.endpoint, apiKey: config.apiKey, model: config.model, tools: BUILTIN_TOOLS,
		requestFields: { ...config.sampling, chat_template_kwargs: thinking },
	});
	const props = argv.includes("--explore") ? await client.serverProps() : null;
	const explore = argv.includes("--explore") ? { concurrency: explorerConcurrency(props?.totalSlots), contextWindow: props?.contextSize ?? config.contextWindow } : undefined;
	const controller = new AbortController();
	process.once("SIGINT", () => controller.abort());
	const output = await evaluateModel({
		complete: (messages, options) => client.complete(messages, options),
		signal: controller.signal,
		tasks,
		explore,
		onTaskDone: (stats) => console.error(`${stats.passed ? "PASS" : "FAIL"} ${stats.name} · ${stats.rounds} rounds · ${stats.toolCalls} tool calls · ${(stats.elapsedMs / 1000).toFixed(1)} s${stats.error ? ` · ${stats.error}` : ""}`),
	});
	console.log(JSON.stringify({ model: config.model, endpoint: config.endpoint, thinking: config.thinkingMode, sampling: config.sampling, explore: explore ?? false, ...output }, null, 2));
	if (output.passed !== output.total) process.exitCode = 1;
}
