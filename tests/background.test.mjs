import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackgroundProcesses, MAX_BACKGROUND_PROCESSES } from "../src/background.mjs";
import { runTerminalCommand } from "../src/terminal-command.mjs";

const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
const SERVER = 'import { createServer } from "node:http";\nconst server = createServer((request, response) => { console.log("asked " + request.url); response.end("hello"); });\nserver.listen(0, "127.0.0.1", () => console.log("port " + server.address().port));\n';

async function setup(t, options) {
	const cwd = await mkdtemp(join(tmpdir(), "minagent-background-"));
	const processes = createBackgroundProcesses(options);
	t.after(async () => {
		await processes.stopAll();
		await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
	});
	const start = (command, extra = {}) => processes.start(command, { shell, cwd, ...extra });
	return { cwd, processes, start };
}

test("a background server answers, reports only new output, and stops", async (t) => {
	const { cwd, processes, start } = await setup(t);
	await writeFile(join(cwd, "server.mjs"), SERVER);
	const started = await start("node server.mjs");
	assert.match(started, /^Process p1 is running \(\d+ s\)\.\nNew output:\nport \d+\nUse check_process with id "p1"/);
	const port = started.match(/port (\d+)/)[1];
	assert.equal(await (await fetch("http://127.0.0.1:" + port + "/x", { headers: { connection: "close" } })).text(), "hello");
	const checked = await processes.check({ id: "p1", wait_seconds: "0.3" });
	assert.match(checked, /New output:\nasked \/x$/);
	assert.match(await processes.check({ id: "p1" }), /No new output\.$/);
	assert.deepEqual(processes.running, [{ id: "p1", command: "node server.mjs" }]);
	assert.match(await processes.check({ id: "p1", stop: true }), /^Process p1 was stopped after/);
	await assert.rejects(fetch("http://127.0.0.1:" + port), "the server is gone, not only its shell");
	assert.match(await processes.check(), /^Process p1 was stopped after [\d.]+ s: node server\.mjs$/);
	assert.deepEqual(processes.running, []);
});

test("a background process that ends is reported with its exit code and the end of a long output", async (t) => {
	const { cwd, processes, start } = await setup(t);
	await writeFile(join(cwd, "fails.mjs"), 'for (let i = 0; i < 9000; i += 1) console.log("row " + i);\nconsole.log("the reason");\nprocess.exitCode = 7;\n');
	const [failed, waited] = await Promise.all([
		start("node fails.mjs"),
		start('node -e "setTimeout(() => console.log(1 + 1), 2600)"').then(() => processes.check({ id: "p2", wait_seconds: 30 })),
	]);
	assert.match(failed, /^Process p1 exited with code 7 after [\d.]+ s\.\nNew output:\nrow 0\n[\s\S]*bytes left out[\s\S]*\nthe reason\nThe middle/);
	assert.ok(failed.length < 17 * 1024);
	assert.match(waited, /^Process p2 exited with code 0 after [\d.]+ s\.\nNew output:\n2$/, "waiting ends with the process");
	await assert.rejects(processes.check({ id: "p9" }), /no process "p9"\. Known processes: p1, p2/);
	await assert.rejects(processes.check({ id: "p1", wait_seconds: "soon" }), /wait_seconds must be/);
});

test("waiting stops with the signal, the process does not, and there is a limit", async (t) => {
	const { processes, start } = await setup(t, { startWaitMs: 0 });
	assert.equal(await processes.check({}), "There are no background processes.");
	await start('node -e "setTimeout(() => {}, 60000)"');
	const startedAt = performance.now();
	assert.match(await processes.check({ id: "p1", wait_seconds: 30 }, { signal: AbortSignal.timeout(100) }), /p1 is running/);
	assert.ok(performance.now() - startedAt < 5000);
	await Promise.all(Array.from({ length: MAX_BACKGROUND_PROCESSES - 1 }, () => start('node -e "setTimeout(() => {}, 60000)"')));
	await assert.rejects(start("echo x"), /already 8 background processes/);
	assert.equal(await processes.stopAll(), MAX_BACKGROUND_PROCESSES);
	assert.deepEqual(processes.running, []);
});

test("background commands need their own approval", async (t) => {
	const { cwd } = await setup(t);
	const questions = [];
	const shown = [];
	const options = {
		terminalMode: "ask", terminalCommandShell: shell, rootDirectory: cwd, approvedCommands: new Set(["node server.mjs"]),
		print: () => {}, uiPrint: (text) => shown.push(text), uiText: (text) => text, startBackground: async (command) => "started " + command,
		interactiveTerminal: { question: async (text) => { questions.push(text); return questions.length === 1 ? "n" : "a"; } },
	};
	const args = { command: "node server.mjs", background: true };
	assert.match(await runTerminalCommand(args, options), /Permission denied/);
	assert.ok(shown.some((text) => /background/.test(text)));
	assert.equal(await runTerminalCommand(args, options), "started node server.mjs");
	assert.equal(await runTerminalCommand(args, options), "started node server.mjs");
	assert.equal(questions.length, 2, "always covers the later one");
	await assert.rejects(runTerminalCommand(args, { ...options, terminalMode: "off" }), /disabled/);
	await assert.rejects(access(join(cwd, "server.mjs")));
});
