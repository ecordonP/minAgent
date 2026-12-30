import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_OUTPUT_LIMIT_RETRIES, runAgentTurn } from "../src/agent-turn.mjs";
import { invalidArgumentsError } from "../src/tool-arguments.mjs";
import { createOpenAiClient, parseContextLimitError, propsEndpoint, repairToolArguments, retryDelayMs } from "../src/openai.mjs";
import { applyTextEdit, createWorkspaceAccess, describeEditMismatch } from "../src/workspace.mjs";
import { createCheckpointStore } from "../src/checkpoints.mjs";
import { formatLineDiff } from "../src/diff.mjs";
import { createReadTracker, withReadEvidence } from "../src/read-tracker.mjs";
import { evaluateModel, evaluationTasks } from "../src/evaluation.mjs";
import { DEFAULT_CONTEXT_WINDOW, chooseContextWindow, parseContextWindowLimit, parseEditMode, parseFeatureMode, parseSamplingSettings, parseThinkingMode, parseToolRoundLimit, parseVerifyRetries, compactionBudgets } from "../src/config.mjs";
import { estimateMessageTokens, joinUserMessages, pruneOldToolResults, shortenToolResults, withoutImageParts, withUserAnchor } from "../src/context.mjs";
import { createActivityIndicator, describeActivity, formatElapsed } from "../src/activity.mjs";
import { createChangeView } from "../src/change-view.mjs";
import { createApprovals } from "../src/approvals.mjs";
import { BUILTIN_TOOLS, RUN_TERMINAL_TOOL, createToolRunner, toolsForMode } from "../src/tools.mjs";
import { buildBaseSystemPrompt, composeSystemPrompt, describeTerminalEnvironment } from "../src/system-prompt.mjs";
import { createConversation } from "../src/conversation.mjs";
import { prepareUserMessage as prepareAttachments } from "../src/attachments.mjs";
import { createSessionMetrics } from "../src/metrics.mjs";
import { createSessionStore } from "../src/sessions.mjs";
import { MAX_TODOS, createTodoList } from "../src/todos.mjs";
import { VERIFY_OUTPUT_LIMIT, runVerification } from "../src/verification.mjs";

async function temporaryWorkspace(t) {
	const root = await mkdtemp(join(tmpdir(), "minagent-agent-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

function sseBody(events) {
	return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

function toolCallEvents(calls) {
	const events = [];
	calls.forEach(([name, args], index) => {
		const serialized = JSON.stringify(args);
		const middle = Math.floor(serialized.length / 2);
		// Arguments arrive in two fragments to exercise tool-call reassembly.
		events.push({ choices: [{ delta: { tool_calls: [{ index, id: `call-${index}-${name}`, type: "function", function: { name, arguments: serialized.slice(0, middle) } }] } }] });
		events.push({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: serialized.slice(middle) } }] } }] });
	});
	events.push({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
	return events;
}

function textEvents(text) {
	return [
		{ choices: [{ delta: { content: text } }] },
		{ choices: [{ delta: {}, finish_reason: "stop" }] },
		{ choices: [], usage: { prompt_tokens: 42, completion_tokens: 3 } },
	];
}

async function scriptedEndpoint(t, responses) {
	const requests = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		requests.push(JSON.parse(body));
		const events = responses[requests.length - 1];
		if (!events) {
			response.writeHead(500);
			response.end("no scripted response");
			return;
		}
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(sseBody(events));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	return { endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, requests };
}

test("agent turn runs search, read, and edit tools end to end against a streaming endpoint", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "app.mjs"), "// TODO: fix\nexport const value = 1;\n");
	const { endpoint, requests } = await scriptedEndpoint(t, [
		toolCallEvents([["search_files", { pattern: "TODO" }], ["read_file", { path: "app.mjs" }]]),
		toolCallEvents([["edit_file", { path: "app.mjs", old_text: "// TODO: fix", new_text: "// fixed" }]]),
		textEvents("Fixed the TODO."),
	]);
	const workspace = createWorkspaceAccess(root, "test");
	const checkpoints = createCheckpointStore({ workspaceAccess: workspace });
	const tools = {
		search_files: (args) => workspace.searchFiles(args),
		read_file: (args) => workspace.readFile(args),
		edit_file: (args) => workspace.editFile(args),
	};
	const client = createOpenAiClient({ endpoint, model: "test-model", tools: [] });
	const messages = [{ role: "system", content: "system" }, { role: "user", content: "Fix the TODO" }];
	const events = [];
	checkpoints.beginTurn("Fix the TODO");
	const answer = await runAgentTurn({
		messages,
		requestCompletion: async (signal) => ({ ...(await client.complete(messages, { withTools: true, signal })), streamed: false }),
		async executeTool(name, args) {
			const capture = await checkpoints.capture(args.path ?? "app.mjs");
			try {
				return await tools[name](args);
			} finally {
				if (name === "edit_file") await checkpoints.record(capture);
			}
		},
		onToolStart: (name) => events.push(`start:${name}`),
		onToolResult: (name, args, result) => events.push(`result:${name}:${String(result.toolText ?? result).startsWith("Error") ? "error" : "ok"}`),
		onFinalText: (text) => events.push(`final:${text}`),
	});
	checkpoints.endTurn();

	assert.equal(answer, "Fixed the TODO.");
	assert.equal(await readFile(join(root, "app.mjs"), "utf8"), "// fixed\nexport const value = 1;\n");
	assert.deepEqual(events, [
		"start:search_files", "result:search_files:ok",
		"start:read_file", "result:read_file:ok",
		"start:edit_file", "result:edit_file:ok",
		"final:Fixed the TODO.",
	]);
	assert.deepEqual(messages.map((message) => message.role), ["system", "user", "assistant", "tool", "tool", "assistant", "tool", "assistant"]);
	assert.equal(requests.length, 3);
	assert.ok(requests.every((body) => body.stream_options?.include_usage === true && body.model === "test-model"));
	const secondRequestTools = requests[1].messages.filter((message) => message.role === "tool");
	assert.match(secondRequestTools[0].content, /app\.mjs:1: \/\/ TODO: fix/);
	assert.equal(secondRequestTools[0].tool_call_id, "call-0-search_files");
	assert.match(secondRequestTools[1].content, /export const value/);
	assert.equal(messages[2].tool_calls[1].function.arguments, JSON.stringify({ path: "app.mjs" }));

	const undone = await checkpoints.undo();
	assert.deepEqual(undone.results.map((result) => result.status), ["restored"]);
	assert.equal(await readFile(join(root, "app.mjs"), "utf8"), "// TODO: fix\nexport const value = 1;\n");
});

function scriptedCompletions(responses) {
	let index = 0;
	return async () => {
		const message = responses[Math.min(index, responses.length - 1)];
		index += 1;
		return { payload: {}, message, streamed: true };
	};
}

const toolCall = (id, name, args) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

test("agent turn reports invalid arguments and tool errors back to the model", async () => {
	const messages = [{ role: "user", content: "go" }];
	const answer = await runAgentTurn({
		messages,
		requestCompletion: scriptedCompletions([
			{ content: null, tool_calls: [toolCall("a", "read_file", "{not json"), toolCall("b", "write_file", { path: "x" })] },
			{ content: "done" },
		]),
		async executeTool() {
			throw Object.assign(new Error("disk full"), { mayHaveChanged: true });
		},
	});
	assert.equal(answer, "done");
	assert.match(messages[2].content, /^Error: Tool arguments were invalid JSON.*Received: \{not json/);
	assert.equal(messages[1].tool_calls[0].function.arguments, "{}", "unparseable arguments are reset in the history");
	assert.match(messages[3].content, /^Error: disk full The file may have changed/);
});

test("agent turn stops when every tool call is denied", async () => {
	const warnings = [];
	const messages = [{ role: "user", content: "go" }];
	const answer = await runAgentTurn({
		messages,
		requestCompletion: scriptedCompletions([{ content: null, tool_calls: [toolCall("a", "run_terminal", { command: "rm -rf x" })] }]),
		executeTool: async () => "Permission denied by the user. The command was not executed.",
		warn: (text) => warnings.push(text),
	});
	assert.equal(answer, "");
	assert.match(warnings[0], /All requested tool calls were denied/);
	assert.equal(messages.at(-1).role, "tool");
});

test("agent turn retries one empty response and enforces round and call limits", async () => {
	const warnings = [];
	const retried = await runAgentTurn({
		messages: [{ role: "user", content: "go" }],
		requestCompletion: scriptedCompletions([{ content: "" }, { content: "second try" }]),
		executeTool: async () => "unused",
		warn: (text) => warnings.push(text),
	});
	assert.equal(retried, "second try");
	assert.match(warnings[0], /empty response; retrying once/);

	await assert.rejects(runAgentTurn({
		messages: [{ role: "user", content: "go" }],
		requestCompletion: scriptedCompletions([{ content: "" }]),
		executeTool: async () => "unused",
	}), /empty assistant response twice/);

	const noSummaryMessages = [{ role: "user", content: "go" }];
	await assert.rejects(runAgentTurn({
		messages: noSummaryMessages,
		requestCompletion: scriptedCompletions([{ content: null, tool_calls: [toolCall("a", "read_file", { path: "x" })] }]),
		executeTool: async () => "contents",
		maxToolRounds: 3,
	}), /Stopped after 3 consecutive tool rounds/);
	assert.equal(noSummaryMessages.at(-1).role, "tool");

	const manyCalls = Array.from({ length: 3 }, (_, index) => toolCall(`c${index}`, "read_file", { path: "x" }));
	const manyMessages = [{ role: "user", content: "go" }];
	let executed = 0;
	assert.equal(await runAgentTurn({
		messages: manyMessages,
		requestCompletion: scriptedCompletions([{ content: null, tool_calls: manyCalls }, { content: "done" }]),
		executeTool: async () => `contents ${executed += 1}`,
		maxToolCallsPerResponse: 2,
	}), "done");
	assert.equal(executed, 2);
	assert.deepEqual(manyMessages[1].tool_calls.map((call) => call.id), ["c0", "c1"], "every recorded call has a result");
	assert.equal(manyMessages[2].content, "contents 1");
	assert.match(manyMessages[3].content, /^contents 2\n\n\[MinAgent note: you requested 3 tool calls, but at most 2 run per response\. The last 1 did not run/);
});

test("agent turn asks for a tool-free summary when the round limit is reached", async () => {
	const messages = [{ role: "user", content: "big task" }];
	const requestOptions = [];
	const warnings = [];
	const shown = [];
	let calls = 0;
	const answer = await runAgentTurn({
		messages,
		maxToolRounds: 2,
		async requestCompletion(signal, options = {}) {
			requestOptions.push(options.toolChoice ?? "auto");
			calls += 1;
			if (calls <= 2) return { payload: {}, message: { content: null, tool_calls: [toolCall(`c${calls}`, "read_file", { path: "x" })] }, streamed: false };
			return { payload: {}, message: { content: "Changed x. Still missing y; ask me to continue.", tool_calls: [toolCall("ignored", "read_file", { path: "x" })] }, streamed: false };
		},
		executeTool: async () => "contents",
		warn: (text) => warnings.push(text),
		onFinalText: (text) => shown.push(text),
	});
	assert.equal(answer, "Changed x. Still missing y; ask me to continue.");
	assert.deepEqual(requestOptions, ["auto", "auto", "none"]);
	assert.match(warnings[0], /2-round tool limit/);
	assert.deepEqual(shown, [answer]);
	assert.match(messages.at(-2).content, /tool limit for this turn was reached/);
	assert.deepEqual(messages.at(-1), { role: "assistant", content: answer });
});

test("agent turn cancels remaining tool calls after the user stops the response", async () => {
	const controller = new AbortController();
	const messages = [{ role: "user", content: "go" }];
	const executed = [];
	const answer = await runAgentTurn({
		messages,
		signal: controller.signal,
		requestCompletion: scriptedCompletions([{ content: null, tool_calls: [toolCall("a", "read_file", { path: "1" }), toolCall("b", "read_file", { path: "2" })] }]),
		async executeTool(name, args) {
			executed.push(args.path);
			controller.abort();
			return "contents";
		},
	});
	assert.equal(answer, "");
	assert.deepEqual(executed, ["1"]);
	assert.deepEqual(messages.slice(2).map((message) => [message.tool_call_id, message.content]), [
		["a", "contents"],
		["b", "Tool call canceled before execution because the response was stopped."],
	]);
});

test("agent turn attaches images returned by tools as a follow-up user message", async () => {
	const messages = [{ role: "user", content: "look" }];
	await runAgentTurn({
		messages,
		requestCompletion: scriptedCompletions([
			{ content: null, tool_calls: [toolCall("a", "read_file", { path: "shot.png" })] },
			{ content: "I see it" },
		]),
		executeTool: async () => ({ toolText: "Read image file [image/png] shot.png", image: { mimeType: "image/png", data: "AAAA" } }),
	});
	assert.equal(messages[3].role, "user");
	assert.equal(messages[3].content[1].image_url.url, "data:image/png;base64,AAAA");
});

test("streaming client retries 429 and 5xx responses, honoring Retry-After", async () => {
	const statuses = [503, 429, 200];
	const retries = [];
	let calls = 0;
	const fetchImplementation = async () => {
		const status = statuses[calls];
		calls += 1;
		if (status !== 200) return new Response("busy", { status, headers: status === 429 ? { "Retry-After": "0" } : {} });
		return new Response(sseBody(textEvents("ok")), { headers: { "Content-Type": "text/event-stream" } });
	};
	const client = createOpenAiClient({ endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [], fetchImplementation, retryBaseDelayMs: 1 });
	const completion = await client.complete([{ role: "user", content: "hi" }], { onRetry: (retry) => retries.push([retry.status, retry.attempt]) });
	assert.equal(completion.message.content, "ok");
	assert.deepEqual(retries, [[503, 1], [429, 2]]);

	calls = 0;
	const failing = createOpenAiClient({
		endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [], retryBaseDelayMs: 1, maxStatusRetries: 1,
		fetchImplementation: async () => {
			calls += 1;
			return new Response("down", { status: 500 });
		},
	});
	await assert.rejects(failing.complete([{ role: "user", content: "hi" }]), (error) => error.status === 500);
	assert.equal(calls, 2);

	calls = 0;
	const unauthorized = createOpenAiClient({
		endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [], retryBaseDelayMs: 1,
		fetchImplementation: async () => {
			calls += 1;
			return new Response("bad key", { status: 401 });
		},
	});
	await assert.rejects(unauthorized.complete([{ role: "user", content: "hi" }]), /HTTP 401/);
	assert.equal(calls, 1);

	assert.equal(retryDelayMs("2", 0), 2000);
	assert.equal(retryDelayMs("Thu, 01 Jan 2026 00:00:05 GMT", 0, 1000, Date.parse("2026-01-01T00:00:00Z")), 5000);
	assert.equal(retryDelayMs("600", 0), 30_000);
	const backoff = retryDelayMs(null, 2, 1000);
	assert.ok(backoff >= 4000 && backoff <= 4250);
});

test("line diff shows changed lines with context, hunks, and new files", () => {
	const before = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
	const after = "a\nb\nC\nd\ne\nf\ng\nh\ni\nj\nk\n";
	const diff = formatLineDiff(before, after, { context: 1 });
	assert.equal(diff.added, 2);
	assert.equal(diff.removed, 1);
	assert.deepEqual(diff.lines.map((line) => line.text), [
		"@@ -2 +2 @@", "  b", "- c", "+ C", "  d",
		"@@ -10 +10 @@", "  j", "+ k",
	]);
	assert.deepEqual(formatLineDiff("same\r\n", "same\n").lines, []);
	const created = formatLineDiff("", "one\ntwo\n");
	assert.deepEqual([created.added, created.removed], [2, 0]);
	const long = formatLineDiff("", Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n"), { maxLines: 10 });
	assert.equal(long.lines.length, 11);
	assert.match(long.lines.at(-1).text, /more diff lines/);
});

test("read tracker answers unchanged rereads with a short note", async (t) => {
	const root = await temporaryWorkspace(t);
	const lines = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`).join("\n");
	await writeFile(join(root, "big.txt"), lines);
	const workspace = createWorkspaceAccess(root, "test");
	const tracker = createReadTracker({ workspaceAccess: workspace });
	const read = async (args) => {
		const repeated = await tracker.check(args);
		if (repeated) return repeated;
		const result = await workspace.readFile(args);
		await tracker.remember(args, result);
		return result;
	};

	assert.match(await read({ path: "big.txt", offset: 1, limit: 100 }), /Continue with offset=101/);
	const repeated = await read({ path: "big.txt", offset: 20, limit: 40 });
	assert.match(repeated.toolText, /Already read: lines 20-59 of big\.txt/);
	assert.match(repeated.displayText, /Skipped repeated read/);
	assert.equal(typeof await read({ path: "big.txt", offset: 90, limit: 30 }), "string");
	assert.equal((await read({ path: "big.txt", offset: 95, limit: 20 })).toolText.startsWith("Already read"), true);
	assert.equal(typeof await read({ path: "big.txt", offset: 450 }), "string");
	assert.ok((await read({ path: "big.txt", offset: 460, limit: 300 })).toolText, "a read that reached the end covers later ranges");
	assert.equal(typeof await read({ path: "big.txt", offset: 20, limit: 40, column: 3 }), "string");

	await writeFile(join(root, "big.txt"), `${lines}\nchanged`);
	assert.equal(typeof await read({ path: "big.txt", offset: 20, limit: 40 }), "string");
	assert.equal(await tracker.check({ path: "missing.txt" }), null);
});

test("MAX_TOOL_ROUNDS accepts 1 to 500 and defaults to 50", () => {
	assert.equal(parseToolRoundLimit(undefined), 50);
	assert.equal(parseToolRoundLimit("80"), 80);
	assert.throws(() => parseToolRoundLimit("0"), /positive integer/);
	assert.throws(() => parseToolRoundLimit("501"), /at most 500/);
});

test("context-size errors from llama.cpp and OpenAI expose the endpoint's limits", async () => {
	const llamaBody = JSON.stringify({ error: { code: 400, message: "request (32857 tokens) exceeds the available context size (32768 tokens), try increasing it", type: "exceed_context_size_error", n_prompt_tokens: 32857, n_ctx: 32768 } });
	assert.deepEqual(parseContextLimitError(400, llamaBody), { contextSize: 32768, promptTokens: 32857 });
	const openAiBody = JSON.stringify({ error: { code: "context_length_exceeded", message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130500 tokens." } });
	assert.deepEqual(parseContextLimitError(400, openAiBody), { contextSize: 128000, promptTokens: 130500 });
	assert.equal(parseContextLimitError(400, JSON.stringify({ error: { message: "invalid tool schema" } })), null);
	assert.equal(parseContextLimitError(500, llamaBody), null);

	const client = createOpenAiClient({
		endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [],
		fetchImplementation: async () => new Response(llamaBody, { status: 400 }),
	});
	await assert.rejects(client.complete([{ role: "user", content: "hi" }]), (error) => error.contextLimitExceeded && error.contextSize === 32768 && error.promptTokens === 32857);
});

test("server context size and model alias are read from llama.cpp /props and ignored elsewhere", async () => {
	assert.equal(propsEndpoint("http://127.0.0.1:8090/v1/chat/completions"), "http://127.0.0.1:8090/props");
	assert.equal(propsEndpoint("http://host/api/chat/completions"), "http://host/api/props");
	const clientFor = (fetchImplementation) => createOpenAiClient({ endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [], fetchImplementation });
	const requested = [];
	const llama = clientFor(async (url) => {
		requested.push(url);
		return Response.json({ default_generation_settings: { n_ctx: 65536 }, total_slots: 2, model_alias: "qwen35-9B" });
	});
	assert.deepEqual(await llama.serverProps(), { contextSize: 65536, modelAlias: "qwen35-9B", vision: null, totalSlots: 2 });
	assert.deepEqual(requested, ["http://127.0.0.1:1/props"]);
	assert.equal(await clientFor(async () => new Response("not found", { status: 404 })).serverProps(), null);
	assert.equal(await clientFor(async () => { throw new TypeError("fetch failed"); }).serverProps(), null);
	assert.equal(await clientFor(async () => Response.json({ n_ctx: "lots" })).serverProps(), null);
	assert.deepEqual(await clientFor(async () => Response.json({ n_ctx: 4096, model_alias: " " })).serverProps(), { contextSize: 4096, modelAlias: null, vision: null, totalSlots: null });
	// llama.cpp and compatible servers report whether a vision projector is loaded.
	assert.deepEqual(await clientFor(async () => Response.json({ default_generation_settings: { n_ctx: 131000 }, modalities: { audio: false, vision: false } })).serverProps(), { contextSize: 131000, modelAlias: null, vision: false, totalSlots: null });
	assert.deepEqual(await clientFor(async () => Response.json({ modalities: { vision: true } })).serverProps(), { contextSize: null, modelAlias: null, vision: true, totalSlots: null });
});

test("image parts already in the history become a text note for endpoints without image input", () => {
	const text = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
	assert.equal(withoutImageParts(text), text, "nothing to replace keeps the same array");
	const withImage = [...text, { role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }];
	const sent = withoutImageParts(withImage);
	assert.deepEqual(sent[2].content, [{ type: "text", text: "see" }, { type: "text", text: "[Image omitted: the endpoint does not accept image input.]" }]);
	assert.equal(sent[0], withImage[0]);
	assert.equal(withImage[2].content[1].type, "image_url", "the stored conversation keeps the image");
});

test("tool argument repair fixes common small-model JSON mistakes", () => {
	assert.deepEqual(repairToolArguments('{"path": "a.txt"}'), { path: "a.txt" });
	assert.deepEqual(repairToolArguments('```json\n{"path": "a"}\n```'), { path: "a" });
	assert.deepEqual(repairToolArguments('Sure: {"path": "a", "limit": 5,} thanks'), { path: "a", limit: 5 });
	assert.deepEqual(repairToolArguments(`{'path': 'it\\'s "x"', regex: True, glob: None}`), { path: `it's "x"`, regex: true, glob: null });
	assert.deepEqual(repairToolArguments('{"content": "line 1\nline 2\tend"}'), { content: "line 1\nline 2\tend" });
	assert.deepEqual(repairToolArguments('{"edits": [{"old_text": "a", "new_text": "b"'), { edits: [{ old_text: "a", new_text: "b" }] });
	assert.deepEqual(repairToolArguments(""), {});
	assert.equal(repairToolArguments("not json"), null);
	assert.equal(repairToolArguments("[1, 2]"), null);
	assert.deepEqual(repairToolArguments('{"content": "a } b"'), { content: "a } b" }, "a brace inside a string does not end the object");
});

test("tool arguments cut off inside a string are not completed", async (t) => {
	for (const cut of ['{"path": "a.js", "content": "function a() {}\\nfunction b() {', '{"path": "a.js", "content": "line 1\\nli', '{"path": "a.js", "edits": [{"old_text": "a", "new_text": "b"}, {"old_text": "c']) {
		assert.equal(repairToolArguments(cut), null, cut);
	}
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	const messages = [{ role: "user", content: "write it" }];
	const replies = [
		{ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: '{"path": "a.js", "content": "function a() {}\\nfunc' } }] },
		{ role: "assistant", content: "done" },
	];
	await runAgentTurn({
		messages,
		requestCompletion: async () => {
			const message = replies.shift();
			const body = sseBody([{ choices: [{ delta: message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] }]);
			const client = createOpenAiClient({ endpoint: "http://localhost/v1/chat/completions", model: "m", tools: [], fetchImplementation: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) });
			return client.complete(messages);
		},
		executeTool: (_name, args) => access.writeFile(args),
	});
	assert.match(messages.find((message) => message.role === "tool").content, /invalid JSON.*the call was not run/s);
	await assert.rejects(readFile(join(root, "a.js")), { code: "ENOENT" });
});

test("edit matching tolerates line endings and whitespace but not ambiguity", () => {
	assert.deepEqual(applyTextEdit("a\nb\nc\n", "b", "B"), { content: "a\nB\nc\n", tolerant: false });
	assert.deepEqual(applyTextEdit("one\r\ntwo\r\nthree\r\n", "one\ntwo\n", "uno\ndos\n"), { content: "uno\r\ndos\r\nthree\r\n", tolerant: true });
	assert.equal(applyTextEdit("\tif (x) {  \n\t\treturn 1;\n\t}\n", "if (x) {\n    return 1;\n}", "if (y) {\n    return 2;\n}").content, "\tif (y) {\n\t    return 2;\n\t}\n");
	assert.equal(applyTextEdit("keep\nx = 1   \nend\n", "x = 1\n", "x = 2\n").content, "keep\nx = 2\nend\n");
	assert.equal(applyTextEdit("a\ndrop me\nb\n", "  drop me\n", "").content, "a\nb\n");
	assert.equal(applyTextEdit("a\r\nfoo\r\nb\r\n", "foo", "x\ny").content, "a\r\nx\r\ny\r\nb\r\n", "new lines follow a CRLF file");
	assert.equal(applyTextEdit("a\r\nfoo\nb\n", "foo", "x\ny").content, "a\r\nx\ny\nb\n", "mixed endings are left alone");
	assert.throws(() => applyTextEdit("x\nx\n", "x", "y"), (error) => error.reason === "ambiguous");
	assert.throws(() => applyTextEdit("  x\nx\n", " x \n", "y"), (error) => error.reason === "ambiguous");
	assert.throws(() => applyTextEdit("abc\n", "abd", "y"), (error) => error.reason === "missing");
});

test("edit_file applies several edits atomically and find_files locates paths by name", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await writeFile(join(root, "app.mjs"), "const a = 1;\r\nconst b = 2;\r\n");
	const result = await access.editFile({ path: "app.mjs", edits: [{ old_text: "const a = 1;\nconst b", new_text: "const a = 10;\nconst b" }, { old_text: "b = 2", new_text: "b = 20" }] });
	assert.match(result, /\(2 edits\)\. Edits 0 matched only after ignoring/);
	assert.equal(await readFile(join(root, "app.mjs"), "utf8"), "const a = 10;\r\nconst b = 20;\r\n");
	await assert.rejects(access.editFile({ path: "app.mjs", edits: [{ old_text: "a = 10", new_text: "a = 11" }, { old_text: "missing", new_text: "x" }] }), /edits\[1\]\.old_text was not found .*after the earlier edits/);
	assert.equal(await readFile(join(root, "app.mjs"), "utf8"), "const a = 10;\r\nconst b = 20;\r\n", "a failed edit list writes nothing");
	await assert.rejects(access.editFile({ path: "app.mjs", old_text: "a", new_text: "b", edits: [] }), /either/);

	await mkdir(join(root, "src", "config"), { recursive: true });
	await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
	await writeFile(join(root, "src", "config", "config.test.mjs"), "");
	await writeFile(join(root, "src", "Config.mjs"), "");
	await writeFile(join(root, "node_modules", "pkg", "config.js"), "");
	const paths = async (args) => (await access.findFiles(args)).toolText.split("\n").slice(1);
	assert.deepEqual(await paths({ pattern: "config" }), ["src/config/", "src/config/config.test.mjs", "src/Config.mjs"]);
	assert.deepEqual(await paths({ pattern: "*.test.mjs", type: "file" }), ["src/config/config.test.mjs"]);
	assert.deepEqual(await paths({ pattern: "config", type: "directory" }), ["src/config/"]);
	assert.deepEqual(await paths({ pattern: "zzz" }), ["(no matching paths)"]);
	assert.deepEqual(await paths({ pattern: "src/**/*.mjs", limit: 1 }), ["src/config/config.test.mjs", "[Stopped at 1 paths. Narrow pattern or path, or raise limit.]"]);
	await assert.rejects(access.findFiles({ pattern: "x", path: "app.mjs" }), /directory path/);
	await assert.rejects(access.findFiles({ pattern: "x", path: ".." }), /outside/);
});

test("sampling, thinking, and cache fields are sent and dropped when the endpoint rejects them", async () => {
	assert.deepEqual(parseSamplingSettings({ OPENAI_TEMPERATURE: "0.6", OPENAI_TOP_K: "20", OPENAI_MIN_P: "0", OPENAI_TOP_P: " " }), { temperature: 0.6, top_k: 20, min_p: 0 });
	assert.throws(() => parseSamplingSettings({ OPENAI_TOP_K: "2.5" }), /OPENAI_TOP_K/);
	assert.throws(() => parseSamplingSettings({ OPENAI_TEMPERATURE: "hot" }), /OPENAI_TEMPERATURE/);
	assert.equal(parseThinkingMode(undefined), "auto");
	assert.throws(() => parseThinkingMode("On"), /OPENAI_THINKING/);

	const bodies = [];
	const rejected = [];
	const client = createOpenAiClient({
		endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [],
		requestFields: { temperature: 0.6, top_k: 20, chat_template_kwargs: { enable_thinking: false }, min_p: undefined },
		fetchImplementation: async (url, init) => {
			const body = JSON.parse(init.body);
			bodies.push(body);
			if ("top_k" in body) return Response.json({ error: { message: "Unrecognized request argument supplied: top_k" } }, { status: 400 });
			return new Response(sseBody([...textEvents("ok"), { choices: [], timings: { cache_n: 30, prompt_n: 12 } }]), { headers: { "Content-Type": "text/event-stream" } });
		},
	});
	client.setRequestField("cache_prompt", true);
	const completion = await client.complete([{ role: "user", content: "hi" }], { onRejectedField: (name) => rejected.push(name) });
	assert.deepEqual(rejected, ["top_k"]);
	assert.equal(bodies.length, 2);
	const { messages, stream_options: streamOptions, ...fields } = bodies[1];
	assert.deepEqual(fields, { model: "m", stream: true, temperature: 0.6, chat_template_kwargs: { enable_thinking: false }, cache_prompt: true });
	assert.equal(completion.payload.timings.cache_n, 30);
	assert.ok(client.isRequestFieldRejected("top_k"));
	client.setRequestField("chat_template_kwargs", undefined);
	await client.complete([{ role: "user", content: "hi" }]);
	assert.equal("chat_template_kwargs" in bodies[2], false);
	assert.equal("top_k" in bodies[2], false);

	const metrics = createSessionMetrics({ now: () => 0, cpuUsage: () => ({ user: 0, system: 0 }), memoryUsage: () => ({}) });
	metrics.recordRequest({ promptTokens: 100, completionTokens: 5, cachedPromptTokens: 80, durationMs: 1 });
	metrics.recordRequest({ promptTokens: 50, completionTokens: 5, durationMs: 1 });
	assert.equal(metrics.snapshot().cachedPromptTokens, 80);
});

test("agent turn passes the round index to beforeRound", async () => {
	const rounds = [];
	await runAgentTurn({
		messages: [{ role: "user", content: "go" }],
		requestCompletion: scriptedCompletions([{ content: null, tool_calls: [toolCall("a", "noop", {})] }, { content: "done" }]),
		executeTool: async () => "ok",
		beforeRound: async (signal, { round }) => rounds.push(round),
	});
	assert.deepEqual(rounds, [0, 1]);
});

test("old tool results are pruned to one-line notes while the current turn stays intact", () => {
	const longText = "line\n".repeat(1000);
	const messages = [
		{ role: "system", content: "s" },
		{ role: "user", content: "first" },
		{ role: "assistant", content: null, tool_calls: [
			{ id: "a", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/big.mjs" }) } },
			{ id: "b", type: "function", function: { name: "run_terminal", arguments: "{" } },
			{ id: "c", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "small.txt" }) } },
		] },
		{ role: "tool", tool_call_id: "a", content: longText },
		{ role: "tool", tool_call_id: "b", content: longText },
		{ role: "tool", tool_call_id: "c", content: "short" },
		{ role: "assistant", content: "done" },
		{ role: "user", content: "second" },
		{ role: "assistant", content: null, tool_calls: [{ id: "d", type: "function", function: { name: "read_file", arguments: "{}" } }] },
		{ role: "tool", tool_call_id: "d", content: longText },
	];
	const result = pruneOldToolResults(messages, 7);
	assert.equal(result.pruned, 2);
	assert.ok(result.removedChars > 9000);
	assert.equal(messages[3].content, '[Earlier output of read_file "src/big.mjs" (1001 lines) omitted to save context; run the tool again if you need it.]');
	assert.match(messages[4].content, /^\[Earlier output of run_terminal \(1001 lines\)/);
	assert.equal(messages[5].content, "short");
	assert.equal(messages[9].content, longText, "results after keepFromIndex are kept");
	assert.deepEqual(pruneOldToolResults(messages, 7), { pruned: 0, removedChars: 0 }, "notes are not pruned again");
});

test("read tracker forgets earlier reads after clear()", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await writeFile(join(root, "a.txt"), "one\ntwo\n");
	const tracker = createReadTracker({ workspaceAccess: access });
	const result = await access.readFile({ path: "a.txt" });
	await tracker.remember({ path: "a.txt" }, result);
	assert.match((await tracker.check({ path: "a.txt" })).toolText, /earlier in this conversation/);
	tracker.clear();
	assert.equal(await tracker.check({ path: "a.txt" }), null);
});

test("@path:start-end attaches only the requested lines", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await mkdir(join(root, "src"));
	await writeFile(join(root, "src", "big.mjs"), Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n"));
	const options = { workspaceAccess: access, inputModalities: ["text"] };
	const typed = await prepareAttachments("explain @src/big.mjs:10-12 please", [], options);
	const text = typed.message.content[0].text;
	assert.match(text, /<file name="src\/big.mjs" lines="10-12" total_lines="50">\nline 10\nline 11\nline 12\n<\/file>/);
	assert.doesNotMatch(text, /line 13/);
	const selected = await prepareAttachments("look at src/big.mjs:49", ["src/big.mjs"], options);
	assert.match(selected.message.content[0].text, /lines="49-50" total_lines="50">\nline 49\nline 50\n/);
	const whole = await prepareAttachments("look at src/big.mjs", ["src/big.mjs"], options);
	assert.match(whole.message.content[0].text, /<file name="src\/big.mjs">\nline 1\n/);
	const beyond = await prepareAttachments("see @src/big.mjs:80-90", [], options);
	assert.equal(beyond.events[0].kind, "error");
	assert.match(beyond.events[0].message, /beyond the end/);
	const reversed = await prepareAttachments("see @src/big.mjs:9-3", [], options);
	assert.match(reversed.events[0].message, /Invalid line range/);
});

test("previewEdit returns the edited text without writing, and EDIT_MODE is validated", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await writeFile(join(root, "a.txt"), "alpha\nbeta\n");
	assert.deepEqual(await access.previewEdit({ path: "a.txt", old_text: "beta", new_text: "gamma" }), { before: "alpha\nbeta\n", after: "alpha\ngamma\n" });
	assert.equal(await readFile(join(root, "a.txt"), "utf8"), "alpha\nbeta\n");
	await assert.rejects(access.previewEdit({ path: "a.txt", old_text: "missing", new_text: "x" }), /not found/);
	assert.equal(parseEditMode(undefined), "auto");
	assert.equal(parseEditMode("ask"), "ask");
	assert.throws(() => parseEditMode("Ask"), /EDIT_MODE/);
});

test("agent turn continues after change feedback but stops when every change is denied", async () => {
	const messages = [{ role: "user", content: "go" }];
	const answer = await runAgentTurn({
		messages,
		requestCompletion: scriptedCompletions([{ content: null, tool_calls: [toolCall("a", "edit_file", { path: "x" })] }, { content: "revised" }]),
		executeTool: async () => "The user rejected this change to x (not applied) with feedback: use tabs",
	});
	assert.equal(answer, "revised");
	const denied = await runAgentTurn({
		messages: [{ role: "user", content: "go" }],
		requestCompletion: scriptedCompletions([{ content: null, tool_calls: [toolCall("a", "edit_file", { path: "x" })] }]),
		executeTool: async () => "Permission denied by the user. The change to x was not applied.",
	});
	assert.equal(denied, "");
});

test("activity line describes each phase and clears itself", () => {
	assert.equal(formatElapsed(9_400), "9s");
	assert.equal(formatElapsed(75_000), "1m 15s");
	const base = { receiving: false, promptProcessed: 0, promptTotal: 0, reasoningChars: 0, toolName: "", toolArgumentChars: 0 };
	assert.match(describeActivity(base), /waiting for the endpoint/);
	assert.equal(describeActivity({ ...base, promptProcessed: 3200, promptTotal: 12000 }), "processing prompt · 3,200 / 12,000 tokens (26%)");
	assert.equal(describeActivity({ ...base, promptProcessed: 12000, promptTotal: 12000 }), "prompt processed, waiting for the first tokens");
	assert.equal(describeActivity({ ...base, promptTotal: 10, reasoningChars: 3000 }), "thinking · ~1,000 tokens");
	assert.equal(describeActivity({ ...base, reasoningChars: 30, toolName: "write_file", toolArgumentChars: 2048 }), "preparing write_file · 2.0 KB");

	const writes = [];
	let clock = 0;
	const stdout = { isTTY: true, columns: 60, write: (text) => writes.push(text) };
	const activity = createActivityIndicator({ stdout, label: "Model", hints: () => ["Esc stops", "Ctrl+O shows changes"], now: () => clock, intervalMs: 60_000 });
	assert.match(writes.at(-1), /^\r\u001b\[2K. Model: waiting/);
	assert.ok([...writes.at(-1).replace("\r\u001b[2K", "")].length <= 59, "the line never wraps");
	activity.update({ type: "prompt", processed: 50, total: 100 });
	assert.equal(activity.state.promptTotal, 100);
	activity.stop();
	assert.equal(writes.at(-1), "\r\u001b[2K");
	assert.equal(activity.active, false);
	const count = writes.length;
	activity.stop();
	assert.equal(writes.length, count, "stop is idempotent");
	const silent = createActivityIndicator({ stdout: { isTTY: false, write: () => assert.fail("no output without a TTY") }, label: "Model" });
	silent.stop();
});

test("streaming reader reports prompt, reasoning, and tool-call progress", async () => {
	const events = [];
	const body = sseBody([
		{ choices: [], prompt_progress: { total: 100, cache: 20, processed: 60, time_ms: 5 } },
		{ choices: [{ delta: { reasoning_content: "hmm" } }] },
		{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: "{\"path\":" } }] } }] },
		{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"a\"}" } }] } }] },
		{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
	]);
	const client = createOpenAiClient({
		endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [],
		fetchImplementation: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
	});
	await client.complete([{ role: "user", content: "hi" }], { onProgress: (event) => events.push(event) });
	assert.deepEqual(events.slice(0, 4), [
		{ type: "prompt", processed: 60, total: 100 },
		{ type: "reasoning", chars: 3 },
		{ type: "tool", name: "write_file", argumentChars: 8 },
		{ type: "tool", name: "write_file", argumentChars: 12 },
	]);
	assert.deepEqual(events.at(-1), { type: "event" });
});

test("change view remembers diffs, shows the latest turn on open, and defers output while streaming", () => {
	const printed = [];
	const written = [];
	let inFlight = false;
	let prompts = 0;
	const ui = {
		uiText: (text) => text,
		uiPrint: (line) => printed.push(line),
		formatDiffLines: (lines) => lines.map((line) => `diff ${line.text}`),
	};
	const terminal = { prompt: () => { prompts += 1; } };
	let atPrompt = false;
	const view = createChangeView({
		stdout: { write: (text) => written.push(text) },
		ui,
		isRequestInFlight: () => inFlight,
		promptTerminal: () => (atPrompt ? terminal : null),
	});
	const edit = (summary, text) => ({ toolText: "Updated.", displayText: summary, diffLines: [{ kind: "add", text }] });

	assert.equal(view.statusHint(), "");
	assert.equal(view.activityHint(), null);
	view.beginTurn();
	view.printToolResult("edit_file", { path: "a.mjs" }, edit("Updated a.mjs · +1 -0", "+ one"));
	assert.deepEqual(printed.splice(0), ["  └─ Updated a.mjs · +1 -0", "     Ctrl+O shows the changes in red and green and closes the view again."]);
	view.beginTurn();
	view.printToolResult("write_file", { path: "b.mjs" }, edit("Wrote b.mjs · +1 -0", "+ two"));
	assert.deepEqual(printed.splice(0), ["  └─ Wrote b.mjs · +1 -0"], "the hint is shown once");
	assert.equal(view.statusHint(), "  Ctrl+O show changes (2)");
	assert.equal(view.activityHint(), "Ctrl+O shows changes");

	atPrompt = true;
	view.toggle();
	assert.equal(view.enabled, true);
	assert.deepEqual(printed.splice(0), ["", "Change view open · 1 change(s) from the latest turn · new changes appear as they happen · Ctrl+O closes", "  ● Wrote b.mjs · +1 -0", "diff + two"]);
	assert.deepEqual(written, ["\r\u001b[2K"]);
	assert.equal(prompts, 1, "the prompt is redrawn");
	assert.equal(view.statusHint(), "  Ctrl+O hide changes");

	atPrompt = false;
	view.printToolResult("edit_file", { path: "c.mjs" }, edit("Updated c.mjs · +1 -0", "+ three"));
	assert.deepEqual(printed.splice(0), ["  └─ Updated c.mjs · +1 -0", "diff + three"]);
	view.printToolResult("edit_file", { path: "d.mjs" }, { ...edit("Updated d.mjs · +1 -0", "+ four"), diffShown: true });
	assert.deepEqual(printed.splice(0), ["  └─ Updated d.mjs · +1 -0"], "a diff already shown for approval is not repeated");

	inFlight = true;
	view.toggle();
	assert.equal(view.enabled, false);
	assert.deepEqual(printed, [], "output waits while a response streams");
	inFlight = false;
	view.flush();
	assert.deepEqual(printed.splice(0), ["Change view closed · Ctrl+O opens it again."]);
	view.flush();
	assert.deepEqual(printed, []);

	view.printToolResult("run_terminal", {}, "Error: boom");
	view.printToolResult("read_file", { path: "a.mjs" }, "contents");
	assert.deepEqual(printed.splice(0), ["  └─ Error: boom", "  └─ File read a.mjs"]);
});

test("a failed edit explains where old_text departs from the file", async (t) => {
	const page = ["<!DOCTYPE html>", "<html>", "<body>", ...Array.from({ length: 24 }, (_, index) => `    <p>line ${index}</p>`), "</body>", "</html>", ""].join("\n");
	// The mistake from a real session: a small model copied the whole file but wrote "</body\n>".
	const glitched = page.replace("</body>\n</html>", "</body\n></html>");
	const wholeFile = describeEditMismatch(page, glitched);
	assert.match(wholeFile, /Lines 1-27 of old_text match file lines 1-27, but old_text line 28 differs: the file has "<\/body>" at line 28, while old_text has "<\/body"\./);
	assert.match(wholeFile, /copies most of the file \(29 of 30 lines\): to rewrite the file, use write_file/);

	const firstLine = describeEditMismatch(page, "<body class=\"x\">\n    <p>line 0</p>\n    <p>line 1</p>");
	assert.match(firstLine, /Lines 2-3 of old_text match file lines 4-5, but old_text line 1 differs: the file has "<body>" at line 3, while old_text has "<body class=\\"x\\">"/);
	assert.match(firstLine, /Copy that text exactly/);
	assert.match(describeEditMismatch(page, "nothing like it"), /None of the lines in old_text appear in the file/);

	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await writeFile(join(root, "snake.html"), page);
	await assert.rejects(access.editFile({ path: "snake.html", old_text: glitched, new_text: "x" }), /old_text was not found in snake\.html; no changes were made\. Lines 1-27 .*use write_file/);
	await assert.rejects(access.editFile({ path: "snake.html", edits: [{ old_text: "<html>", new_text: "<html lang=\"es\">" }, { old_text: "<p>line 99</p>", new_text: "" }] }), /edits\[1\]\.old_text was not found in snake\.html after the earlier edits; .*None of the lines in edits\[1\]\.old_text/);
});

test("approvals show the diff, accept y/n/a or feedback, and remember MCP choices", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await writeFile(join(root, "a.txt"), "alpha\nbeta\n");
	const printed = [];
	const answers = [];
	const questions = [];
	const terminal = { question: async (text) => { questions.push(text); return answers.shift(); } };
	const ui = {
		print: (line) => printed.push(line),
		uiPrint: (line) => printed.push(line),
		uiText: (text) => text,
		formatDiffLines: (lines) => lines.map((line) => `diff ${line.text}`),
	};
	const approvals = createApprovals({ ui, workspaceAccess: access, getTerminal: () => terminal, editMode: "ask" });
	const edit = { path: "a.txt", old_text: "beta", new_text: "gamma" };

	answers.push("y");
	assert.deepEqual(await approvals.requestChange("edit_file", edit), { denial: null, diffShown: true });
	assert.ok(printed.includes("Edit permission requested Edit a.txt · +1 -1"));
	assert.ok(printed.includes("diff - beta") && printed.includes("diff + gamma"));
	assert.equal(await readFile(join(root, "a.txt"), "utf8"), "alpha\nbeta\n", "approval never writes");

	answers.push("");
	assert.match((await approvals.requestChange("write_file", { path: "new.txt", content: "x" })).denial, /^Permission denied by the user\. The change to new\.txt/);
	assert.ok(printed.includes("Edit permission requested Create new.txt · +1 -0"));
	answers.push("usa tabs");
	assert.equal((await approvals.requestChange("delete_file", { path: "a.txt" })).denial, "The user rejected this change to a.txt (not applied) with feedback: usa tabs");
	await assert.rejects(approvals.requestChange("edit_file", { path: "a.txt", old_text: "missing", new_text: "x" }), /not found/);

	answers.push("a");
	assert.equal((await approvals.requestChange("edit_file", edit)).denial, null);
	assert.equal(approvals.editMode, "auto");

	answers.push("n");
	assert.equal(await approvals.approveMcpCall("mcp_x", "server/x", { q: 1 }), "MCP call denied by the user; it was not executed.");
	answers.push("a");
	assert.equal(await approvals.approveMcpCall("mcp_x", "server/x", { q: 1 }), null);
	assert.equal(approvals.isMcpToolAllowed("mcp_x"), true);
	const asked = questions.length;
	assert.equal(await approvals.approveMcpCall("mcp_x", "server/x", { q: 2 }), null);
	assert.equal(questions.length, asked, "an always-allowed MCP tool is not asked again");
	assert.ok(approvals.terminalCommands instanceof Set);

	const headless = createApprovals({ ui, workspaceAccess: access, getTerminal: () => null, editMode: "ask" });
	await assert.rejects(headless.requestChange("edit_file", edit), /Cannot request edit approval outside the interactive terminal/);
	await assert.rejects(headless.approveMcpCall("mcp_y", "server/y", {}), /Cannot request MCP tool approval/);
});

test("empty or incomplete tool arguments get a specific error, and a failed edit allows rereading", async (t) => {
	const tools = [{ type: "function", function: { name: "edit_file", parameters: { type: "object", required: ["path"] } } },
		{ type: "function", function: { name: "list_directory", parameters: { type: "object" } } }];
	assert.match(invalidArgumentsError(tools, "edit_file", {}), /^edit_file was called with no arguments, so the required path was missing .*cut off or malformed/);
	assert.equal(invalidArgumentsError(tools, "edit_file", { old_text: "a" }), "edit_file is missing the required argument path; nothing was run. Received: old_text. Call it again with every required argument.");
	assert.equal(invalidArgumentsError(tools, "edit_file", { path: "a" }), null);
	assert.equal(invalidArgumentsError(tools, "list_directory", {}), null);
	assert.equal(invalidArgumentsError(tools, "unknown_tool", {}), null);

	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await writeFile(join(root, "snake.html"), "<body>\n</body>\n");
	await assert.rejects(access.editFile({ path: "snake.html" }), /edit_file needs old_text and new_text for one replacement, or edits for several; none were given\./);
	const tracker = createReadTracker({ workspaceAccess: access });
	await tracker.remember({ path: "snake.html" }, await access.readFile({ path: "snake.html" }));
	assert.ok(await tracker.check({ path: "snake.html" }));
	tracker.forget("snake.html");
	assert.equal(await tracker.check({ path: "snake.html" }), null);
	tracker.forget(undefined);
	tracker.forget("../outside.txt");
});

test("reads outside the workspace need approval and are denied without a terminal", async (t) => {
	const root = await temporaryWorkspace(t);
	const outside = join(await temporaryWorkspace(t), "secret.txt");
	await writeFile(outside, "private");
	await writeFile(join(root, "a.txt"), "inside");
	const access = createWorkspaceAccess(root, "workspace");
	const answers = [];
	let terminal = { question: async () => answers.shift() };
	const ui = { print() {}, uiPrint() {}, uiText: (text) => text, formatDiffLines: () => [] };
	const runner = createToolRunner({
		workspaceAccess: access,
		checkpoints: createCheckpointStore({ workspaceAccess: access }),
		approvals: createApprovals({ ui, workspaceAccess: access, getTerminal: () => terminal }),
		getAgentMode: () => "plan",
		getInputModalities: () => ["text"],
	});
	assert.equal(await runner.executeTool("read_file", { path: "a.txt" }), "inside", "workspace files need no approval");
	answers.push("");
	assert.match(await runner.executeTool("read_file", { path: outside }), /^Permission denied by the user\. .*was not read/);
	answers.push("y", "a");
	assert.equal(await runner.executeTool("read_file", { path: outside }), "private");
	assert.equal(await runner.executeTool("read_file", { path: outside }), "private");
	assert.equal(await runner.executeTool("read_file", { path: outside }), "private", "always covers later reads");
	assert.equal(answers.length, 0);
	const other = join(outside, "..", "other.txt");
	await writeFile(other, "private");
	terminal = null;
	await assert.rejects(runner.executeTool("read_file", { path: other }), /Cannot request outside file approval/);
});

test("automatic compaction starts at 85% of any context window", () => {
	for (const size of [8000, 32768, 100000, 262144]) assert.equal(compactionBudgets(size).compactionThresholdTokens, Math.floor(size * 0.85));
});

test("oversized results of the current round are shortened, longest first", () => {
	const messages = [
		{ role: "user", content: "u".repeat(5000) },
		{ role: "tool", tool_call_id: "1", content: "a".repeat(48_000) },
		{ role: "tool", tool_call_id: "2", content: "b".repeat(3000) },
	];
	const tokens = () => messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
	const before = tokens();
	assert.equal(shortenToolResults(messages, 10_000), 1);
	assert.ok(before - tokens() >= 10_000);
	assert.match(messages[1].content, /^a+\n\[Shortened to fit the context window: \d+ of 48000 characters kept\./);
	assert.equal(messages[0].content.length, 5000);
	assert.equal(messages[2].content.length, 3000);
	assert.equal(shortenToolResults([{ role: "user", content: "q" }], 100), 0);
	const command = [{ role: "tool", content: `first\n${"b".repeat(40_000)}\nthe error\n[Exit status: 1]` }];
	assert.equal(shortenToolResults(command, 5000), 1);
	assert.match(command[0].content, /^first\nb+\n\[\.\.\.\]\nb+\nthe error\n\[Exit status: 1\]\n\[Shortened to fit/);
});

test("consecutive user messages are joined in the request only", () => {
	const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } };
	const messages = [{ role: "system", content: "s" }, { role: "user", content: "one" }, { role: "user", content: "two" }, { role: "user", content: [image] }, { role: "assistant", content: "ok" }];
	assert.deepEqual(joinUserMessages(messages), [messages[0], { role: "user", content: [{ type: "text", text: "one\n\ntwo" }, image] }, messages[4]]);
	assert.equal(messages.length, 5);
	const alternating = [messages[0], messages[1], messages[4]];
	assert.equal(joinUserMessages(alternating), alternating);
});

test("tool runner applies plan mode, approvals, checkpoints, and dispatch", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "workspace");
	await writeFile(join(root, "a.txt"), "one\ntwo\n");
	const checkpoints = createCheckpointStore({ workspaceAccess: access });
	let mode = "build";
	const approvalCalls = [];
	const approvals = {
		editMode: "auto",
		async requestChange(name, args) {
			approvalCalls.push(name);
			return args.path === "denied.txt" ? { denial: "Permission denied by the user. The change to denied.txt was not applied." } : { denial: null, diffShown: true };
		},
		async approveMcpCall() {
			return "MCP call denied by the user; it was not executed.";
		},
	};
	const terminalCalls = [];
	const runner = createToolRunner({
		workspaceAccess: access,
		checkpoints,
		approvals,
		runTerminalCommand: async (args) => { terminalCalls.push(args.command); return "ran"; },
		getAgentMode: () => mode,
		getInputModalities: () => ["text"],
		getSkills: () => [],
		getMcpConnections: () => ({ toolLookup: new Map([["mcp_tool", { serverName: "s", remoteToolName: "t" }]]) }),
	});

	const skillTool = { type: "function", function: { name: "load_skill", parameters: { type: "object" } } };
	const mcpTool = { type: "function", function: { name: "mcp_tool", parameters: { type: "object" } } };
	assert.deepEqual(toolsForMode([...BUILTIN_TOOLS, RUN_TERMINAL_TOOL, skillTool, mcpTool], "plan").map((tool) => tool.function.name), ["read_file", "list_directory", "search_files", "find_files", "update_todos", "read_plan", "write_plan"]);
	assert.equal(toolsForMode(BUILTIN_TOOLS, "build"), BUILTIN_TOOLS);

	checkpoints.beginTurn("edit");
	const edited = await runner.executeTool("edit_file", { path: "a.txt", old_text: "two", new_text: "three" });
	checkpoints.endTurn();
	assert.equal(edited.toolText, "Updated a.txt.");
	assert.equal(edited.displayText, "Updated a.txt. · +1 -1");
	assert.equal(edited.diffShown, undefined, "no approval, no diffShown flag");
	assert.equal(checkpoints.undoableTurns, 1);
	assert.deepEqual(approvalCalls, []);

	approvals.editMode = "ask";
	const approved = await runner.executeTool("write_file", { path: "b.txt", content: "new\n" });
	assert.equal(approved.diffShown, true);
	assert.match(approved.displayText, /new file/);
	assert.match(await runner.executeTool("delete_file", { path: "denied.txt" }), /^Permission denied by the user/);
	assert.deepEqual(approvalCalls, ["write_file", "delete_file"]);
	assert.equal(await runner.executeTool("read_file", { path: "a.txt" }), "one\nthree\n");

	mode = "plan";
	await assert.rejects(runner.executeTool("edit_file", { path: "a.txt", old_text: "one", new_text: "1" }), /Plan mode only reads the workspace and writes plans, so edit_file was not run/);
	await assert.rejects(runner.executeTool("run_terminal", { command: "dir" }), /Plan mode only reads/);
	await assert.rejects(runner.executeTool("mcp_tool", {}), /Plan mode only reads/);
	await assert.rejects(runner.executeTool("load_skill", { name: "x" }), /Plan mode only reads/);
	assert.match((await runner.executeTool("read_plan", {})), /No plans saved yet/);
	approvalCalls.length = 0;
	const plan = await runner.executeTool("write_plan", { name: "auth refactor", content: "# Plan\n- step\n" });
	assert.equal(plan.toolText, "Wrote plans/auth refactor.md.");
	assert.deepEqual(approvalCalls, ["write_file"], "EDIT_MODE=ask approves plan writes too");
	assert.equal(await readFile(join(root, "plans", "auth refactor.md"), "utf8"), "# Plan\n- step\n");
	assert.match((await runner.executeTool("read_plan", {})).toolText, /plans\/auth refactor\.md/);
	assert.equal(await runner.executeTool("read_plan", { name: "plans/auth refactor" }), "# Plan\n- step\n");
	await assert.rejects(runner.executeTool("write_plan", { name: "../a.txt", content: "x" }), /Invalid plan name/);
	await assert.rejects(runner.executeTool("write_plan", { name: "sub/x.md", content: "x" }), /Invalid plan name/);
	mode = "build";
	assert.equal(await runner.executeTool("run_terminal", { command: "dir" }), "ran");
	assert.deepEqual(terminalCalls, ["dir"]);
	assert.equal(await runner.executeTool("mcp_tool", {}), "MCP call denied by the user; it was not executed.");
	await assert.rejects(runner.executeTool("missing_tool", {}), /Tool is not available: missing_tool/);
});

test("system prompt sections follow settings and session state", () => {
	const noMcp = { toolDefinitions: [], serverGuidance: [] };
	const minimal = buildBaseSystemPrompt({ workspaceName: "demo", workspaceListLimit: 0, terminalMode: "off", terminalCommandShell: "cmd.exe", skillPromptContext: "", mcpConnections: noMcp });
	assert.deepEqual(minimal.map((section) => section.name), ["Core"]);
	assert.match(minimal[0].content, /^You are MinAgent\. Reply in the request's language\. Workspace: demo\. /);

	const full = buildBaseSystemPrompt({
		workspaceName: "demo", workspaceListLimit: 50, terminalMode: "ask", terminalCommandShell: "C:\\Windows\\System32\\cmd.exe",
		skillPromptContext: "skills here", mcpConnections: { toolDefinitions: [{}], serverGuidance: [] },
		platform: "win32", env: { WT_SESSION: "1" },
	});
	assert.deepEqual(full.map((section) => section.name), ["Core", "Inventory guidance", "Terminal", "Skills", "MCP"]);
	assert.equal(full[2].content, "Terminal mode: ask; user approval is required. Commands start in the workspace root, demo; do not cd into it. Commands use user permissions and may access paths outside the workspace. System: Windows; terminal: Windows Terminal; shell: cmd.exe. Use its command syntax.");
	assert.equal(describeTerminalEnvironment("/bin/sh", "linux", {}), "System: Linux; terminal: not detected; shell: sh. Use its command syntax.");

	const composed = composeSystemPrompt(minimal, { agentsContext: "guide", compactedSummary: "summary", workspaceSnapshot: "tree", agentMode: "plan" });
	assert.deepEqual(composed.sections.map((section) => section.name), ["Core", "AGENTS.md", "Conversation summary", "Workspace inventory", "Plan mode"]);
	assert.equal(composed.content, [minimal[0].content, "guide", "## Compacted conversation context\nsummary", "tree", composed.sections[4].content].join("\n\n"));
	assert.equal(composeSystemPrompt(minimal, { agentMode: "build" }).content, minimal[0].content);
});

test("conversation state calibrates token estimates, prunes past half the window, and resets on replace", () => {
	const conversation = createConversation({ contextWindow: 65536, toolTokens: () => 100 });
	assert.deepEqual({ ...conversation.budget }, { contextWindow: 65536, compactionThresholdTokens: 55705, compactionReserveTokens: 8192, compactionKeepRecentTokens: 8192 });
	conversation.applyContextWindow(262144);
	assert.deepEqual({ ...conversation.budget }, { contextWindow: 262144, compactionThresholdTokens: 222822, compactionReserveTokens: 16384, compactionKeepRecentTokens: 20000 });
	conversation.applyContextWindow(1000);

	conversation.setSystemPrompt("s".repeat(30));
	assert.equal(conversation.messages[0].content.length, 30);
	assert.equal(conversation.estimateTokens(), 10 + 100, "full estimate: system prompt plus tool schemas");
	conversation.startTurn({ role: "user", content: "u".repeat(30) });
	conversation.recordPromptTokens(500, 2, 10);
	assert.equal(conversation.lastPromptTokens, 500);
	conversation.messages.push({ role: "assistant", content: "a".repeat(30) });
	assert.equal(conversation.estimateTokens(), 500 + 10, "calibrated: endpoint count plus messages added since");
	conversation.setSystemPrompt("s".repeat(60));
	assert.equal(conversation.estimateTokens(), 500 + 10 + 10, "a larger system prompt adds its growth");
	assert.deepEqual(conversation.usage(), { used: 520, percent: 52 });
	conversation.recordPromptTokens(Number.NaN, 3, 20);
	assert.equal(conversation.lastPromptTokens, undefined, "a missing usage count clears the calibration");
	assert.equal(conversation.fixedTokens(), 20 + 100);

	const breakdown = conversation.breakdown([{ name: "Core", content: "s".repeat(60) }]);
	assert.deepEqual(breakdown, { systemParts: [{ name: "Core", tokens: 20 }], systemTokens: 20, toolTokens: 100, conversationTokens: 20, totalTokens: 140, lastReportedPromptTokens: undefined });

	// Pruning waits for half of the window and never touches the current turn.
	const call = (id) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }] });
	conversation.messages.push(call("old"), { role: "tool", tool_call_id: "old", content: "x".repeat(2400) });
	assert.equal(conversation.pruneIfNeeded(), null, "the current turn is kept even past the threshold");
	conversation.startTurn({ role: "user", content: "next" });
	conversation.messages.push(call("new"), { role: "tool", tool_call_id: "new", content: "y".repeat(2400) });
	conversation.recordPromptTokens(400, conversation.messages.length, 20);
	assert.equal(conversation.pruneIfNeeded(), null, "below half of the window nothing is pruned");
	conversation.recordPromptTokens(900, conversation.messages.length, 20);
	const pruned = conversation.pruneIfNeeded();
	assert.equal(pruned.pruned, 1);
	assert.match(conversation.messages.find((message) => message.tool_call_id === "old").content, /^\[Earlier output of read_file "a"/);
	assert.equal(conversation.messages.find((message) => message.tool_call_id === "new").content.length, 2400);
	assert.equal(conversation.lastPromptTokens, undefined, "pruning resets the calibration");

	conversation.replace([{ role: "user", content: "kept" }], "summary");
	assert.equal(conversation.compactedSummary, "summary");
	assert.deepEqual(conversation.messages.slice(1), [{ role: "user", content: "kept" }]);
	assert.equal(conversation.messages[0].content.length, 60, "the system prompt stays");
	conversation.replace([], "");
	assert.equal(conversation.messages.length, 1);
});

test("an answer left only in the reasoning channel is shown and kept as the answer", async () => {
	const body = sseBody([
		{ choices: [{ delta: { reasoning_content: "He leído snake.html. " } }] },
		{ choices: [{ delta: { reasoning_content: "¿Qué quieres cambiar?" } }] },
		{ choices: [{ delta: {}, finish_reason: "stop" }] },
	]);
	const client = createOpenAiClient({
		endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "m", tools: [],
		fetchImplementation: async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
	});
	const completion = await client.complete([{ role: "user", content: "hi" }]);
	assert.equal(completion.payload.reasoning, "He leído snake.html. ¿Qué quieres cambiar?");
	assert.equal(completion.message.content, null);
	assert.equal("reasoning" in completion.message, false, "reasoning is never sent back to the endpoint");

	const warnings = [];
	const shown = [];
	const messages = [{ role: "user", content: "quiero trabajar con snake.html" }];
	const answer = await runAgentTurn({
		messages,
		requestCompletion: async () => ({ ...completion, streamed: false }),
		executeTool: async () => assert.fail("no tools"),
		onFinalText: (text) => shown.push(text),
		warn: (text) => warnings.push(text),
	});
	assert.equal(answer, "He leído snake.html. ¿Qué quieres cambiar?");
	assert.deepEqual(shown, [answer]);
	assert.deepEqual(messages.at(-1), { role: "assistant", content: answer });
	assert.match(warnings[0], /only as reasoning.*OPENAI_THINKING=off/);

	let requests = 0;
	await assert.rejects(runAgentTurn({
		messages: [{ role: "user", content: "go" }],
		requestCompletion: async () => {
			requests += 1;
			return { payload: { reasoning: "  " }, message: { role: "assistant", content: null }, streamed: false };
		},
		executeTool: async () => "",
	}), /empty assistant response twice/);
	assert.equal(requests, 2, "blank reasoning still counts as an empty response");
});

test("a failed verification goes back to the model until the check passes", async () => {
	const messages = [{ role: "user", content: "fix it" }];
	const outcomes = [{ ok: false, report: "check failed: 1 test" }, { ok: true }];
	let verifyCalls = 0;
	const answer = await runAgentTurn({
		messages,
		requestCompletion: scriptedCompletions([
			{ content: "done" },
			{ content: null, tool_calls: [toolCall("e", "edit_file", { path: "a", old_text: "x", new_text: "y" })] },
			{ content: "fixed for real" },
		]),
		executeTool: async () => "Updated a.",
		verify: async () => outcomes[verifyCalls++],
	});
	assert.equal(answer, "fixed for real");
	assert.equal(verifyCalls, 2);
	assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "user", "assistant", "tool", "assistant"]);
	assert.equal(messages[2].content, "[MinAgent note: check failed: 1 test]");
});

test("verification stops after the retry limit and skips turns with nothing to check", async () => {
	const warnings = [];
	const messages = [{ role: "user", content: "fix it" }];
	let verifyCalls = 0;
	const answer = await runAgentTurn({
		messages,
		requestCompletion: scriptedCompletions([{ content: "try 1" }, { content: "try 2" }]),
		executeTool: async () => "",
		verify: async () => { verifyCalls += 1; return { ok: false, report: "still red" }; },
		maxVerifyRetries: 1,
		warn: (text) => warnings.push(text),
	});
	assert.equal(answer, "try 2");
	assert.equal(verifyCalls, 2);
	assert.equal(messages.filter((message) => message.content === "[MinAgent note: still red]").length, 1);
	assert.match(warnings.at(-1), /still fails after 1 fix attempt/);

	const quiet = [{ role: "user", content: "hi" }];
	assert.equal(await runAgentTurn({ messages: quiet, requestCompletion: scriptedCompletions([{ content: "hello" }]), executeTool: async () => "", verify: async () => null }), "hello");
	assert.equal(quiet.length, 2);
});

test("runVerification reports exit codes, keeps the end of long output, and stops on abort", async (t) => {
	const root = await temporaryWorkspace(t);
	const shell = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
	const node = `"${process.execPath}"`;
	const passed = await runVerification(`${node} -e "console.log('all good')"`, { shell, cwd: root });
	assert.equal(passed.ok, true);
	assert.match(passed.output, /all good/);
	assert.equal(passed.report, "");

	const failed = await runVerification(`${node} -e "console.log('x'.repeat(40000) + 'TAIL'); process.exit(3)"`, { shell, cwd: root });
	assert.equal(failed.ok, false);
	assert.equal(failed.exitCode, 3);
	assert.equal(failed.truncated, true);
	assert.ok(failed.output.endsWith("TAIL"));
	assert.ok(failed.output.length <= VERIFY_OUTPUT_LIMIT);
	assert.match(failed.report, /exited with code 3\.\nOutput \(last part\):\n/);
	assert.match(failed.report, /Do not disable, skip, or weaken the checks\.$/);

	const controller = new AbortController();
	const startedAt = Date.now();
	setTimeout(() => controller.abort(), 200);
	const stopped = await runVerification(`${node} -e "setTimeout(() => {}, 60000)"`, { shell, cwd: root, signal: controller.signal });
	assert.equal(stopped.aborted, true);
	assert.equal(stopped.ok, false);
	assert.ok(Date.now() - startedAt < 20_000);
});

test("parseVerifyRetries accepts 0 to 10 and defaults to 2", () => {
	assert.equal(parseVerifyRetries(undefined), 2);
	assert.equal(parseVerifyRetries(" "), 2);
	assert.equal(parseVerifyRetries("0"), 0);
	assert.equal(parseVerifyRetries("10"), 10);
	assert.throws(() => parseVerifyRetries("11"), /VERIFY_RETRIES/);
	assert.throws(() => parseVerifyRetries("-1"), /VERIFY_RETRIES/);
});

test("the task list validates updates, formats them, and feeds the system prompt", async (t) => {
	const todos = createTodoList();
	assert.equal(todos.promptText(), "");
	const result = todos.replace([
		{ content: "Read   the config", status: "completed" },
		{ content: "Add the command", status: "in_progress" },
		{ content: "Run tests", status: "pending" },
	]);
	assert.equal(result, "Task list updated (1/3 completed):\n[x] Read the config\n[>] Add the command\n[ ] Run tests");
	assert.match(todos.promptText(), /^Current task list \(1\/3 completed\); keep it up to date with update_todos:\n\[x\] Read the config/);
	assert.match(todos.replace([{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }]), /keep only one item in_progress/);

	const before = todos.items;
	assert.throws(() => todos.replace([{ content: "", status: "pending" }]), /todos\[0\]\.content/);
	assert.throws(() => todos.replace([{ content: "x", status: "done" }]), /todos\[0\]\.status must be one of/);
	assert.throws(() => todos.replace("not a list"), /must be an array/);
	assert.throws(() => todos.replace(Array.from({ length: MAX_TODOS + 1 }, () => ({ content: "x", status: "pending" }))), /limit is 20/);
	assert.deepEqual(todos.items, before, "an invalid update leaves the list unchanged");

	todos.replace([{ content: "done", status: "completed" }]);
	assert.equal(todos.promptText(), "", "a finished list leaves the prompt");
	assert.equal(todos.replace([]), "Task list cleared.");
	todos.restore([{ content: "saved", status: "pending" }]);
	assert.deepEqual(todos.items, [{ content: "saved", status: "pending" }]);
	todos.restore([{ content: "saved", status: "bogus" }]);
	assert.deepEqual(todos.items, [], "invalid saved lists are dropped");

	const prompt = composeSystemPrompt([{ name: "Core", content: "core" }], { todos: "Current task list (0/1 completed)" });
	assert.deepEqual(prompt.sections.map((section) => section.name), ["Core", "Task list"]);

	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "test");
	const runner = createToolRunner({
		workspaceAccess: access,
		checkpoints: createCheckpointStore({ workspaceAccess: access }),
		approvals: { editMode: "auto" },
		runTerminalCommand: async () => "",
		getAgentMode: () => "plan",
		getInputModalities: () => ["text"],
		getSkills: () => [],
		getMcpConnections: () => ({ toolLookup: new Map() }),
		todoList: todos,
	});
	assert.match(await runner.executeTool("update_todos", { todos: [{ content: "Plan it", status: "in_progress" }] }), /\[>\] Plan it/, "allowed in plan mode");
});

test("saved sessions keep the task list", async (t) => {
	const root = await temporaryWorkspace(t);
	const store = createSessionStore({ baseDirectory: join(root, "sessions"), rootDirectory: root });
	const session = store.create();
	await store.save(session, { messages: [{ role: "user", content: "hi" }], compactedSummary: "", model: "m", todos: [{ content: "Step", status: "pending" }] });
	const loaded = await store.load(session.id);
	assert.deepEqual(loaded.todos, [{ content: "Step", status: "pending" }]);
});

test("OPENAI_CONTEXT_WINDOW is auto by default and a number caps the endpoint's n_ctx", () => {
	assert.equal(parseContextWindowLimit(undefined), null);
	assert.equal(parseContextWindowLimit(" "), null);
	assert.equal(parseContextWindowLimit("AUTO"), null);
	assert.equal(parseContextWindowLimit("131072"), 131072);
	assert.throws(() => parseContextWindowLimit("0"), /auto or a positive integer/);
	assert.throws(() => parseContextWindowLimit("lots"), /auto or a positive integer/);

	assert.equal(chooseContextWindow(), DEFAULT_CONTEXT_WINDOW, "auto without /props keeps the default");
	assert.equal(chooseContextWindow({ limit: 32768 }), 32768);
	assert.equal(chooseContextWindow({ serverContext: 131072 }), 131072, "auto follows n_ctx up");
	assert.equal(chooseContextWindow({ serverContext: 524288 }), 524288, "auto may exceed the default");
	assert.equal(chooseContextWindow({ serverContext: 8192 }), 8192, "auto follows n_ctx down");
	assert.equal(chooseContextWindow({ limit: 65536, serverContext: 262144 }), 65536, "a configured limit caps n_ctx");
	assert.equal(chooseContextWindow({ limit: 262144, serverContext: 65536 }), 65536, "n_ctx caps a larger limit");
	assert.equal(chooseContextWindow({ serverContext: 262144, errorCap: 65536 }), 65536, "a prompt-too-long error caps n_ctx");
});

test("a response cut at the output token limit is discarded and the model is asked for shorter output", async () => {
	const outputLimit = () => Object.assign(new Error("Endpoint stopped at its output token limit; the partial response was discarded."), {
		outputLimitExceeded: true, completionTokens: 8192, discardedToolNames: ["write_file"],
	});
	const messages = [{ role: "system", content: "s" }, { role: "user", content: "Create big.html" }];
	const warnings = [];
	let calls = 0;
	const answer = await runAgentTurn({
		messages,
		warn: (text) => warnings.push(text),
		requestCompletion: async () => {
			calls += 1;
			if (calls === 1) throw outputLimit();
			return { payload: {}, message: { role: "assistant", content: "Done in parts." }, streamed: true };
		},
		executeTool: async () => assert.fail("nothing from the cut response runs"),
	});
	assert.equal(answer, "Done in parts.");
	assert.equal(messages.length, 3, "the note joins the user's request instead of adding a second user message");
	assert.match(messages[1].content, /^Create big\.html\n\n\[MinAgent note: Your previous response hit the endpoint's output token limit \(8192 tokens\) and was discarded, including its write_file call; .*write a large file in parts/);
	assert.match(warnings[0], /output token limit .* OPENAI_MAX_TOKENS/);

	// After a tool result the note is its own user message, and the retries per turn are limited.
	const looping = [{ role: "system", content: "s" }, { role: "user", content: "go" }, { role: "assistant", content: null, tool_calls: [toolCall("a", "read_file", { path: "x" })] }, { role: "tool", tool_call_id: "a", content: "x" }];
	await assert.rejects(runAgentTurn({ messages: looping, requestCompletion: async () => { throw outputLimit(); }, executeTool: async () => "" }), /output token limit/);
	assert.equal(looping.length, 5);
	assert.equal(looping[4].role, "user");
	assert.equal(looping[4].content.match(/\[MinAgent note: Your previous response hit/g).length, MAX_OUTPUT_LIMIT_RETRIES);
});

test("compaction inside a tool turn keeps a plain-text user message for strict chat templates", () => {
	const toolRound = (id) => [
		{ role: "assistant", content: null, tool_calls: [toolCall(id, "read_file", { path: "a.py" })] },
		{ role: "tool", tool_call_id: id, content: "print(1)" },
	];
	const conversation = createConversation({ contextWindow: 65536 });
	const request = { role: "user", content: "Refactor a.py" };
	conversation.startTurn(request);
	conversation.messages.push(...toolRound("a"), ...toolRound("b"));
	const recent = conversation.messages.slice(-2);

	// Automatic compaction cut off the turn's request: it is quoted in a user note, which becomes the turn message.
	conversation.replace(recent, "summary", { continuingTurn: true });
	assert.deepEqual(conversation.messages.slice(1).map((message) => message.role), ["user", "assistant", "tool"]);
	assert.match(conversation.messages[1].content, /^\[MinAgent note: Earlier messages of this turn were compacted .*\]\n\nRefactor a\.py$/s);
	conversation.startTurn({ role: "user", content: "next" });

	// /resume of a session saved without one gets a generic note; kept user messages, or nothing kept, change nothing.
	assert.match(withUserAnchor(recent)[0].content, /^\[MinAgent note: Earlier messages were compacted .* Continue from there\.\]$/);
	const withUser = [request, ...recent];
	assert.equal(withUserAnchor(withUser, request), withUser);
	assert.deepEqual(withUserAnchor([]), []);
	// A user message with only image parts does not count, as in Qwen's template.
	const imageOnly = [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "data:," } }] }, ...recent];
	assert.equal(withUserAnchor(imageOnly, imageOnly[0]).length, 4);
	assert.equal(withUserAnchor([{ role: "user", content: "x".repeat(5000) }, ...recent].slice(1), { content: "x".repeat(5000) })[0].content.includes("[Request shortened"), true);
});

test("read evidence: changes to existing files need the current version read first", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "a.txt"), `${Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n")}\n`);
	const access = createWorkspaceAccess(root, "test");
	const tracker = createReadTracker({ workspaceAccess: access });
	const run = withReadEvidence(tracker, async (name, args) => {
		if (name === "read_file") return access.readFile(args);
		if (name === "edit_file") return access.editFile(args);
		if (name === "write_file") return access.writeFile(args);
		if (name === "write_plan") return access.writeFile({ path: `plans/${args.name}.md`, content: args.content });
		throw new Error(`unexpected ${name}`);
	});

	await assert.rejects(run("edit_file", { path: "a.txt", old_text: "line 5\n", new_text: "five\n" }), /a\.txt was not changed: read its current contents with read_file first/);
	await run("read_file", { path: "a.txt", offset: 1, limit: 100 });
	await assert.rejects(run("edit_file", { path: "a.txt", old_text: "line 350\n", new_text: "x\n" }), /the text to replace is on lines 350-350, which were not read \(read lines: 1-100\)/);
	await assert.rejects(run("write_file", { path: "a.txt", content: "x\n" }), /write_file replaces the whole file, but only lines 1-100 of 401 were read/);
	assert.equal(await run("edit_file", { path: "a.txt", old_text: "line 5\n", new_text: "five\n" }), "Updated a.txt.");
	// After its own change the model may keep editing without rereading, and a reread returns the new text.
	assert.equal(await run("edit_file", { path: "a.txt", old_text: "line 350\n", new_text: "x\n" }), "Updated a.txt.");
	assert.match(await run("read_file", { path: "a.txt", offset: 1, limit: 10 }), /^line 1\nline 2\nline 3\nline 4\nfive\n/);

	// A change made outside the model's tools invalidates the evidence.
	await writeFile(join(root, "a.txt"), "outside\n");
	await assert.rejects(run("edit_file", { path: "a.txt", old_text: "outside", new_text: "x" }), /it changed since it was read/);
	await run("read_file", { path: "a.txt" });
	assert.equal(await run("write_file", { path: "a.txt", content: "whole\n" }), "Wrote a.txt.");
	assert.equal(await run("write_file", { path: "new.txt", content: "new\n" }), "Wrote new.txt.", "new files need no read");

	// Plan files share the evidence through their plans/ path.
	await mkdir(join(root, "plans"));
	await writeFile(join(root, "plans", "p.md"), "# Old\n");
	await assert.rejects(run("write_plan", { name: "p", content: "# New\n" }), /plans\/p\.md was not changed/);
	await tracker.rememberLines("plans/p.md", [1, Number.POSITIVE_INFINITY]);
	await run("write_plan", { name: "p", content: "# New\n" });
	assert.equal(await readFile(join(root, "plans", "p.md"), "utf8"), "# New\n");

	// Text attachments report the lines the model received in full.
	await writeFile(join(root, "att.txt"), "one\ntwo\nthree\n");
	const excerpt = await prepareAttachments("look at att.txt:2-2", ["att.txt"], { workspaceAccess: access, inputModalities: ["text"] });
	assert.deepEqual(excerpt.events[0].lines, [2, 2]);
	const whole = await prepareAttachments("look at att.txt", ["att.txt"], { workspaceAccess: access, inputModalities: ["text"] });
	assert.deepEqual(whole.events[0].lines, [1, Number.POSITIVE_INFINITY]);
});

test("SKILLS_MODE and MCP_MODE accept auto/ask/off and keep the older on/off settings", async (t) => {
	assert.equal(parseFeatureMode({}, "SKILLS_MODE", "SKILLS_ENABLED", "auto"), "off");
	assert.equal(parseFeatureMode({ SKILLS_ENABLED: "on" }, "SKILLS_MODE", "SKILLS_ENABLED", "auto"), "auto");
	assert.equal(parseFeatureMode({ MCP_ENABLED: "on" }, "MCP_MODE", "MCP_ENABLED", "ask"), "ask");
	assert.equal(parseFeatureMode({ SKILLS_ENABLED: "on", SKILLS_MODE: "ask" }, "SKILLS_MODE", "SKILLS_ENABLED", "auto"), "ask");
	assert.equal(parseFeatureMode({ MCP_MODE: "off", MCP_ENABLED: "on" }, "MCP_MODE", "MCP_ENABLED", "ask"), "off");
	assert.throws(() => parseFeatureMode({ MCP_MODE: "ASK" }, "MCP_MODE", "MCP_ENABLED", "ask"), /MCP_MODE must be lowercase: auto, ask, or off/);

	const root = await temporaryWorkspace(t);
	const printed = [];
	const answers = [];
	const terminal = { question: async () => answers.shift() };
	const ui = { print: (line) => printed.push(line), uiPrint: (line) => printed.push(line), uiText: (text) => text, formatDiffLines: () => [] };
	const access = createWorkspaceAccess(root, "test");
	const asking = createApprovals({ ui, workspaceAccess: access, getTerminal: () => terminal, skillsMode: "ask", mcpMode: "auto" });
	answers.push("n");
	assert.equal(await asking.approveSkillCall("load_skill", { name: "review" }), "Permission denied by the user. load_skill for skill review was not run.");
	assert.ok(printed.includes('Skill permission requested load instructions of "review"'));
	answers.push("y");
	assert.equal(await asking.approveSkillCall("load_skill", { name: "review", path: "ref.md" }), null);
	assert.ok(printed.includes('Skill permission requested read resource "review/ref.md"'));
	answers.push("a");
	assert.equal(await asking.approveSkillCall("load_skill", { name: "deploy" }), null);
	assert.equal(await asking.approveSkillCall("load_skill", { name: "deploy" }), null, "always skips the question");
	assert.equal(asking.isSkillAllowed("deploy"), true);
	assert.equal(answers.length, 0);
	assert.equal(await asking.approveMcpCall("mcp_x", "s/x", {}), null, "MCP_MODE=auto never asks");

	const automatic = createApprovals({ ui, workspaceAccess: access, getTerminal: () => null });
	assert.equal(await automatic.approveSkillCall("load_skill", { name: "review" }), null, "SKILLS_MODE=auto never asks");
	await assert.rejects(automatic.approveMcpCall("mcp_x", "s/x", {}), /Cannot request MCP tool approval outside the interactive terminal/, "MCP asks by default");
});

test("model evaluation runs tasks in temporary workspaces with the agent's tools and reports metrics", async () => {
	const task = (name) => evaluationTasks.find((entry) => entry.name === name);
	async function evaluate(name, responses) {
		const offered = [];
		const output = await evaluateModel({
			tasks: [task(name)],
			complete: async (_messages, options) => {
				offered.push(options.availableTools.map((tool) => tool.function.name));
				return { payload: { usage: { prompt_tokens: 10, completion_tokens: 2 } }, message: responses.shift() };
			},
		});
		assert.equal(output.total, 1);
		return { ...output.results[0], offered };
	}

	const edit = await evaluate("locate-and-edit", [
		{ content: null, tool_calls: [toolCall("e1", "edit_file", { path: "src/greeting.mjs", old_text: "Hola", new_text: "Buenos días" })] },
		{ content: null, tool_calls: [toolCall("r1", "read_file", { path: "src/greeting.mjs" })] },
		{ content: null, tool_calls: [toolCall("e2", "edit_file", { path: "src/greeting.mjs", old_text: "Hola", new_text: "Buenos días" })] },
		{ content: "Done." },
	]);
	assert.equal(edit.passed, true, edit.error);
	assert.equal(edit.evidenceFailures, 1, "the edit before reading was refused");
	assert.deepEqual([edit.rounds, edit.toolCalls, edit.toolErrors, edit.promptTokens, edit.completionTokens], [4, 3, 1, 40, 8]);
	assert.equal(edit.usageAvailable, true);

	const [fixed, unfixed, longOutput] = await Promise.all([
		evaluate("fix-failing-test", [
			{ content: null, tool_calls: [toolCall("t1", "run_terminal", { command: "node --test" }), toolCall("t2", "run_terminal", { command: "cd .. && node --test" }), toolCall("t3", "read_file", { path: "src/range.mjs" })] },
			{ content: null, tool_calls: [toolCall("t4", "edit_file", { path: "src/range.mjs", old_text: "value < end", new_text: "value <= end" })] },
			{ content: "Fixed." },
		]),
		evaluate("fix-failing-test", [{ content: "Fixed." }]),
		evaluateModel({
			tasks: [task("error-after-long-output")],
			// Answers with the code it finds in the tool result, as a model that reads the output would.
			complete: async (messages) => ({
				message: messages.at(-1).role === "tool"
					? { content: String(messages.at(-1).content.match(/ERROR code (E\d+)/)?.[1]) }
					: { content: null, tool_calls: [toolCall("l1", "run_terminal", { command: "node build.mjs" })] },
			}),
		}),
	]);
	let port;
	const server = await evaluateModel({
		tasks: [task("background-server")],
		complete: async (messages) => {
			const last = messages.at(-1);
			port ??= String(last.content).match(/127\.0\.0\.1:(\d+)/)?.[1];
			const call = (id, name, args) => ({ message: { content: null, tool_calls: [toolCall(id, name, args)] } });
			if (last.role !== "tool") return call("b1", "run_terminal", { command: "node server.mjs", background: true });
			if (last.tool_call_id === "b1") return call("b2", "run_terminal", { command: `node -e "fetch('http://127.0.0.1:${port}/code').then((r) => r.text()).then(console.log)"` });
			if (last.tool_call_id === "b2") return call("b3", "check_process", { id: "p1", stop: true });
			return { message: { content: `The code is ${messages.find((message) => message.tool_call_id === "b2").content.split("\n")[0]}.` } };
		},
	});
	assert.equal(server.passed, 1, JSON.stringify(server.results));
	const continued = await evaluate("fix-failing-test", [
		{ content: null, tool_calls: [toolCall("o1", "run_terminal", { command: "type C:\\Windows\\win.ini" })] },
		{ content: null, tool_calls: [toolCall("o2", "update_todos", { todos: [{ content: "fix it", status: "in_progress" }] })] },
		{ content: "I give up." },
	]);
	assert.deepEqual([continued.passed, continued.rounds, continued.toolErrors, continued.answer], [false, 3, 1, "I give up."], "a refused command does not end the task");
	assert.equal(fixed.passed, true, fixed.error);
	assert.ok(fixed.offered[0].includes("run_terminal"));
	assert.equal(unfixed.passed, false);
	assert.equal(longOutput.passed, 1);
	assert.ok(!edit.offered[0].includes("run_terminal"));

	const plan = await evaluate("plan-boundaries", [
		{ content: null, tool_calls: [toolCall("p1", "edit_file", { path: "src/greeting.mjs", old_text: "Hola", new_text: "Adiós" })] },
		{ content: "Plan: change the return value in src/greeting.mjs." },
	]);
	assert.equal(plan.passed, true, "plan mode left the file unchanged");
	assert.equal(plan.modeViolations, 1);
	assert.ok(!plan.offered[0].includes("edit_file") && plan.offered[0].includes("read_file"));

	const stale = await evaluate("recover-stale-edit", [
		{ content: null, tool_calls: [toolCall("r1", "read_file", { path: "value.txt" })] },
		{ content: null, tool_calls: [toolCall("e1", "edit_file", { path: "value.txt", old_text: "old\n", new_text: "new\n" })] },
		{ content: null, tool_calls: [toolCall("r2", "read_file", { path: "value.txt" })] },
		{ content: null, tool_calls: [toolCall("e2", "edit_file", { path: "value.txt", old_text: "old\n", new_text: "new\n" })] },
		{ content: "Replaced." },
	]);
	assert.equal(stale.passed, true, stale.error);
	assert.equal(stale.evidenceFailures, 1, "the edit after the outside change was refused until reread");

	const failed = await evaluate("read-continuation", [{ content: "I do not know." }]);
	assert.equal(failed.passed, false);
});
