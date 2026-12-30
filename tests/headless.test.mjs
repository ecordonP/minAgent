import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCommandLine } from "../src/cli.mjs";
import { outsideReference } from "../src/command-scope.mjs";
import { createSandbox } from "../src/sandbox.mjs";
import { goalClaim, runPersistentGoal } from "../src/persistent.mjs";

const sourceDirectory = fileURLToPath(new URL("../src", import.meta.url));

// Runs a copy of MinAgent, so the test never reads the real .env or writes to the real .minagent/.
// replies: one { text } or { tool, args } per model request, with finish for another finish_reason; or a function that
// gets the request body and returns one. typed: lines entered one by one in a pretend terminal. whileAnswering(send, number):
// types during a request, before its reply.
async function runMinAgent(t, args, { replies = [], input = "", typed = [], env = {}, files = {}, setup = () => {}, whileAnswering, models } = {}) {
	const root = await mkdtemp(join(tmpdir(), "minagent-headless-test-"));
	const workspace = join(root, "workspace");
	await mkdir(workspace);
	await cp(sourceDirectory, join(root, "src"), { recursive: true });
	for (const [name, content] of Object.entries(files)) await writeFile(join(workspace, name), content);
	setup(workspace);
	const requests = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		if (models && request.url.endsWith("/models")) {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
			return;
		}
		if (!request.url.endsWith("/chat/completions")) {
			response.writeHead(404);
			response.end();
			return;
		}
		requests.push(JSON.parse(body));
		const reply = (typeof replies === "function" ? replies(requests.at(-1)) : replies[requests.length - 1]) ?? { text: "unexpected request" };
		await whileAnswering?.(async (keys) => {
			child.stdin.write(keys);
			await new Promise((resolve) => setTimeout(resolve, keys === "\u001b" ? 700 : 60)); // Esc waits for the rest of a sequence
		}, requests.length);
		const delta = reply.tool
			? { tool_calls: [{ index: 0, id: `call-${requests.length}`, function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }
			: { content: reply.text };
		const events = [{ choices: [{ delta, finish_reason: reply.finish ?? (reply.tool ? "tool_calls" : "stop") }], usage: { prompt_tokens: reply.promptTokens ?? 100, completion_tokens: 10 } }];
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
	const terminal = "process.stdin.isTTY = process.stdout.isTTY = true; process.stdin.setRawMode = () => process.stdin; process.stdout.columns = 100; process.stdout.rows = 40;";
	const child = spawn(process.execPath, [...(typed.length > 0 ? ["--import", `data:text/javascript,${encodeURIComponent(terminal)}`] : []), join(root, "src", "minagent.mjs"), ...args], {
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
	const closed = once(child, "close");
	for (const line of typed) {
		// The app is ready for the next line when it has printed something and then stayed quiet.
		for (let seen = -1; seen !== stdout.length || stdout.length === 0;) {
			seen = stdout.length;
			await new Promise((resolve) => setTimeout(resolve, 400));
		}
		// Several keys, such as an arrow, are sent one by one.
		for (const key of [line].flat()) {
			child.stdin.write(key);
			if (Array.isArray(line)) await new Promise((resolve) => setTimeout(resolve, key === "\u001b" ? 700 : 60));
		}
		if (line.at(-1) === "\u001b") continue;
		await new Promise((resolve) => setTimeout(resolve, 50));
		child.stdin.write("\r");
	}
	// With whileAnswering, the test itself types /exit.
	if (!whileAnswering) child.stdin.end(input);
	const [exitCode] = await closed;
	return { exitCode, stdout, stderr, requests, workspace };
}

const noSandbox = await createSandbox({ mode: "on", rootDirectory: tmpdir() }).then(() => false, () => "No sandbox on this host");

test("open_local_servers opens the ports only when the user says yes, also in YOLO", { skip: noSandbox }, async (t) => {
	const local = createServer((_request, response) => response.end("from the host")).listen(0, "127.0.0.1");
	await once(local, "listening");
	t.after(() => local.close());
	const { port } = local.address();
	const ask = { tool: "open_local_servers", args: { ports: [port] } };
	const fetchPage = { tool: "run_terminal", args: { command: `python3 -c "import urllib.request as u; print(u.urlopen('http://localhost:${port}/').read().decode())" 2>&1 | tail -1` } };
	const { exitCode, stdout, requests } = await runMinAgent(t, [], {
		env: { TERMINAL_SANDBOX: "on" },
		typed: ["/mode yolo", "test it", "n", "again", "y", "/exit"],
		replies: [fetchPage, ask, fetchPage, ask, fetchPage, { text: "done" }],
	});
	assert.equal(exitCode, 0, stdout);
	const results = requests.at(-1).messages.filter((message) => message.role === "tool").map((message) => message.content);
	assert.equal(results.length, 5, stdout);
	assert.match(results[0], /refused[\s\S]*call open_local_servers/);
	assert.match(results[1], /^Permission denied by the user/);
	assert.match(results[2], /refused/, "still closed after a no");
	assert.match(results[3], new RegExp(`^Open to your commands on 127\\.0\\.0\\.1: ports ${port}\\.`));
	assert.match(results[4], /from the host/);
	assert.match(requests.at(-1).messages[0].content, new RegExp(`except the user's own servers on 127\\.0\\.0\\.1, ports ${port}`));
});

test("/explore asks for subagents in one request, or in every message until it is turned off", async (t) => {
	const typed = ["/explore who saves?", "plain", "/explore on", "always", "/mode persistent", "/explore a goal", "/mode build", "/explore off", "plain again", "/exit"];
	const { exitCode, stdout, requests } = await runMinAgent(t, [], { typed, replies: [{ text: "one" }, { text: "two" }, { text: "three" }, { text: "GOAL BLOCKED: x" }, { text: "five" }] });
	assert.equal(exitCode, 0, stdout);
	const sent = requests.map((request) => request.messages.at(-1).content);
	assert.equal(sent.length, 5, stdout);
	assert.match(sent[0], /^who saves\?\n\n\[MinAgent note: The user turned on subagents\. First call explore/);
	assert.equal(sent[1], "plain");
	assert.deepEqual(requests.map((request) => request.tools.some((tool) => tool.function.name === "explore")), [true, false, true, true, false]);
	assert.match(sent[2], /^always\n\n\[MinAgent note: The user turned on subagents\. If this request needs/);
	assert.match(sent[3], /^a goal\n\n\[MinAgent note: .* First call explore[\s\S]*Persistent mode is on/);
	assert.match(sent[4], /plain again$/);
	assert.match(stdout, /Subagents.*on ·/);
	assert.match(stdout, /Subagents.*off ·/);
});

test("command line: -p needs a request and unknown options are rejected", () => {
	assert.equal(parseCommandLine([]).print, false);
	assert.equal(parseCommandLine(["-p", "fix", "it", "--json"]).request, "fix it");
	assert.equal(parseCommandLine(["-p", "--stdin"]).request, "");
	assert.throws(() => parseCommandLine(["-p"]), /needs a request/);
	assert.throws(() => parseCommandLine(["fix it"]), /need -p/);
	assert.throws(() => parseCommandLine(["--unknown"]), /unknown/i);
	assert.throws(() => parseCommandLine(["-p", "x", "--plan", "--yolo"]), /cannot be combined/);
	assert.throws(() => parseCommandLine(["--persistent"]), /need -p/);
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

test("commands that refer to a place outside the directory are recognized", () => {
	const windowsRoot = "C:\\Work\\My App";
	const inside = ["npm test", "git diff main..HEAD", "git log HEAD~1", "dir /s /b", "msbuild /p:Configuration=Release", "type src\\a.txt > out.txt 2>nul", "curl https://example.com/a", 'type "C:\\Work\\My App\\a.txt"', "cd c:/work/my app && dir", "findstr foo$ a.txt", "node -e \"console.log(1)\"",
		"node -e \"import('./a.mjs').then((m) => { // Basic units\n console.log(`${m.x}`, { a: 1, b: 2 }, 'x'.replace(/ab/g, '')) })\"", "node --input-type=module -e \"fetch('http://127.0.0.1:1/code')\"", "node -p \"require('C:\\\\Work\\\\My App\\\\a.json')\"", "python -c \"print({ 'c': 1 })\""];
	for (const command of inside) assert.equal(outsideReference(command, windowsRoot, "win32"), null, command);
	const outside = ["del C:\\Users\\x", 'type "C:\\Work\\My App2\\a.txt"', "type C:\\Work\\My App\\..\\b.txt", "cd..", "cd ..\\other", "cd\\", "dir \\", "type \\\\server\\share\\a", "D:", "rd /s /q D:", "copy a.txt D:b.txt", "del C^:\\x", 'del C":"\\x', "del %USERPROFILE%\\x", "echo !HOME!", "powershell -c rm $env:TEMP", "powershell ls ~", "ls /c/Users", "start file:///x", "echo x >C:\\x",
		"node -e \"fs.rmSync('C:\\\\Users')\"", "node -e \"fs.rmSync('../x')\"", "node -e \"fs.readFileSync(os.homedir() + '/x')\"", "node -e \"console.log(process.env.KEY)\"", "node -e \"f('/c/Users')\"", "node -e \"f('\\\\\\\\server\\\\share')\"", "node -e \"f('%USERPROFILE%')\"",
		"node -e \"1\" & del D:", "node -e \"a \\\" & type \\secret.txt \\\"\"", "powershell -c \"rm $HOME\"", "node a.mjs D:"];
	for (const command of outside) assert.notEqual(outsideReference(command, windowsRoot, "win32"), null, command);
	for (const command of ["npm test > /dev/null 2>&1", "ls -la src/a", "cat /work/app/a.txt", "awk '{print $1}' a", "node -e 'f(`${x}`) // /x'"]) assert.equal(outsideReference(command, "/work/app", "linux"), null, command);
	for (const command of ["cat /etc/passwd", "cat /work/app2/a", "cat ../a", "rm -rf ~", "rm -rf $HOME", "echo ${HOME}", "cat '/etc'/passwd", "cat \\/etc/passwd", "ls /", "x=/etc", "node -e 'f(\"/etc/passwd\")'", "node -e \"f('$HOME')\"", "node -e 'f()'; cat /etc/passwd", "bash -c 'rm -rf $HOME'"]) assert.notEqual(outsideReference(command, "/work/app", "linux"), null, command);
	assert.equal(outsideReference("type a & del C:\\Users\\x", windowsRoot, "win32"), "C:\\Users\\x");
});

test("--yolo covers only the working directory, and not TERMINAL_MODE=off", async (t) => {
	const outside = join(await mkdtemp(join(tmpdir(), "minagent-outside-test-")), "outside.txt");
	t.after(() => rm(join(outside, ".."), { recursive: true, force: true }));
	await writeFile(outside, "outside text");
	const replies = [{ tool: "run_terminal", args: { command: "echo ran> ran.txt" } }, { tool: "read_file", args: { path: outside } }, { tool: "write_file", args: { path: "b.txt", content: "b" } }, { tool: "run_terminal", args: { command: `echo x> "${outside}"` } }, { text: "Done." }];
	const [yolo, off] = await Promise.all([
		runMinAgent(t, ["-p", "go", "--yolo"], { replies, env: { EDIT_MODE: "ask", TERMINAL_MODE: "auto" } }),
		runMinAgent(t, ["-p", "go", "--yolo"], { replies, env: { TERMINAL_MODE: "off" } }),
	]);
	assert.equal(yolo.exitCode, 0, yolo.stderr);
	assert.match(await readFile(join(yolo.workspace, "ran.txt"), "utf8"), /ran/);
	assert.match(yolo.requests[2].messages.at(-1).content, /Cannot request outside file approval/);
	assert.match(yolo.requests[4].messages.at(-1).content, /Cannot request permission outside the interactive terminal/);
	assert.equal(await readFile(outside, "utf8"), "outside text");
	assert.equal(await readFile(join(yolo.workspace, "b.txt"), "utf8"), "b");
	assert.ok(!off.requests[0].tools.some((tool) => tool.function.name === "run_terminal"));
	await assert.rejects(readFile(join(off.workspace, "ran.txt")), { code: "ENOENT" });
});

test("automatic compaction keeps the request word for word and uses a summary cut at its limit", async (t) => {
	const bigFile = (name) => Array.from({ length: 300 }, (_, index) => `${name} line ${index} ${"text ".repeat(16)}`).join("\n");
	const request = "Read every file.\nThe answer must end with código-731.";
	let reads = 0;
	const { exitCode, stdout, stderr, requests } = await runMinAgent(t, ["-p", request], {
		env: { OPENAI_CONTEXT_WINDOW: "24000", OPENAI_THINKING: "on" },
		files: Object.fromEntries(["a", "b", "c", "d"].map((name) => [`${name}.txt`, bigFile(name)])),
		replies(body) {
			if (!body.tools) return { text: `## Goal\n${"The files a and b were read.\n".repeat(25)}This line is cu`, finish: "length" };
			reads += 1;
			const promptTokens = Math.ceil(JSON.stringify(body).length / 3);
			return reads <= 4 ? { promptTokens, tool: "read_file", args: { path: `${"abcd"[reads - 1]}.txt` } } : { text: "Done." };
		},
	});
	assert.equal(exitCode, 0, stderr);
	assert.equal(stdout.trim(), "Done.");
	const summaries = requests.filter((body) => !body.tools);
	assert.ok(summaries.length >= 2, "the pinned request must survive more than one compaction");
	assert.ok(summaries.every((body) => body.chat_template_kwargs.enable_thinking === false));
	assert.ok(requests.at(-1).chat_template_kwargs.enable_thinking);
	const system = requests.at(-1).messages[0].content;
	assert.ok(system.includes(`<request order="first">\n${request}\n</request>`), system.slice(-3000));
	assert.equal(system.split("<original-requests>").length, 2);
	assert.match(system, /The summary was cut off here/);
	assert.doesNotMatch(system, /This line is cu/);
	assert.match(stderr, /its complete lines are kept/);
});

test("--persistent continues until the goal is confirmed", async (t) => {
	const run = await runMinAgent(t, ["-p", "create a.txt", "--persistent", "--json"], {
		replies: [
			{ text: "I will start." },
			{ tool: "write_file", args: { path: "a.txt", content: "x" } },
			{ text: "Written.\n\n**GOAL COMPLETED**" },
			{ tool: "list_directory", args: {} },
			{ text: "Checked.\nGOAL COMPLETED" },
		],
	});
	assert.equal(run.exitCode, 0, run.stderr);
	assert.equal(run.requests.length, 5);
	assert.match(run.requests[0].messages.at(-1).content, /^create a\.txt\n\n\[MinAgent note: Persistent mode is on/);
	assert.match(run.requests[1].messages.at(-1).content, /not finished yet.*Goal: create a\.txt$/s);
	assert.match(run.requests[3].messages.at(-1).content, /Before finishing, check with tools/);
	assert.match(JSON.parse(run.stdout).answer, /^Checked\./);
});

test("a persistent goal ends when blocked, stalled, out of turns, denied, or stopped", async () => {
	assert.deepEqual(goalClaim("text\nGOAL BLOCKED: need a key"), { status: "blocked", reason: "need a key" });
	assert.equal(goalClaim("The note says GOAL COMPLETED when done.\nNot yet."), null);
	const run = (turns, options = {}) => {
		const notes = [];
		return runPersistentGoal({ goal: "g", runTurn: async (note) => { notes.push(note); return { toolCalls: 1, verificationFailed: false, ...turns[Math.min(notes.length, turns.length) - 1] }; }, ...options })
			.then(({ status, turns: count }) => [status, count, notes]);
	};
	assert.deepEqual((await run([{ answer: "GOAL BLOCKED: x" }])).slice(0, 2), ["blocked", 1]);
	assert.deepEqual((await run([{ answer: "hm", toolCalls: 0 }])).slice(0, 2), ["stalled", 3]);
	assert.deepEqual((await run([{ answer: "hm" }], { maxTurns: 5 })).slice(0, 2), ["limit", 5]);
	assert.deepEqual((await run([{ answer: "" }])).slice(0, 2), ["paused", 1]);
	assert.deepEqual((await run([{ answer: "hm" }], { signal: AbortSignal.abort() })).slice(0, 2), ["stopped", 1]);
	const [status, count, notes] = await run([{ answer: "GOAL COMPLETED", verificationFailed: true }, { answer: "GOAL COMPLETED" }, { answer: "wait" }, { answer: "GOAL COMPLETED" }]);
	assert.deepEqual([status, count], ["completed", 5], "a failed check or a withdrawn claim needs a new confirmation");
	assert.match(notes[1], /verification command still fails/);
});

test("-p --worktree leaves the project alone and returns a patch that applies", async (t) => {
	const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString();
	const replies = [{ tool: "read_file", args: { path: "a.txt" } }, { tool: "write_file", args: { path: "a.txt", content: "changed\n" } }, { text: "Done." }];
	const gitOnlyPath = process.platform === "win32" ? dirname(execFileSync("where.exe", ["git"]).toString().split(/\r?\n/)[0]) : "/nonexistent";
	const setup = (workspace) => {
		git(workspace, "init", "-q");
		git(workspace, "add", "-A");
		git(workspace, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "first");
	};
	const [run, unchanged, noSandbox, noRepository] = await Promise.all([
		runMinAgent(t, ["-p", "go", "--worktree", "--json"], { files: { "a.txt": "original\n" }, setup, replies }),
		runMinAgent(t, ["-p", "go", "--worktree", "--json"], { files: { "a.txt": "original\n" }, setup, replies: [{ text: "Nothing to do." }] }),
		// ComSpec and git stay reachable, but neither wsl.exe nor python3.
		runMinAgent(t, ["-p", "go", "--worktree"], { files: { "a.txt": "original\n" }, setup, env: { TERMINAL_SANDBOX: "on", PATH: gitOnlyPath, Path: gitOnlyPath } }),
		runMinAgent(t, ["-p", "go", "--worktree", "--json"], { env: { GIT_CEILING_DIRECTORIES: tmpdir() } }),
	]);
	assert.equal(run.exitCode, 0, run.stderr);
	assert.equal(await readFile(join(run.workspace, "a.txt"), "utf8"), "original\n");
	const { worktree } = JSON.parse(run.stdout);
	assert.deepEqual(worktree.files, ["a.txt"]);
	git(run.workspace, "apply", worktree.patch);
	assert.equal((await readFile(join(run.workspace, "a.txt"), "utf8")).trimEnd(), "changed");
	assert.deepEqual(JSON.parse(unchanged.stdout).worktree, { files: [] });
	assert.equal(git(unchanged.workspace, "worktree", "list").trim().split("\n").length, 1, "an unused copy is removed");
	assert.equal(noSandbox.exitCode, 1);
	// Elsewhere git and python3 share a folder, so the run already stops for lack of git.
	if (process.platform === "win32") assert.match(noSandbox.stderr, /TERMINAL_SANDBOX could not start/);
	assert.equal(noSandbox.requests.length, 0);
	assert.equal(git(noSandbox.workspace, "worktree", "list").trim().split("\n").length, 1);
	assert.equal(noRepository.exitCode, 1);
	assert.match(JSON.parse(noRepository.stdout).error, /needs a Git repository/);
	await assert.rejects(access(join(noRepository.workspace, "..", ".minagent", "worktrees")), { code: "ENOENT" });
});

test("messages written while the model works are queued, and never answer a question that appears meanwhile", async (t) => {
	const question = (body) => body.messages.filter((message) => message.role === "user").at(-1).content;
	const result = await runMinAgent(t, [], {
		typed: ["start"],
		replies: [{ text: "first answer" }, { tool: "run_terminal", args: { command: "echo ran > ran.txt" } }, { text: "second answer" }, { text: "third answer" }],
		async whileAnswering(send, number) {
			if (number === 1) {
				for (const key of ["o", "n", "e", "\r", "x", "\u001b", "t", "w", "o", "\r"]) await send(key);
			}
			if (number === 4) for (const key of [..."/exit", "\r"]) await send(key);
			// The draft is open when the approval question comes, so "y" and Enter belong to the draft.
			if (number === 2) {
				await send("y");
				setTimeout(() => { void send("\r").then(() => send("n")).then(() => send("\r")); }, 700);
			}
		},
	});
	assert.equal(result.exitCode, 0, result.stderr);
	assert.deepEqual(result.requests.map(question), ["start", "one", "two", "y"], result.stdout);
	assert.match(result.requests[2].messages.filter((message) => message.role === "tool").at(-1).content, /^Permission denied by the user/);
	await assert.rejects(readFile(join(result.workspace, "ran.txt")), /ENOENT/);
});

test("/model opens a list: the arrows and Enter choose, Esc keeps the current model", async (t) => {
	const { exitCode, stdout, stderr, requests } = await runMinAgent(t, [], {
		models: ["fake", "second", "third"],
		typed: ["/model ", ["\u001b[B", "x", "\u001b[B"], "one", "/model ", ["\u001b[A", "\u001b"], "two", "/exit"],
		replies: [{ text: "a" }, { text: "b" }],
	});
	assert.equal(exitCode, 0, stderr);
	assert.deepEqual(requests.map((request) => [request.model, request.messages.at(-1).content]), [["third", "one"], ["third", "two"]], stdout);
	assert.match(stdout, /The model stays the same/);
	assert.match(stdout, /\u001b\[1;39r/, "the last row is kept for the status bar");
	assert.ok(stdout.lastIndexOf("\u001b[r") > stdout.lastIndexOf("\u001b[1;39r"), "the whole screen scrolls again after exit");
});
