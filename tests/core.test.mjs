import test from "node:test";
import assert from "node:assert/strict";
import { createInterface } from "node:readline/promises";
import { link, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createWorkspaceAccess } from "../src/workspace.mjs";
import { loadEnvFile, parseDirectoryEntryLimit, parseUiLanguage } from "../src/config.mjs";
import { collectProjectEssentials } from "../src/init-project.mjs";
import { createOpenAiClient, modelsEndpoint, readStreamingResponse } from "../src/openai.mjs";
import { createCheckpointStore } from "../src/checkpoints.mjs";
import { chunkSummaryTranscript } from "../src/context.mjs";
import { approvalPreview } from "../src/secrets.mjs";
import { commandOutputText, runShellCommand, runTerminalCommand } from "../src/terminal-command.mjs";
import { createTerminalRendering } from "../src/markdown-terminal.mjs";
import { prepareUserMessage } from "../src/attachments.mjs";
import { AUTOCOMPLETE_PANEL_ROWS, buildAutocompleteState, formatAutocompletePanel, handleAutocompleteKeypress, handleControlJInput, handlePastedInput } from "../src/editor.mjs";
import { terminalTextWidth, truncateTerminalText } from "../src/terminal-text.mjs";
import { createSkillTools, executeSkillTool } from "../src/skills.mjs";
import { createSessionMetrics } from "../src/metrics.mjs";
import { createSessionStore } from "../src/sessions.mjs";
import { currentLanguage, messageCatalog, setLanguage, t as i18nText } from "../src/i18n.mjs";
import { createUi } from "../src/ui.mjs";
import { describeActivity } from "../src/activity.mjs";
import { MAX_HISTORY_ENTRY_CHARS, createInputHistory } from "../src/input-history.mjs";
import { USER_COMMAND_NOTE_LIMIT, parseUserCommand, runUserCommand } from "../src/user-command.mjs";

async function temporaryWorkspace(t) {
	const root = await mkdtemp(join(tmpdir(), "minagent-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

function streamingResponse(events) {
	const encoder = new TextEncoder();
	return {
		body: new ReadableStream({
			start(controller) {
				for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
				controller.enqueue(encoder.encode("data: [DONE]\n\n"));
				controller.close();
			},
		}),
	};
}

test("read_file can continue within a long Unicode line", async (t) => {
	const root = await temporaryWorkspace(t);
	const content = "😀abc".repeat(12_000);
	await writeFile(join(root, "long.txt"), content);
	const access = createWorkspaceAccess(root, "test");
	let column = 1;
	let collected = "";
	let requests = 0;
	while (true) {
		const output = await access.readFile({ path: "long.txt", offset: 1, column });
		const marker = output.match(/\n\n\[Read stopped at the output limit\. Continue with offset=1, column=(\d+)\.\]$/);
		collected += marker ? output.slice(0, marker.index) : output;
		requests += 1;
		if (!marker) break;
		column = Number(marker[1]);
		assert.ok(requests < 10);
	}
	assert.ok(requests > 1);
	assert.equal(collected, content);
});

test("inventory excludes generated directories and obeys the listing limit", async (t) => {
	const root = await temporaryWorkspace(t);
	for (const directory of [".git", "node_modules", "src"]) await mkdir(join(root, directory));
	await writeFile(join(root, ".git", "secret"), "x");
	await writeFile(join(root, "node_modules", "package.js"), "x");
	await writeFile(join(root, "src", "main.mjs"), "x");
	const complete = await createWorkspaceAccess(root, "test").refreshInventory();
	assert.deepEqual(complete.files, ["src/main.mjs"]);
	const empty = await createWorkspaceAccess(root, "test", 0).refreshInventory();
	assert.deepEqual(empty.files, ["src/main.mjs"]);
});

test("disabled inventory still loads AGENTS.md and permits a one-time full listing", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "AGENTS.md"), "Project guidance");
	await writeFile(join(root, "README.md"), "Project");
	assert.equal(parseDirectoryEntryLimit(undefined), 0);
	const access = createWorkspaceAccess(root, "test", 0);
	const normal = await access.refreshInventory();
	assert.equal(normal.snapshot, "");
	assert.deepEqual(normal.files, ["AGENTS.md", "README.md"]);
	assert.match(normal.agentsContext, /Project guidance/);
	const forInit = await access.refreshInventory({ includeSnapshot: true, listLimitOverride: -1 });
	assert.match(forInit.snapshot, /\[FILE\] README\.md/);
	assert.ok(forInit.files.includes("README.md"));
});

test("oversized AGENTS.md is omitted from model guidance", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "AGENTS.md"), "a".repeat(70_000));
	const inventory = await createWorkspaceAccess(root, "test").refreshInventory();
	assert.match(inventory.agentsContext, /exceeds the .* byte limit/);
	assert.equal(inventory.agentsContent, "");
});

test("workspace rejects hard links", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "workspace");
	await mkdir(root);
	const outside = join(parent, "outside.txt");
	await writeFile(outside, "outside");
	await link(outside, join(root, "hard.txt"));
	const access = createWorkspaceAccess(root, "test");
	await assert.rejects(access.readFile({ path: "hard.txt" }), /Hard-linked/);
});

test("workspace rejects file symbolic links", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "workspace");
	await mkdir(root);
	const outside = join(parent, "outside.txt");
	await writeFile(outside, "outside");
	try {
		await symlink(outside, join(root, "soft.txt"), "file");
	} catch (error) {
		if (["EPERM", "ENOSYS", "EACCES"].includes(error.code)) return t.skip("Symbolic links are unavailable on this host.");
		throw error;
	}
	const access = createWorkspaceAccess(root, "test");
	await assert.rejects(access.readFile({ path: "soft.txt" }), /Symbolic links/);
});

test("workspace rejects directory junctions", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "workspace");
	const outside = join(parent, "outside");
	await mkdir(root);
	await mkdir(outside);
	await writeFile(join(outside, "file.txt"), "outside");
	try {
		await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
	} catch (error) {
		if (["EPERM", "ENOSYS", "EACCES"].includes(error.code)) return t.skip("Directory links are unavailable on this host.");
		throw error;
	}
	const access = createWorkspaceAccess(root, "test");
	await assert.rejects(access.readFile({ path: "linked/file.txt" }), /Symbolic links/);
	await assert.rejects(access.writeFile({ path: "linked/new.txt", content: "x" }), /Symbolic links/);
	await assert.rejects(access.listDirectory({ path: "linked" }), /Symbolic links/);
});

test("list_directory includes hidden entries without recursing and enforces bounds", async (t) => {
	const root = await temporaryWorkspace(t);
	await mkdir(join(root, "child"));
	await writeFile(join(root, ".hidden"), "hidden");
	await writeFile(join(root, "child", "nested.txt"), "nested");
	const access = createWorkspaceAccess(root, "test");
	const listing = await access.listDirectory();
	assert.match(listing.toolText, /\[FILE\] \.hidden/);
	assert.match(listing.toolText, /\[DIR\] child\//);
	assert.doesNotMatch(listing.toolText, /nested\.txt/);
	const limited = await access.listDirectory({ limit: 1 });
	assert.match(limited.toolText, /Call list_directory with a larger limit/);
	await assert.rejects(access.listDirectory({ path: ".hidden" }), /requires a directory/);
	await assert.rejects(access.listDirectory({ path: ".." }), /outside the current workspace/);
});

test("file tools accept a redundant workspace directory prefix", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "Test");
	await mkdir(root);
	await writeFile(join(root, "note.txt"), "one");
	const access = createWorkspaceAccess(root, "Test");
	assert.equal(access.resolvePath("Test/note.txt"), join(root, "note.txt"));
	if (process.platform === "win32") assert.equal(access.resolvePath("test\\note.txt"), join(root, "note.txt"));
	assert.equal(await access.readFile({ path: "Test/note.txt" }), "one");
	await access.editFile({ path: "Test/note.txt", old_text: "one", new_text: "two" });
	assert.equal(await readFile(join(root, "note.txt"), "utf8"), "two");
	await access.writeFile({ path: "Test/nested/new.txt", content: "new" });
	assert.equal(await readFile(join(root, "nested", "new.txt"), "utf8"), "new");
	await access.deleteFile({ path: "Test/note.txt" });
	await access.deleteDirectory({ path: "Test/nested" });
	await assert.rejects(readFile(join(root, "note.txt")), { code: "ENOENT" });
	await assert.rejects(readFile(join(root, "nested", "new.txt")), { code: "ENOENT" });
	await assert.rejects(access.readFile({ path: "Test" }), /requires a file path.*workspace directory/);
	await assert.rejects(access.deleteDirectory({ path: "Test" }), /root cannot be deleted/);
	assert.throws(() => access.resolvePath("Test/../../outside.txt"), /outside the current workspace/);
});

test("a real subdirectory named after the workspace keeps its own paths", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "Test");
	await mkdir(join(root, "Test"), { recursive: true });
	await writeFile(join(root, "Test", "note.txt"), "child");
	await writeFile(join(root, "note.txt"), "root");
	const access = createWorkspaceAccess(root, "Test");
	assert.equal(await access.readFile({ path: "Test/note.txt" }), "child");
	assert.equal(await access.readFile({ path: "note.txt" }), "root");
	await access.writeFile({ path: "Test/new.txt", content: "nested" });
	assert.equal(await readFile(join(root, "Test", "new.txt"), "utf8"), "nested");
});

test("an explicitly relative path creates a same-named subdirectory", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "Test");
	await mkdir(root);
	const access = createWorkspaceAccess(root, "Test");
	await access.writeFile({ path: "./Test/new.txt", content: "nested" });
	assert.equal(await readFile(join(root, "Test", "new.txt"), "utf8"), "nested");
});

test("a same-named directory junction is never treated as a redundant prefix", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "Test");
	const outside = join(parent, "outside");
	await mkdir(root);
	await mkdir(outside);
	await writeFile(join(outside, "file.txt"), "outside");
	try {
		await symlink(outside, join(root, "Test"), process.platform === "win32" ? "junction" : "dir");
	} catch (error) {
		if (["EPERM", "ENOSYS", "EACCES"].includes(error.code)) return t.skip("Directory links are unavailable on this host.");
		throw error;
	}
	const access = createWorkspaceAccess(root, "Test");
	await assert.rejects(access.readFile({ path: "Test/file.txt" }), /Symbolic links/);
});

test("write and edit verify their persisted contents", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "test");
	await access.writeFile({ path: "nested/example.txt", content: "one" });
	await access.editFile({ path: "nested/example.txt", old_text: "one", new_text: "two" });
	assert.equal(await access.readFile({ path: "nested/example.txt" }), "two");
});

test("deletion stays within a validated subdirectory", async (t) => {
	const root = await temporaryWorkspace(t);
	const access = createWorkspaceAccess(root, "test");
	await access.writeFile({ path: "folder/one.txt", content: "one" });
	await access.writeFile({ path: "keep.txt", content: "keep" });
	await assert.rejects(access.deleteDirectory({ path: "." }), /root cannot be deleted/);
	await access.deleteDirectory({ path: "folder" });
	assert.equal(await readFile(join(root, "keep.txt"), "utf8"), "keep");
});

test("project initialization includes source files with unfamiliar names", async (t) => {
	const root = await temporaryWorkspace(t);
	await mkdir(join(root, "src"));
	await writeFile(join(root, "README.md"), "Project");
	await writeFile(join(root, "src", "minagent.mjs"), "export const x = 1;");
	const access = createWorkspaceAccess(root, "test");
	const result = await collectProjectEssentials({ rootDirectory: root, readWorkspaceRaw: access.readRawFile });
	assert.deepEqual(result.files.map((file) => file.path), ["README.md", "src/minagent.mjs"]);
});

test("project initialization prioritizes its entry point within a small context budget", async (t) => {
	const parent = await temporaryWorkspace(t);
	const root = join(parent, "MinAgent");
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(join(root, "README.md"), "r".repeat(1000));
	await writeFile(join(root, "src", "alpha.mjs"), "a".repeat(1000));
	await writeFile(join(root, "src", "minagent.mjs"), "m".repeat(1000));
	const access = createWorkspaceAccess(root, "test");
	const result = await collectProjectEssentials({ rootDirectory: root, readWorkspaceRaw: access.readRawFile, maxTotalChars: 1024 });
	assert.ok(result.files.some((file) => file.path === "src/minagent.mjs"));
	assert.ok(result.files.reduce((sum, file) => sum + file.content.length, 0) <= 1024);
});

test("text attachments keep valid UTF-8 at the excerpt boundary", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "note.txt"), `${"a".repeat(48 * 1024 - 1)}😀end`);
	const result = await prepareUserMessage("note.txt", ["note.txt"], {
		workspaceAccess: createWorkspaceAccess(root, "test"), inputModalities: ["text"],
	});
	assert.equal(result.events[0].kind, "attached");
	assert.match(result.message.content[0].text, /File content truncated/);
	assert.deepEqual(result.stats, { files: 1, images: 0, bytes: 48 * 1024 - 1 });
});

test("skill resource reader rejects binary and invalid UTF-8", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "valid.txt"), "reference");
	await writeFile(join(root, "binary.txt"), Buffer.from([0x61, 0x00, 0x62]));
	await writeFile(join(root, "invalid.txt"), Buffer.from([0xff]));
	const skills = [{ name: "demo", directory: root, instructions: "instructions" }];
	assert.deepEqual(createSkillTools().map((tool) => tool.function.name), ["load_skill"]);
	assert.match((await executeSkillTool("load_skill", { name: "demo" }, skills)).toolText, /instructions/);
	assert.match((await executeSkillTool("load_skill", { name: "demo", path: "valid.txt" }, skills)).toolText, /reference/);
	await assert.rejects(executeSkillTool("load_skill", { name: "demo", path: "binary.txt" }, skills), /binary/);
	await assert.rejects(executeSkillTool("load_skill", { name: "demo", path: "invalid.txt" }, skills));
});

test("streaming client rejects a response stopped at the token limit", async () => {
	const response = streamingResponse([{ choices: [{ delta: { content: "partial" }, finish_reason: "length" }] }]);
	await assert.rejects(readStreamingResponse(response), /output token limit/);
	const cutCall = streamingResponse([
		{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "write_file", arguments: "{\"path\":\"a\",\"content\":\"…" } }] }, finish_reason: "length" }] },
		{ choices: [], usage: { prompt_tokens: 100, completion_tokens: 8192 } },
	]);
	await assert.rejects(readStreamingResponse(cutCall), (error) => error.outputLimitExceeded === true && error.completionTokens === 8192 && error.discardedToolNames.join() === "write_file");
});

test("streaming client repairs tool arguments and rejects calls without a name", async () => {
	const repairable = streamingResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "read_file", arguments: "{'path': 'a.txt'," } }] }, finish_reason: "tool_calls" }] }]);
	const { message } = await readStreamingResponse(repairable);
	assert.equal(message.tool_calls[0].function.arguments, JSON.stringify({ path: "a.txt" }));
	assert.ok(message.tool_calls[0].id, "a missing call id is generated");
	const unrepairable = streamingResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "read_file", arguments: "not json" } }] }, finish_reason: "tool_calls" }] }]);
	assert.equal((await readStreamingResponse(unrepairable)).message.tool_calls[0].function.arguments, "not json");
	const nameless = streamingResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]);
	await assert.rejects(readStreamingResponse(nameless), /incomplete tool call/);
});

test("compaction splits long transcripts into bounded requests", () => {
	const chunks = chunkSummaryTranscript([
		{ role: "user", content: "a".repeat(1000) },
		{ role: "assistant", content: "b".repeat(1000) },
	], 300);
	assert.ok(chunks.length > 2);
	assert.ok(chunks.every((chunk) => chunk.length <= 300));
	assert.match(chunks[0], /^\[user\]/);
});

test("approval preview masks authorization headers", () => {
	const preview = approvalPreview({ headers: { Authorization: "Bearer sensitive", Cookie: "session=sensitive" } });
	assert.doesNotMatch(preview, /sensitive/);
	assert.match(preview, /REDACTED/);
});

test("terminal command requires approval in Ask mode", async (t) => {
	const root = await temporaryWorkspace(t);
	const result = await runTerminalCommand({ command: "echo should-not-run" }, {
		terminalMode: "ask",
		terminalCommandShell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
		rootDirectory: root,
		interactiveTerminal: { question: async () => "n" },
		print() {}, uiPrint() {}, uiText: (value) => value,
	});
	assert.match(result, /Permission denied/);
});

test("editor keeps pasted newlines and Ctrl+J inside the current input", () => {
	const terminal = { line: "ab", cursor: 1, prompt() {}, isCompletionEnabled: true };
	const state = { active: false, bulkInputChunk: false, skipNextLineFeed: false };
	const start = { name: "paste-start" };
	assert.equal(handlePastedInput(start, "", terminal, state), true);
	const pastedReturn = { name: "return" };
	assert.equal(handlePastedInput(pastedReturn, "\r", terminal, state), true);
	assert.equal(terminal.line, "a\nb");
	assert.equal(pastedReturn.name, "j");
	const end = { name: "paste-end" };
	handlePastedInput(end, "", terminal, state);
	const ctrlJ = { name: "j", ctrl: true };
	assert.equal(handleControlJInput(ctrlJ, "\n", terminal), true);
	assert.equal(terminal.line, "a\n\nb");
});

test("slash and file autocomplete panels render without closing the app", () => {
	const commands = [{ name: "compact", description: "Compact conversation history manually" }, { name: "exit", description: "Exit MinAgent" }];
	const commandState = buildAutocompleteState("/", 1, [], commands);
	const commandLines = formatAutocompletePanel(commandState, { columns: 80 });
	assert.equal(commandLines.length, AUTOCOMPLETE_PANEL_ROWS);
	assert.match(commandLines.join("\n"), /\/compact/);
	assert.match(commandLines.join("\n"), /\/exit/);
	const fileState = buildAutocompleteState("@", 1, ["src/very-long-😀-filename.mjs"], commands);
	const fileLines = formatAutocompletePanel(fileState, { columns: 20 });
	assert.equal(fileLines.length, AUTOCOMPLETE_PANEL_ROWS);
	assert.ok(terminalTextWidth(fileLines[1]) <= 20);
	assert.equal(truncateTerminalText("😀abc", 3), "😀…");
});

test("arrow keys select slash and file suggestions; Enter replaces the text in place", async () => {
	const commands = [{ name: "compact", description: "Compact" }, { name: "exit", description: "Exit" }];
	for (const scenario of [
		{ inputText: "/", workspaceFiles: [], expected: "/exit", selectedFile: null },
		{ inputText: "@", workspaceFiles: ["README.md", "src/file.mjs"], expected: "src/file.mjs", selectedFile: "src/file.mjs" },
	]) {
		const input = new PassThrough();
		input.isTTY = true;
		input.setRawMode = () => {};
		const output = new PassThrough();
		output.isTTY = true;
		output.columns = 80;
		const terminal = createInterface({ input, output, terminal: true });
		const answer = terminal.question("You › ");
		answer.catch(() => {});
		try {
			input.write(scenario.inputText);
			let state = buildAutocompleteState(terminal.line, terminal.cursor, scenario.workspaceFiles, commands);
			let completed;
			const pasteState = { active: false, bulkInputChunk: false, skipNextLineFeed: false };
			input.prependListener("keypress", (character, key) => {
				if (handlePastedInput(key, character, terminal, pasteState)) return;
				const action = handleAutocompleteKeypress(state, key, terminal);
				if (action?.kind === "complete") {
					completed = action;
					state = null;
				}
			});
			input.write("\u001b[B");
			assert.equal(state.selectedIndex, 1);
			input.write("\u001b[A");
			assert.equal(state.selectedIndex, 0);
			input.write("\u001b[B");
			input.write("\r");
			assert.equal(terminal.line, scenario.expected);
			assert.equal(completed.selectedFile, scenario.selectedFile);
			input.write("\r");
			assert.equal(await answer, scenario.expected);
		} finally {
			terminal.close();
		}
	}
});

test("autocomplete replaces a whole token when the cursor is in its middle", () => {
	const commands = [{ name: "compact", description: "Compact" }];
	const terminal = { line: "/compXYZ", cursor: 5 };
	const state = buildAutocompleteState(terminal.line, terminal.cursor, [], commands);
	const action = handleAutocompleteKeypress(state, { name: "enter", ctrl: false, meta: false }, terminal);
	assert.equal(action.kind, "complete");
	assert.equal(terminal.line, "/compact");
});

test("streaming bubble keeps joined emoji on one line", () => {
	let output = "";
	const stdout = { columns: 12, write: (value) => { output += value; } };
	const rendering = createTerminalRendering({
		stdout, getUseColor: () => false, UI_COLORS: { assistantBackground: [0, 0, 0] },
		uiText: (value) => value, uiPrint: (value) => { output += `${value}\n`; }, print: (value) => { output += `${value}\n`; },
	});
	const bubble = rendering.createStreamingOutput("Test");
	for (const character of "👨‍👩‍👧‍👦X") bubble.write(character);
	bubble.close();
	assert.ok(output.split("\n").some((line) => line.includes("👨‍👩‍👧‍👦X")));
});

test("interrupted streaming bubble is labelled incomplete", () => {
	let output = "";
	const rendering = createTerminalRendering({
		stdout: { columns: 40, write: (value) => { output += value; } },
		getUseColor: () => false, UI_COLORS: { assistantBackground: [0, 0, 0] },
		uiText: (value) => value, uiPrint: (value) => { output += `${value}\n`; }, print: (value) => { output += `${value}\n`; },
	});
	const bubble = rendering.createStreamingOutput("Test");
	bubble.write("partial");
	bubble.close("incomplete");
	assert.match(output, /incomplete/);
});

test("Markdown table keeps escaped pipes in a single cell", () => {
	let output = "";
	const rendering = createTerminalRendering({
		stdout: { columns: 60, write: (value) => { output += value; } },
		getUseColor: () => false, UI_COLORS: { assistantBackground: [0, 0, 0] },
		uiText: (value) => value, uiPrint: (value) => { output += `${value}\n`; }, print: (value) => { output += `${value}\n`; },
	});
	const bubble = rendering.createStreamingOutput("Test");
	bubble.write("| A\\|B | C |\n| --- | --- |\n| x | y |");
	bubble.close();
	assert.match(output, /A\|B/);
});

test("Markdown table columns fit their cells, so short columns such as file names do not wrap", () => {
	let output = "";
	const rendering = createTerminalRendering({
		stdout: { columns: 60, write: (value) => { output += value; } },
		getUseColor: () => false, UI_COLORS: { assistantBackground: [0, 0, 0] },
		uiText: (value) => value, uiPrint: (value) => { output += `${value}\n`; }, print: (value) => { output += `${value}\n`; },
	});
	const bubble = rendering.createStreamingOutput("Test");
	const description = "Streaming Markdown rendering with tables, code blocks, and inline styles";
	// Written one character at a time, as a streamed answer arrives; the stream ends inside the table.
	for (const character of `| File | Purpose |\n|---|---|\n| markdown-terminal.mjs | ${description} |\n| ui.mjs | Colors |`) bubble.write(character);
	bubble.close();
	const rows = output.split("\n").filter((line) => line.includes(" │ ")).map((line) => line.replace(/^│ /, "").split(" │ ")[0].trim());
	assert.deepEqual(rows, ["File", "markdown-terminal.mjs", "", "", "ui.mjs"], "the name stays on one line; only the description wraps");
	assert.match(output, /Streaming Markdown/);
	assert.match(output, /inline styles/);
});

test("Markdown table widths minimize wrapped lines instead of widening a short-text column", () => {
	let output = "";
	const rendering = createTerminalRendering({
		stdout: { columns: 100, write: (value) => { output += value; } },
		getUseColor: () => false, UI_COLORS: { assistantBackground: [0, 0, 0] },
		uiText: (value) => value, uiPrint: (value) => { output += `${value}\n`; }, print: (value) => { output += `${value}\n`; },
	});
	const bubble = rendering.createStreamingOutput("Test");
	bubble.write([
		"| Improvement | Description | Complexity |",
		"|---|---|---|",
		"| Verification | Runs the test command after each turn that changes files and sends failures back to the model | Low: one callback in runAgentTurn |",
		"| Localization | Translates every interface text through a dictionary selected by UI_LANGUAGE | Medium: many scattered strings |",
	].join("\n"));
	bubble.close();
	const tableLines = output.split("\n").filter((line) => line.includes(" │ ") || line.includes("┼"));
	assert.equal(tableLines.length, 6, "header, separator, and two lines per row");
	const [descriptionWidth, complexityWidth] = tableLines[1].replace(/^│ /, "").split("┼").slice(1).map((part) => part.replace(/[^─]/g, "").length);
	assert.ok(descriptionWidth > complexityWidth * 2, `description ${descriptionWidth} should be much wider than complexity ${complexityWidth}`);
});

test("session metrics aggregate requests, failures, attachments, and file tools", () => {
	let clock = 0;
	const metrics = createSessionMetrics({
		now: () => clock,
		cpuUsage: (previous) => previous ? { user: 150_000, system: 50_000 } : { user: 0, system: 0 },
		memoryUsage: () => ({ rss: 1024 * 1024, heapUsed: 512 * 1024 }),
	});
	for (const durationMs of [100, 200, 300, 400]) {
		metrics.recordRequest({ promptTokens: 1000, completionTokens: 50, estimated: durationMs === 400, durationMs });
	}
	metrics.recordRetry(503);
	metrics.recordRetry(429);
	metrics.recordFailedRequest(Object.assign(new Error("HTTP 429"), { status: 429 }));
	metrics.recordFailedRequest(new Error("offline"));
	metrics.recordAttachments({ files: 2, images: 1, bytes: 300 });
	for (const name of ["read_file", "read_file", "write_file", "edit_file", "list_directory"]) metrics.recordToolSuccess(name);
	clock = 1000;
	const snapshot = metrics.snapshot();
	assert.equal(snapshot.requests, 4);
	assert.equal(snapshot.promptTokens, 4000);
	assert.equal(snapshot.completionTokens, 200);
	assert.equal(snapshot.estimatedRequests, 1);
	assert.equal(snapshot.failedRequests, 2);
	assert.equal(snapshot.retries, 2);
	assert.equal(snapshot.rateLimitHits, 2);
	assert.equal(snapshot.averageResponseMs, 250);
	assert.equal(snapshot.p95ResponseMs, 400);
	assert.equal(snapshot.attachmentBytes, 300);
	assert.deepEqual([snapshot.filesRead, snapshot.filesWritten, snapshot.filesEdited], [2, 1, 1]);
	assert.equal(snapshot.cpuPercent, 20);
});

test("search_files finds text recursively and skips generated and binary entries", async (t) => {
	const root = await temporaryWorkspace(t);
	await mkdir(join(root, "src", "nested"), { recursive: true });
	await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
	await writeFile(join(root, "src", "app.mjs"), "const Needle = 1;\nconst other = 2;\n");
	await writeFile(join(root, "src", "nested", "deep.test.mjs"), "needle in a test\r\n");
	await writeFile(join(root, "notes.txt"), "needle in notes\n");
	await writeFile(join(root, "node_modules", "pkg", "index.mjs"), "needle in a dependency\n");
	await writeFile(join(root, "binary.bin"), Buffer.from([110, 101, 101, 100, 108, 101, 0]));
	const access = createWorkspaceAccess(root, "test");

	const all = await access.searchFiles({ pattern: "needle" });
	assert.match(all.toolText, /src\/app\.mjs:1: const Needle = 1;/);
	assert.match(all.toolText, /src\/nested\/deep\.test\.mjs:1: needle in a test$/m);
	assert.match(all.toolText, /notes\.txt:1:/);
	assert.doesNotMatch(all.toolText, /node_modules|binary\.bin:/);
	assert.match(all.toolText, /3 matches in 3 files/);

	assert.doesNotMatch((await access.searchFiles({ pattern: "needle", case_sensitive: true })).toolText, /app\.mjs/);
	const byName = await access.searchFiles({ pattern: "needle", glob: "*.mjs" });
	assert.match(byName.toolText, /2 matches in 2 files/);
	const byPath = await access.searchFiles({ pattern: "needle", glob: "src/**/*.test.mjs" });
	assert.match(byPath.toolText, /1 match in 1 file/);
	assert.match((await access.searchFiles({ pattern: "^const \\w+ = 2", regex: true })).toolText, /app\.mjs:2:/);
	assert.match((await access.searchFiles({ pattern: "needle", limit: 1 })).toolText, /Stopped at 1 matching lines/);
	assert.match((await access.searchFiles({ pattern: "needle", path: "notes.txt" })).toolText, /1 match in 1 file/);
	await assert.rejects(access.searchFiles({ pattern: "(", regex: true }), /Invalid regular expression/);
	await assert.rejects(access.searchFiles({ pattern: "needle", path: ".." }), /outside the current workspace/);
	await assert.rejects(access.searchFiles({ pattern: "" }), /non-empty string/);
});

test("session store saves, lists, resumes, and prunes per workspace", async (t) => {
	const base = await temporaryWorkspace(t);
	let clock = Date.parse("2026-01-01T10:00:00Z");
	const now = () => new Date(clock);
	const store = createSessionStore({ baseDirectory: base, rootDirectory: "C:\\work\\project", now });
	const otherWorkspace = createSessionStore({ baseDirectory: base, rootDirectory: "C:\\work\\other", now });
	assert.deepEqual(await store.list(), []);

	const first = store.create();
	await store.save(first, {
		model: "test-model",
		compactedSummary: "",
		messages: [
			{ role: "system", content: "system prompt is never saved" },
			{ role: "user", content: [{ type: "text", text: "Explain   the\nparser" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
			{ role: "assistant", content: "It tokenizes input." },
		],
	});
	clock += 60_000;
	const second = store.create();
	await store.save(second, { model: "test-model", compactedSummary: "earlier work", messages: [{ role: "user", content: "Second task" }] });

	const sessions = await store.list();
	assert.deepEqual(sessions.map((session) => session.title), ["Second task", "Explain the parser"]);
	assert.deepEqual(await otherWorkspace.list(), []);

	const resumed = await store.load("2", sessions);
	assert.equal(resumed.id, first.id);
	assert.equal(resumed.messages.length, 2);
	assert.equal(resumed.messages[0].content[1].text, "[Image omitted from saved session]");
	assert.equal((await store.load(second.id)).compactedSummary, "earlier work");
	await assert.rejects(store.load("9"), /No saved session matches/);

	for (let index = 0; index < 31; index += 1) {
		clock += 1000;
		await store.save(store.create(), { model: "test-model", compactedSummary: "", messages: [{ role: "user", content: `Task ${index}` }] });
	}
	const pruned = await store.list();
	assert.equal(pruned.length, 30);
	assert.equal(pruned[0].title, "Task 30");
	assert.ok(!pruned.some((session) => session.id === first.id));
});

test("search_files stops a catastrophic regular expression instead of hanging", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "input.txt"), `${"a".repeat(40)}b\n`);
	const access = createWorkspaceAccess(root, "test", -1, { regexTimeoutMs: 300 });
	const started = Date.now();
	await assert.rejects(access.searchFiles({ pattern: "^(a+)+$", regex: true }), /took longer than 300 ms/);
	assert.ok(Date.now() - started < 5000);
	assert.match((await access.searchFiles({ pattern: "a{3}b", regex: true })).toolText, /input\.txt:1:/);
});

test("checkpoints undo a turn's writes, edits, creations, and deletions", async (t) => {
	const root = await temporaryWorkspace(t);
	await writeFile(join(root, "edited.txt"), "original\n");
	await writeFile(join(root, "deleted.bin"), Buffer.from([0, 1, 2, 255]));
	const access = createWorkspaceAccess(root, "test");
	const store = createCheckpointStore({ workspaceAccess: access });
	const change = async (path, action) => {
		const capture = await store.capture(path);
		try {
			await action();
		} finally {
			await store.record(capture);
		}
	};

	store.beginTurn("first turn");
	await change("edited.txt", () => access.editFile({ path: "edited.txt", old_text: "original", new_text: "first" }));
	store.endTurn();
	store.beginTurn("second turn");
	await change("edited.txt", () => access.editFile({ path: "edited.txt", old_text: "first", new_text: "second" }));
	await change("edited.txt", () => access.editFile({ path: "edited.txt", old_text: "second", new_text: "third" }));
	await change("created/new.txt", () => access.writeFile({ path: "created/new.txt", content: "new" }));
	await change("deleted.bin", () => access.deleteFile({ path: "deleted.bin" }));
	await change("missing.txt", () => access.editFile({ path: "missing.txt", old_text: "x", new_text: "y" }).catch(() => {}));
	store.endTurn();
	store.beginTurn("read-only turn");
	store.endTurn();
	assert.equal(store.undoableTurns, 2);

	const second = await store.undo();
	assert.equal(second.label, "second turn");
	assert.deepEqual(second.results.map((result) => [result.path, result.status]), [
		["deleted.bin", "recreated"],
		["created/new.txt", "removed"],
		["edited.txt", "restored"],
	]);
	assert.equal(await readFile(join(root, "edited.txt"), "utf8"), "first\n");
	assert.deepEqual(await readFile(join(root, "deleted.bin")), Buffer.from([0, 1, 2, 255]));
	await assert.rejects(readFile(join(root, "created", "new.txt")), { code: "ENOENT" });

	await writeFile(join(root, "edited.txt"), "changed by the user\n");
	const first = await store.undo();
	assert.deepEqual(first.results.map((result) => result.status), ["skipped"]);
	assert.equal(await readFile(join(root, "edited.txt"), "utf8"), "changed by the user\n");
	assert.equal(await store.undo(), null);
});

test("streaming client requests usage and retries without it when the endpoint rejects stream_options", async () => {
	const requests = [];
	const sse = (events) => new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
	const fetchImplementation = async (url, init) => {
		if (!init?.body) return Response.json({ data: [{ id: "alpha" }, { id: "beta" }] });
		const body = JSON.parse(init.body);
		requests.push(body);
		if (body.stream_options) return new Response("unknown field: stream_options", { status: 400 });
		return sse([
			{ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] },
			{ choices: [], usage: { prompt_tokens: 7, completion_tokens: 1 } },
		]);
	};
	const client = createOpenAiClient({ endpoint: "http://127.0.0.1:1/v1/chat/completions", model: "alpha", tools: [], fetchImplementation });
	const first = await client.complete([{ role: "user", content: "hello" }]);
	assert.equal(first.message.content, "hi");
	assert.equal(first.payload.usage.prompt_tokens, 7);
	assert.deepEqual(requests.map((body) => Boolean(body.stream_options)), [true, false]);
	await client.complete([{ role: "user", content: "again" }]);
	assert.equal(requests.at(-1).stream_options, undefined);
	assert.equal(requests.length, 3);

	assert.equal(modelsEndpoint("http://host:8080/v1/chat/completions"), "http://host:8080/v1/models");
	assert.deepEqual(await client.listModels(), ["alpha", "beta"]);
	client.setModel("beta");
	await client.complete([{ role: "user", content: "switch" }]);
	assert.equal(requests.at(-1).model, "beta");
	assert.throws(() => client.setModel("  "), /model identifier/);
});

test("terminal Ask mode remembers commands allowed for the session", async (t) => {
	const root = await temporaryWorkspace(t);
	const approvedCommands = new Set();
	let questions = 0;
	const options = {
		terminalMode: "ask",
		terminalCommandShell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
		rootDirectory: root,
		interactiveTerminal: { question: async () => { questions += 1; return "a"; } },
		print() {}, uiPrint() {}, uiText: (value) => value,
		approvedCommands,
	};
	assert.match(await runTerminalCommand({ command: "echo remembered" }, options), /remembered/);
	assert.match(await runTerminalCommand({ command: "echo remembered" }, options), /remembered/);
	assert.equal(questions, 1);
	options.interactiveTerminal = { question: async () => { questions += 1; return "n"; } };
	assert.match(await runTerminalCommand({ command: "echo different" }, options), /Permission denied/);
	assert.equal(questions, 2);
});

test("a running terminal command stops when the signal aborts", { timeout: 15_000 }, async (t) => {
	const root = await temporaryWorkspace(t);
	const startedAt = performance.now();
	const result = await runTerminalCommand({ command: 'node -e "setTimeout(() => {}, 30000)"' }, {
		terminalMode: "auto",
		terminalCommandShell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
		rootDirectory: root,
		print() {}, uiPrint() {}, uiText: (value) => value,
		signal: AbortSignal.timeout(500),
	});
	assert.match(result, /Command stopped by the user/);
	assert.ok(performance.now() - startedAt < 10_000);
});

test("commands do not inherit variables that come only from the MinAgent .env", async (t) => {
	const root = await temporaryWorkspace(t);
	process.env.MINAGENT_TEST_OS = "from-os";
	t.after(() => {
		delete process.env.MINAGENT_TEST_OS;
		delete process.env.MINAGENT_TEST_KEY;
	});
	await writeFile(join(root, ".env"), "MINAGENT_TEST_KEY=secret\nMINAGENT_TEST_OS=ignored\n");
	loadEnvFile(join(root, ".env"));
	assert.equal(process.env.MINAGENT_TEST_KEY, "secret");
	const result = await runShellCommand('node -p "[process.env.MINAGENT_TEST_KEY, process.env.MINAGENT_TEST_OS].join()"', { shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh", cwd: root });
	assert.equal(result.output.trim(), ",from-os");
});

test("run_terminal lets a long command finish and keeps the start and end of its output", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-long-output-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(root, "long.mjs"), 'import { writeFileSync } from "node:fs";\nconsole.log("first line");\nfor (let i = 0; i < 20000; i += 1) console.log("línea ñ " + i);\nconsole.log("the error");\nwriteFileSync("finished.txt", "yes");\nprocess.exitCode = 3;\n');
	const options = { terminalMode: "auto", terminalCommandShell: process.platform === "win32" ? "cmd.exe" : "/bin/sh", rootDirectory: root };
	const [text, slow, small] = await Promise.all([
		runTerminalCommand({ command: "node long.mjs" }, options),
		runTerminalCommand({ command: 'node -e "setTimeout(() => {}, 9000)"', timeout_seconds: "1" }, options),
		runTerminalCommand({ command: 'node -p "1 + 1"' }, options),
	]);
	assert.equal(await readFile(join(root, "finished.txt"), "utf8"), "yes");
	assert.match(text, /^first line\nlínea ñ 0\n/);
	assert.match(text, /\nlínea ñ \d+\n\[\.\.\. \d+ bytes left out \.\.\.\]\nlínea ñ \d+\n/);
	assert.match(text, /\nlínea ñ 19999\nthe error\n\[Exit status: 3\]\nThe middle of the output was left out/);
	assert.ok(Buffer.byteLength(text) < 17 * 1024);
	assert.doesNotMatch(text, /\ufffd/);
	assert.match(slow, /stopped after 1 seconds\. .*larger timeout_seconds \(at most 600\)/);
	assert.equal(small, "2\n[Exit status: 0]");
	await assert.rejects(runTerminalCommand({ command: "x", timeout_seconds: "soon" }, options), /timeout_seconds must be/);
	assert.equal(commandOutputText("\u001b[31mred\u001b[0m\r\n10%\r50%\r100%\ndone\r\r\n"), "red\n100%\ndone\n");
});

test("run_terminal explains commands that cmd.exe or the workspace root would silently break", { skip: process.platform !== "win32" }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-cmd-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const questions = [];
	const options = { terminalMode: "ask", terminalCommandShell: "C:\\Windows\\system32\\cmd.exe", rootDirectory: root, workspaceName: "project", print: () => {}, uiPrint: () => {}, uiText: (text) => text, interactiveTerminal: { question: async (text) => { questions.push(text); return "y"; } } };
	await assert.rejects(runTerminalCommand({ command: 'node -e "\nconsole.log(1)\n"' }, options), /only the first line.*was not run/);
	assert.equal(questions.length, 0, "refused before asking");
	assert.match((await runShellCommand("echo one\r\necho two", { shell: "cmd.exe", cwd: root })).startError, /only the first line/);
	const auto = { ...options, terminalMode: "auto" };
	assert.equal(await runTerminalCommand({ command: "echo one\n" }, auto), "one\n[Exit status: 0]");
	assert.match(await runTerminalCommand({ command: "cd project && echo x" }, auto), /already start in the workspace root, project; run it again without cd/);
	assert.doesNotMatch(await runTerminalCommand({ command: "cd other && echo x" }, auto), /already start/);
});

test("the command time limit holds when a background process keeps the output open", { timeout: 20_000 }, async () => {
	const background = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { detached: true, stdio: 'inherit' }).unref(); console.log('started')";
	const startedAt = performance.now();
	const result = await runShellCommand(`node -e "${background}"`, { shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh", timeoutMs: 1500 });
	assert.ok(performance.now() - startedAt < 8000, "returns without waiting for the background process");
	assert.equal(result.timedOut, true);
	assert.equal(result.outputLeftOpen, true);
	assert.match(result.output, /started/);
});

test("interface texts: both languages define the same keys and placeholders", () => {
	const { en, es } = messageCatalog();
	assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort());
	const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
	for (const key of Object.keys(en)) assert.deepEqual(placeholders(es[key]), placeholders(en[key]), key);
	assert.equal(parseUiLanguage(undefined), "en");
	assert.equal(parseUiLanguage(" ES "), "es");
	assert.throws(() => parseUiLanguage("fr"), /UI_LANGUAGE must be en or es/);
	assert.throws(() => setLanguage("fr"), /UI_LANGUAGE/);
});

test("UI_LANGUAGE=es translates panels, tool headers, autocomplete, activity, and bubbles", (t) => {
	setLanguage("es");
	t.after(() => setLanguage("en"));
	assert.equal(currentLanguage(), "es");
	assert.equal(i18nText("command.unknown", { name: "foo" }), "Comando desconocido /foo. Escribe / para ver los comandos.");
	assert.equal(i18nText("missing.key"), "missing.key", "unknown keys show the key instead of nothing");

	let output = "";
	const stdout = { columns: 60, write: (value) => { output += value; } };
	const ui = createUi({ stdout, getUseColor: () => false });
	ui.printStartupPanel([["Modelo", "qwen"], ["Extensiones", "Skills No · MCP No"]]);
	ui.printToolStart("search_files", { pattern: "TODO", path: "src" });
	ui.printUserBubble("hola");
	assert.match(output, /MinAgent · SESIÓN/);
	assert.match(output, /│ Modelo      qwen/, "labels are padded to the longest one");
	assert.match(output, /comandos {2}@ archivos/);
	assert.match(output, /BUSCAR TEXTO\n│ "TODO" en src/);
	assert.match(output, /╭─ PETICIÓN/);

	const panel = formatAutocompletePanel({ kind: "file", totalMatches: 2, selectedIndex: 0, candidates: [{ label: "a.mjs" }, { label: "b.mjs" }] });
	assert.match(panel[0], /ARCHIVOS · 2 coincidencias/);
	assert.match(panel.at(-1), /elegir · Enter completar/);
	assert.equal(describeActivity({ reasoningChars: 30 }), "pensando · ~10 tokens");

	output = "";
	const rendering = createTerminalRendering({
		stdout, getUseColor: () => false, UI_COLORS: { assistantBackground: [0, 0, 0] },
		uiText: (value) => value, uiPrint: (value) => { output += `${value}\n`; }, print: (value) => { output += `${value}\n`; },
	});
	const bubble = rendering.createStreamingOutput("Modelo · qwen");
	bubble.write("```js\nx\n```");
	bubble.close("interrupted");
	assert.match(output, /Código js/);
	assert.match(output, /interrumpido/);
});

test("!command parsing, output note for the model, and secret redaction", async () => {
	assert.equal(parseUserCommand("!git status"), "git status");
	assert.equal(parseUserCommand("  ! npm test  "), "npm test");
	assert.equal(parseUserCommand("!"), null);
	assert.equal(parseUserCommand("hello !x"), null);
	const calls = [];
	const ok = await runUserCommand("git status", {
		shell: "sh", cwd: "/w",
		run: async (command, options) => { calls.push({ command, cwd: options.cwd }); return { exitCode: 0, output: "clean\nAuthorization: Bearer abc.def\n" }; },
	});
	assert.deepEqual(calls, [{ command: "git status", cwd: "/w" }]);
	assert.equal(ok.outcome, "exited with code 0");
	assert.match(ok.note, /^The user ran `git status` in the workspace terminal; it exited with code 0\.\nOutput:\nclean\n/);
	assert.doesNotMatch(ok.note, /abc\.def/);
	const long = await runUserCommand("x", { run: async () => ({ exitCode: 1, output: "a".repeat(USER_COMMAND_NOTE_LIMIT + 10), truncated: false }) });
	assert.match(long.note, /exited with code 1\.\nOutput \(last part\):/);
	assert.equal(long.note.split("\n").at(-1).length, USER_COMMAND_NOTE_LIMIT);
	const stopped = await runUserCommand("x", { run: async () => ({ aborted: true, output: "" }) });
	assert.match(stopped.note, /was stopped by the user\.\nIt printed no output\./);
});

test("input history saves and reloads entries newest first, skipping oversized ones", async (t) => {
	const root = await temporaryWorkspace(t);
	const history = createInputHistory(join(root, "history", "w.json"));
	assert.deepEqual(await history.load(), [], "a missing file is an empty history");
	await history.save(["third", "x".repeat(MAX_HISTORY_ENTRY_CHARS + 1), "line2\rline1", "", 42]);
	assert.deepEqual(await history.load(), ["third", "line2\rline1"]);
	await writeFile(join(root, "history", "w.json"), "not json");
	assert.deepEqual(await history.load(), []);
});
