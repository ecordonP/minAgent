import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateMessageTokens } from "../src/context.mjs";
import { evaluateModel, evaluationTasks } from "../src/evaluation.mjs";
import { EXPLORE_TOOL, EXPLORER_TOOLS, explorerConcurrency, exploreWorkspace } from "../src/explore.mjs";
import { BUILTIN_TOOLS, toolsForMode } from "../src/tools.mjs";
import { createWorkspaceAccess } from "../src/workspace.mjs";

const call = (name, args, id = name) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const reply = (content, ...calls) => ({ payload: {}, message: { content, ...(calls.length > 0 ? { tool_calls: calls } : {}) } });

async function setup(t) {
	const root = await mkdtemp(join(tmpdir(), "minagent-explore-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(root, "a.txt"), "alpha\n");
	const events = [];
	const explore = (questions, complete, options = {}) => exploreWorkspace({ questions }, {
		workspaceAccess: createWorkspaceAccess(root, "demo"), complete, concurrency: 2, contextWindow: 100_000, onEvent: (event) => events.push(event), ...options,
	});
	return { root, events, explore };
}

test("subagents answer in parallel, within the limit, and only their reports return", async (t) => {
	const { events, explore } = await setup(t);
	let active = 0;
	let most = 0;
	const result = await explore(["one", "two", "three"], async (messages) => {
		active += 1;
		most = Math.max(most, active);
		await new Promise((resolve) => setTimeout(resolve, 20));
		active -= 1;
		const question = messages[1].content;
		if (question === "two") throw new Error("server down");
		if (messages.length === 2) return reply(null, call("read_file", { path: "a.txt" }));
		assert.match(messages.at(-1).content, /alpha/);
		assert.equal(messages.filter((message) => message.role === "user").length, 1, "separate conversations");
		return reply(`answer to ${question}, a.txt:1`);
	});
	assert.equal(most, 2);
	assert.equal(result, "## Report 1: one\nanswer to one, a.txt:1\n\n## Report 2: two\nThis exploration failed: server down\n\n## Report 3: three\nanswer to three, a.txt:1");
	assert.deepEqual(events.filter((event) => event.type !== "tool").map((event) => [event.number, event.type]).sort(), [[1, "done"], [2, "failed"], [3, "done"]]);
});

test("a subagent cannot change files, run commands, start others, or read outside", async (t) => {
	const { root, events, explore } = await setup(t);
	const outside = join(root, "..", "minagent-explore-outside.txt");
	await writeFile(outside, "SECRET");
	t.after(() => rm(outside, { force: true }));
	const attempts = [
		call("write_file", { path: "a.txt", content: "x" }, "1"), call("run_terminal", { command: "echo x" }, "2"), call("explore", { questions: ["x"] }, "3"),
		call("read_file", { path: outside }, "4"), call("update_todos", { todos: [] }, "5"), call("constructor", {}, "6"), call("search_files", {}, "7"),
	];
	await explore("just one", async (messages) => {
		if (messages.length === 2) return reply(null, ...attempts);
		const results = messages.filter((message) => message.role === "tool").map((message) => message.content);
		assert.equal(results.length, attempts.length);
		for (const result of results) assert.match(result, /^Error: /);
		assert.doesNotMatch(results.join(), /SECRET/);
		return reply("done");
	});
	assert.equal(events.filter((event) => event.error).length, attempts.length);
	assert.deepEqual(EXPLORER_TOOLS.map((tool) => tool.function.name).sort(), ["find_files", "list_directory", "read_file", "search_files"]);
	assert.ok(toolsForMode([...BUILTIN_TOOLS, EXPLORE_TOOL], "plan").includes(EXPLORE_TOOL));
	for (const questions of [undefined, [], [""], ["a", "b", "c", "d", "e"], [3]]) await assert.rejects(explore(questions, async () => reply("x")), /questions must be 1 to 4/);
});

test("subagents stop with the signal, report at the round limit, and fit their context", async (t) => {
	const { root, explore } = await setup(t);
	const controller = new AbortController();
	let requests = 0;
	const stopped = await explore(["a", "b", "c"], async (_messages, { signal }) => {
		requests += 1;
		if (requests === 2) controller.abort();
		signal.throwIfAborted();
		return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
	}, { signal: controller.signal });
	assert.equal(stopped, "The exploration was stopped by the user.");
	assert.equal(requests, 2, "the third one never starts");

	await writeFile(join(root, "big.txt"), Array.from({ length: 6000 }, (_, index) => `line ${index} ${"word ".repeat(8)}`).join("\n"));
	let largest = 0;
	const limited = await explore(["loop"], async (messages, { toolChoice }) => {
		largest = Math.max(largest, messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0));
		if (toolChoice === "none") {
			assert.match(messages.at(-1).content, /Write your report now/);
			return reply("partial report");
		}
		return reply(null, call("read_file", { path: "big.txt", offset: messages.length * 100 }));
	}, { contextWindow: 30_000 });
	assert.match(limited, /partial report$/);
	assert.ok(largest < 30_000, String(largest));
});

test("one llama.cpp slot stays free for the main conversation", () => {
	assert.deepEqual([null, 1, 2, 3, 8].map(explorerConcurrency), [3, 1, 1, 2, 7]);
});

test("evaluations offer explore only on request and count its tokens apart", async () => {
	const tasks = [evaluationTasks.find((task) => task.name === "settings-trace")];
	const usage = (prompt) => ({ usage: { prompt_tokens: prompt, completion_tokens: 1 } });
	const complete = async (messages, { availableTools }) => {
		if (/exploration subagent/.test(messages[0].content)) return { payload: usage(500), message: { content: "68250, src/upload.mjs:6" } };
		if (!availableTools.includes(EXPLORE_TOOL)) return { payload: usage(100), message: { content: "no tool" } };
		if (messages.at(-1).role === "tool") return { payload: usage(120), message: { content: messages.at(-1).content.match(/\d{5}/)[0] } };
		return { payload: usage(100), message: { content: null, tool_calls: [call("explore", { questions: ["How long is the timeout?"] })] } };
	};
	const { results: [withExplore] } = await evaluateModel({ complete, tasks, explore: { concurrency: 1, contextWindow: 10_000 } });
	assert.deepEqual([withExplore.passed, withExplore.explorations, withExplore.promptTokens, withExplore.largestPromptTokens], [true, 1, 720, 120], withExplore.error);
	const { results: [without] } = await evaluateModel({ complete, tasks });
	assert.deepEqual([without.passed, without.explorations], [false, 0]);
});
