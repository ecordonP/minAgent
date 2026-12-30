import test from "node:test";
import assert from "node:assert/strict";
import { runAgentTurn } from "../src/agent-turn.mjs";
import { pinRequests, usableCutSummary } from "../src/context.mjs";
import { createRepetitionDetector, findTextToolCalls } from "../src/model-output.mjs";
import { createOpenAiClient } from "../src/openai.mjs";
import { createRepeatGuard, MAX_REPEAT_BLOCKS, REPEAT_LIMIT } from "../src/repeat-guard.mjs";
import { BUILTIN_TOOLS, RUN_TERMINAL_TOOL } from "../src/tools.mjs";

const tools = [...BUILTIN_TOOLS, RUN_TERMINAL_TOOL];

// A client whose endpoint answers each request with the next list of deltas; sent collects the request bodies.
function scriptedClient(replies, sent = []) {
	return createOpenAiClient({
		endpoint: "http://127.0.0.1/v1/chat/completions", model: "test", tools,
		async fetchImplementation(_url, { body }) {
			sent.push(JSON.parse(body));
			const { deltas, finish = "stop" } = replies[sent.length - 1];
			const events = [...deltas.map((delta) => ({ choices: [{ delta }] })), { choices: [{ delta: {}, finish_reason: finish }] }];
			return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
		},
	});
}

const text = (content) => ({ deltas: [{ content }] });
const call = (name, args) => ({ deltas: [{ tool_calls: [{ index: 0, id: "c", function: { name, arguments: JSON.stringify(args) } }] }], finish: "tool_calls" });

async function runTurn(replies, executeTool, options = {}) {
	const sent = [];
	const client = scriptedClient(replies, sent);
	const messages = [{ role: "system", content: "system" }, { role: "user", content: "Do it" }];
	const warnings = [];
	const answer = await runAgentTurn({
		messages, executeTool, warn: (warning) => warnings.push(warning),
		requestCompletion: async (signal, { toolChoice } = {}) => ({ ...await client.complete(messages, { withTools: true, toolChoice, signal }), streamed: false }),
		...options,
	});
	return { answer, messages, warnings, sent };
}

test("a repeated command is warned about, then refused, and finally ends the turn with a summary", async () => {
	let runs = 0;
	const { answer, messages, warnings, sent } = await runTurn(
		[...Array.from({ length: REPEAT_LIMIT + MAX_REPEAT_BLOCKS }, () => call("run_terminal", { command: "npm test" })), text("I am blocked.")],
		async () => {
			runs += 1;
			return `Exit status: 1\nfailed (${runs}.5ms)`;
		},
	);
	assert.equal(runs, REPEAT_LIMIT);
	assert.equal(answer, "I am blocked.");
	const results = messages.filter((message) => message.role === "tool").map((message) => message.content);
	assert.doesNotMatch(results[REPEAT_LIMIT - 2], /MinAgent note/);
	assert.match(results[REPEAT_LIMIT - 1], /failed[\s\S]*MinAgent note: this is the same result/);
	assert.match(results[REPEAT_LIMIT], /^Error: This exact run_terminal call/);
	assert.equal(warnings.length, 1);
	assert.equal(sent.at(-1).tool_choice, "none");
});

test("the repeat guard starts again after progress and never refuses MCP tools or changed results", () => {
	const guard = createRepeatGuard();
	const run = (name, args, result) => guard.check(name, args, 0) ?? guard.record(name, args, result, 0);
	const testCommand = { command: "node --test" };
	for (let round = 0; round < 6; round += 1) {
		assert.equal(run("run_terminal", testCommand, "Exit status: 1"), "Exit status: 1", "running the tests after each edit is fine");
		run("edit_file", { path: "a", old_text: String(round), new_text: "x" }, "Edited a");
	}
	for (let round = 0; round < 8; round += 1) assert.equal(run("run_terminal", { command: "date" }, `Exit status: 0\n${round}`), `Exit status: 0\n${round}`);
	for (let round = 0; round < 8; round += 1) assert.match(run("mcp_browser_click", { ref: "next" }, "Clicked"), /^Clicked/);
	assert.equal(guard.exhausted, false);

	// Failed edits, and reading other files, are not progress.
	const failing = createRepeatGuard();
	const edit = { path: "a", old_text: "missing", new_text: "x" };
	for (let round = 0; round < REPEAT_LIMIT; round += 1) {
		assert.equal(failing.check("edit_file", edit, round), null);
		failing.record("edit_file", edit, "Error: old_text was not found", round);
		failing.record("read_file", { path: `file-${round}` }, `text ${round}`, round);
	}
	assert.match(failing.check("edit_file", { new_text: "x", old_text: "missing", path: "a" }, 9), /already given the same result/);
	failing.reset();
	assert.equal(failing.check("edit_file", edit, 10), null);
});

test("the repeat guard notices two calls that alternate, and a reread returns changed text", () => {
	const guard = createRepeatGuard();
	let refused = 0;
	for (let round = 0; round < 8; round += 1) {
		const args = { command: round % 2 ? "b" : "a" };
		if (guard.check("run_terminal", args, round)) refused += 1;
		else guard.record("run_terminal", args, `Exit status: 0\n${args.command}`, round);
	}
	assert.ok(refused > 0);
	const read = (result) => guard.record("read_file", { path: "x" }, result, 20);
	for (let round = 0; round < REPEAT_LIMIT; round += 1) read("old");
	assert.match(read("old"), /^Error: This exact read_file call/);
	assert.equal(read("new"), "new");
});

test("results removed by compaction can be asked for again", async () => {
	let runs = 0;
	const client = scriptedClient([...Array.from({ length: REPEAT_LIMIT + 1 }, () => call("run_terminal", { command: "ls" })), text("Done.")]);
	const messages = [{ role: "system", content: "system" }, { role: "user", content: "Do it" }];
	const answer = await runAgentTurn({
		messages,
		async beforeRound(_signal, { round }) {
			if (round === REPEAT_LIMIT) messages.splice(2);
		},
		requestCompletion: async (signal) => ({ ...await client.complete(messages, { withTools: true, signal }), streamed: false }),
		async executeTool() {
			runs += 1;
			return "Exit status: 0\nfile";
		},
	});
	assert.equal(answer, "Done.");
	assert.equal(runs, REPEAT_LIMIT + 1);
});

test("tool calls written as text are recognized in the common formats", () => {
	const parse = (value) => findTextToolCalls(value, tools)?.calls?.map(({ function: { name, arguments: args } }) => [name, JSON.parse(args)]);
	assert.deepEqual(parse('I will read it.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n</tool_call>'), [["read_file", { path: "a.txt" }]]);
	assert.equal(findTextToolCalls('I will read it.\n<tool_call>{"name": "read_file", "arguments": {"path": "a"}}</tool_call>', tools).text, "I will read it.");
	assert.deepEqual(parse("<function=read_file>\n<parameter=path>\na.txt\n</parameter>\n<parameter=limit>\n20\n</parameter>\n</function>\n</tool_call>"), [["read_file", { path: "a.txt", limit: 20 }]]);
	assert.deepEqual(parse("<tool_call>write_file\n<arg_key>path</arg_key>\n<arg_value>a</arg_value><arg_key>content</arg_key>\n<arg_value>one\n\ttwo </arg_value>\n</tool_call>"), [["write_file", { path: "a", content: "one\n\ttwo " }]]);
	assert.deepEqual(
		parse('<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>\n<tool_call>{"name":"read_file","arguments":{"path":"b"}}</tool_call>'),
		[["read_file", { path: "a" }], ["read_file", { path: "b" }]],
	);
	// The closing tags are also part of the content.
	const content = "x </tool_call> y </parameter> z";
	assert.deepEqual(parse(`<tool_call>${JSON.stringify({ name: "write_file", arguments: { path: "a", content } })}</tool_call>`), [["write_file", { path: "a", content }]]);
	assert.deepEqual(parse(`<tool_call><function=write_file><parameter=path>a</parameter><parameter=content>${content}</parameter></function></tool_call>`), [["write_file", { path: "a", content }]]);
});

test("examples, unknown tools, and incomplete calls written as text are not run", () => {
	const example = '<tool_call>{"name": "read_file", "arguments": {"path": "a"}}</tool_call>';
	for (const value of [`\`\`\`xml\n${example}\n\`\`\``, `\`\`\`xml\n${example}`, `The format is ${example} and then the result arrives.`, "Use `<tool_call>` tags.", "Plain answer"]) {
		assert.equal(findTextToolCalls(value, tools), null, value);
	}
	for (const value of [
		'<tool_call>{"name": "read_file", "arguments": {"path": "a',
		'<tool_call>{"name": "unknown", "arguments": {}}</tool_call>',
		'<tool_call>{"name": "write_file", "arguments": {"path": "a"}}</tool_call>',
		"<tool_call><function=read_file><parameter=path>a</parameter><parameter=limit>many</parameter></function></tool_call>",
		"I'll read it.<tool_call><\n<\n<\nread_file>\n<parameter=path>\na\n</parameter>\n</function>\n</tool_call>\n",
		"The bug is in two places.<tool_call>\n",
	]) assert.deepEqual(findTextToolCalls(value, tools), { malformed: true }, value);
});

test("agent turn runs a recovered call and asks once for a malformed one", async () => {
	const executed = [];
	const { answer, messages, warnings } = await runTurn(
		[text('<tool_call>{"name": "read_file", "arguments": {"path": "a'), text('<tool_call>\n{"name": "read_file", "arguments": {"path": "a"}}\n</tool_call>'), text("It says hello.")],
		async (name, args) => {
			executed.push([name, args]);
			return "hello";
		},
	);
	assert.deepEqual(executed, [["read_file", { path: "a" }]]);
	assert.equal(answer, "It says hello.");
	assert.equal(warnings.length, 2);
	assert.match(messages[1].content, /Do it\n\n\[MinAgent note: Your previous response ended with a tool call written as text/);
	assert.equal(messages.find((message) => message.tool_calls).tool_calls[0].id, messages.find((message) => message.role === "tool").tool_call_id);
	// Tools are disabled in the final summary, so nothing is recovered there.
	const { message } = await scriptedClient([text('<tool_call>{"name": "read_file", "arguments": {"path": "a"}}</tool_call>')]).complete([], { withTools: true, toolChoice: "none" });
	assert.equal(message.tool_calls, undefined);
});

test("endless repetition is detected in characters, lines, and paragraphs, but not in normal text", () => {
	const repeats = (value, size = 7) => {
		const add = createRepetitionDetector(4000);
		for (let index = 0; index < value.length; index += size) if (add(value.slice(index, index + size))) return true;
		return false;
	};
	assert.equal(repeats("!".repeat(6000)), true);
	assert.equal(repeats(`Normal start.\n${"I will check the file again.\n".repeat(300)}`), true);
	assert.equal(repeats("First line of a paragraph.\nSecond line, which is different.\n\n".repeat(100)), true);
	assert.equal(repeats(Array.from({ length: 1000 }, (_, index) => `| row ${index} | value ${index * 7} |`).join("\n")), false);
	assert.equal(repeats(`${"-".repeat(3000)}\nend of the table and more text`), false);
});

test("a response that repeats itself is stopped, asked for again once, and then ends the turn", async () => {
	const loop = { deltas: Array.from({ length: 400 }, () => ({ content: "Let me check that again.\n" })) };
	const retried = await runTurn([loop, text("Done.")], async () => "");
	assert.equal(retried.answer, "Done.");
	assert.equal(retried.messages.filter((message) => message.role === "assistant").length, 1);
	assert.match(retried.sent[1].messages.at(-1).content, /repeated the same text without end/);
	await assert.rejects(runTurn([loop, loop], async () => ""), /repeated the same text without end/);
	const reasoning = { deltas: Array.from({ length: 400 }, () => ({ reasoning_content: "Wait, let me think.\n" })) };
	assert.equal((await runTurn([reasoning, text("Done.")], async () => "")).answer, "Done.");
});

test("compaction keeps the first and the latest summarized request word for word", () => {
	const user = (content) => ({ role: "user", content });
	const block = (result) => [...result.block.matchAll(/<request order="([^"]+)">\n([\s\S]*?)\n<\/request>/g)].map((match) => [match[1], match[2]]);
	const first = pinRequests("", [user("Build the app.\n\tUse port 8123."), { role: "assistant", content: "ok" }, user("[MinAgent note: Verification failed.\nline 2]")], 100_000);
	assert.deepEqual(block(first), [["first", "Build the app.\n\tUse port 8123."]]);

	const second = pinRequests(`${first.block}\n\n## Goal\nApp`, [
		user("[MinAgent note: The user switched to build mode: go.]\n\nNow add </request> tests."),
		user([{ type: "text", text: "Attached image(s) from tool result:" }]),
	], 100_000);
	assert.equal(second.summary, "## Goal\nApp");
	assert.deepEqual(block(second), [["first", "Build the app.\n\tUse port 8123."], ["latest summarized", "Now add <\\/request> tests."]]);

	const third = pinRequests(`${second.block}\n\nSummary`, [{ role: "assistant", content: "working" }], 100_000);
	assert.equal(third.block, second.block, "nothing changes without new requests");
	assert.ok(pinRequests("", [user("x".repeat(50_000))], 8000).block.length < 2300, "long requests are shortened");
	assert.deepEqual(pinRequests("Old summary", [], 100_000), { block: "", summary: "Old summary" });
});

test("a cut summary keeps its complete lines, and the client reports the partial text", async () => {
	const partial = `## Goal\n${"A complete line of the summary.\n".repeat(30)}half a li`;
	const kept = usableCutSummary(partial);
	assert.match(kept, /summary\.\n\[The summary was cut off/);
	assert.doesNotMatch(kept, /half a li/);
	assert.equal(usableCutSummary("## Goal\nshort"), "");
	await assert.rejects(scriptedClient([{ deltas: [{ content: partial }], finish: "length" }]).complete([]), (error) => error.outputLimitExceeded && error.partialText === partial);
});

test("request fields apply to one request and win over the session's", async () => {
	const sent = [];
	const client = scriptedClient([text("a"), text("b")], sent);
	client.setRequestField("chat_template_kwargs", { enable_thinking: true });
	await client.complete([], { requestFields: { chat_template_kwargs: { enable_thinking: false } } });
	await client.complete([]);
	assert.deepEqual(sent.map((body) => body.chat_template_kwargs.enable_thinking), [false, true]);
});
