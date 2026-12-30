import test from "node:test";
import assert from "node:assert/strict";
import { invalidArgumentsError } from "../src/tool-arguments.mjs";
import { BUILTIN_TOOLS, RUN_TERMINAL_TOOL } from "../src/tools.mjs";

const mcpTool = { type: "function", function: { name: "mcp_1_1_x", parameters: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] } } };
const tools = [...BUILTIN_TOOLS, RUN_TERMINAL_TOOL, mcpTool];
const check = (name, args) => invalidArgumentsError(tools, name, args);

test("wrong types, limits, options, and unknown arguments are refused before a tool runs", () => {
	for (const [name, args, expected] of [
		["read_file", { path: 5 }, "path must be a string, not 5"],
		["read_file", { path: null }, "path must be a string, not null"],
		["read_file", { path: "a", offset: 0 }, "offset must be at least 1"],
		["read_file", { path: "a", limit: 1.5 }, "limit must be an integer, not 1.5"],
		["read_file", { path: "a", start_line: 3 }, "start_line is not an argument (available: path, offset, limit, column)"],
		["search_files", { pattern: "a", limit: 501 }, "limit must be at most 500"],
		["search_files", { pattern: "a", regex: "maybe" }, "regex must be a boolean, not string"],
		["find_files", { pattern: "a", type: "link" }, "type must be one of file, directory, any"],
		["edit_file", { path: "a", edits: [{ old_text: "x" }] }, "edits[0].new_text is missing"],
		["edit_file", { path: "a", edits: { old_text: "x", new_text: "y" } }, "edits must be an array, not object"],
		["update_todos", { todos: Array(21).fill({ content: "a", status: "pending" }) }, "todos has 21 items; the limit is 20"],
		["run_terminal", { command: "a", timeout_seconds: 601 }, "timeout_seconds must be at most 600"],
	]) assert.equal(check(name, args), `${name} was not run: ${expected}. Call it again with valid arguments.`);
	assert.match(check("read_file", { offset: 1 }), /missing the required argument path/);
	assert.equal(check("mcp_1_1_x", { count: "many", other: 1 }), null, "MCP servers check their own arguments");
});

test("values with only the wrong JSON type are converted, and unused null arguments are dropped", () => {
	const read = { path: "123", offset: "20", limit: null };
	assert.equal(check("read_file", read), null);
	assert.deepEqual(read, { path: "123", offset: 20 });
	const search = { pattern: "true", regex: "True" };
	assert.equal(check("search_files", search), null);
	assert.deepEqual(search, { pattern: "true", regex: true });
	const edit = { path: "a", edits: '[{"old_text":"1","new_text":""}]' };
	assert.equal(check("edit_file", edit), null);
	assert.deepEqual(edit.edits, [{ old_text: "1", new_text: "" }]);
});
