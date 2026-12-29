import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCommandLine } from "../src/cli.mjs";

const sourceDirectory = fileURLToPath(new URL("../src", import.meta.url));

// Runs a copy of MinAgent, so the test never reads the real .env or writes to the real .minagent/.
// replies: one { text } or { tool, args } per model request.
async function runMinAgent(t, args, { replies = [], input = "", env = {}, files = {} } = {}) {
	const root = await mkdtemp(join(tmpdir(), "minagent-headless-test-"));
	const workspace = join(root, "workspace");
	await mkdir(workspace);
	await cp(sourceDirectory, join(root, "src"), { recursive: true });
	for (const [name, content] of Object.entries(files)) await writeFile(join(workspace, name), content);
	const requests = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		if (!request.url.endsWith("/chat/completions")) {
			response.writeHead(404);
			response.end();
			return;
		}
		requests.push(JSON.parse(body));
		const reply = replies[requests.length - 1] ?? { text: "unexpected request" };
		const delta = reply.tool
			? { tool_calls: [{ index: 0, id: `call-${requests.length}`, function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }
			: { content: reply.text };
		const events = [{ choices: [{ delta, finish_reason: reply.tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } }];
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
	});
	const child = spawn(process.execPath, [join(root, "src", "minagent.mjs"), ...args], {
		cwd: workspace,
		env: {
			...process.env, OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, OPENAI_MODEL: "fake", OPENAI_CONTEXT_WINDOW: "auto",
			TERMINAL_MODE: "ask", EDIT_MODE: "auto", MCP_MODE: "off", SKILLS_MODE: "off", UI_LANGUAGE: "en", VERIFY_COMMAND: "", ...env,
		},
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => { stdout += chunk; });
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	child.stdin.end(input);
	const [exitCode] = await once(child, "close");
	return { exitCode, stdout, stderr, requests, workspace };
}

test("command line: -p needs a request and unknown options are rejected", () => {
	assert.equal(parseCommandLine([]).print, false);
	assert.equal(parseCommandLine(["-p", "fix", "it", "--json"]).request, "fix it");
	assert.equal(parseCommandLine(["-p", "--stdin"]).request, "");
	assert.throws(() => parseCommandLine(["-p"]), /needs a request/);
	assert.throws(() => parseCommandLine(["fix it"]), /need -p/);
	assert.throws(() => parseCommandLine(["--unknown"]), /unknown/i);
});

test("-p runs tools and prints only the answer to stdout", async (t) => {
	const run = await runMinAgent(t, ["-p", "write a.txt", "--stdin"], {
		input: "piped text @a.txt",
		replies: [{ tool: "write_file", args: { path: "a.txt", content: "hello" } }, { text: "Done." }],
	});
	assert.equal(run.exitCode, 0, run.stderr);
	assert.equal(run.stdout, "Done.\n");
	assert.match(run.stderr, /a\.txt/, "progress goes to stderr");
	assert.equal(await readFile(join(run.workspace, "a.txt"), "utf8"), "hello");
	assert.equal(run.requests[0].messages[1].content, "write a.txt\n\npiped text @a.txt");
});

test("-p refuses what needs approval and tells the model", async (t) => {
	const run = await runMinAgent(t, ["-p", "run it", "--json"], {
		replies: [{ tool: "run_terminal", args: { command: "echo ran> ran.txt" } }, { text: "I could not run it." }],
	});
	const result = JSON.parse(run.stdout);
	assert.equal(run.exitCode, 0);
	assert.deepEqual([result.ok, result.answer, result.error, result.promptTokens, result.completionTokens], [true, "I could not run it.", null, 200, 20]);
	assert.match(run.requests[1].messages.at(-1).content, /Cannot request permission outside the interactive terminal/);
	await assert.rejects(readFile(join(run.workspace, "ran.txt")), { code: "ENOENT" });
});

test("-p reports failures with exit code 1, also as JSON", async (t) => {
	const [failedCheck, noModel] = await Promise.all([
		runMinAgent(t, ["-p", "write", "--json"], {
			env: { VERIFY_COMMAND: "exit 3", VERIFY_RETRIES: "0" },
			replies: [{ tool: "write_file", args: { path: "a.txt", content: "x" } }, { text: "Done." }],
		}),
		runMinAgent(t, ["-p", "hello", "--json"], { env: { OPENAI_MODEL: "" } }),
	]);
	assert.equal(failedCheck.exitCode, 1);
	assert.match(JSON.parse(failedCheck.stdout).error, /verification command exited with code 3/);
	assert.equal(noModel.exitCode, 1);
	assert.match(JSON.parse(noModel.stdout).error, /OPENAI_MODEL/);
});
