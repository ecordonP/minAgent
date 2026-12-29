import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSandboxMode } from "../src/config.mjs";
import { createBackgroundProcesses } from "../src/background.mjs";
import { createSandbox } from "../src/sandbox.mjs";
import { buildBaseSystemPrompt } from "../src/system-prompt.mjs";
import { runTerminalCommand } from "../src/terminal-command.mjs";
import { runVerification } from "../src/verification.mjs";

const probe = await createSandbox({ mode: "on", rootDirectory: tmpdir() }).catch((error) => error);
const skip = probe instanceof Error ? `No sandbox on this host: ${probe.message.slice(0, 300)}` : false;

async function createProject(t, mode = "on") {
	const base = await mkdtemp(join(tmpdir(), "minagent-sandbox-test-"));
	t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5 }));
	const root = join(base, "my project, ñ");
	await mkdir(join(root, "sub", "deep"), { recursive: true });
	await mkdir(join(base, "outside"));
	await writeFile(join(base, "outside", "secret.txt"), "SECRET");
	for (const name of ["a.txt", "b.txt", "sub/deep/c.txt"]) await writeFile(join(root, name), "original\n");
	execFileSync("git", ["init", "-q"], { cwd: root });
	const sandbox = await createSandbox({ mode, rootDirectory: root });
	const run = (command, extra = {}) => runTerminalCommand({ command, ...extra }, { terminalMode: "auto", rootDirectory: root, sandbox });
	return { base, root, sandbox, run };
}

const missing = (path) => assert.rejects(access(path), { code: "ENOENT" });

test("sandboxed commands change the workspace and nothing else", { skip }, async (t) => {
	const { base, root, sandbox, run } = await createProject(t);
	const output = await run("printf '%s|' \"a b\" 'c\"d' \"$HOME\" 'ñ\\'; echo more >> a.txt; rm b.txt; rm -r sub/deep; mkdir -p sub/deep 'x/ñ y'; echo new > 'x/ñ y/n.txt'; exit 3");
	assert.equal(output, 'Exit code: 3\na b|c"d|/tmp|ñ\\|');
	assert.equal(await readFile(join(root, "a.txt"), "utf8"), "original\nmore\n");
	assert.equal(await readFile(join(root, "x", "ñ y", "n.txt"), "utf8"), "new\n");
	await missing(join(root, "b.txt"));
	await missing(join(root, "sub", "deep", "c.txt"));

	const outside = await run(`cat ../outside/secret.txt; echo x > ../evil.txt; ls /home /mnt/c/Windows; timeout 2 bash -c 'echo > /dev/tcp/1.1.1.1/443'; echo end`);
	assert.doesNotMatch(outside, /SECRET|System32/);
	assert.match(outside, /Network is unreachable[\s\S]*end$/);
	await missing(join(base, "evil.txt"));
	assert.equal((await runVerification("test -f a.txt && ! test -e /home", { cwd: root, sandbox })).ok, true);
});

test("the sandbox protects .git and links from every name that reaches them", { skip }, async (t) => {
	const { base, root, run } = await createProject(t);
	const config = await readFile(join(root, ".git", "config"), "utf8");
	await link(join(base, "outside", "secret.txt"), join(root, "hard.txt"));
	await symlink(join(base, "outside"), join(root, "junction"), "junction");
	const git = await run("echo H > .git/config; echo H > .GIT/config; echo H > GIT~1/config; mkdir -p .git/hooks; echo H > .git/hooks/pre-commit; mkdir -p new/.Git; echo H > new/.Git/config");
	assert.match(git, /Changes inside \.git were not kept/);
	await run("rm -rf .git .GIT; mkdir .GiT; echo H > .GiT/config");
	assert.equal(await readFile(join(root, ".git", "config"), "utf8"), config);
	await missing(join(root, ".git", "hooks", "pre-commit"));
	await missing(join(root, "new", ".git"));

	const links = await run("echo H > hard.txt; rm junction; mkdir junction; echo H > junction/w.txt; ln -s ../outside out");
	assert.match(links, /Not copied to the workspace: junction: links are not changed/);
	assert.match(links, /Not copied to the workspace: out: links and special files/);
	assert.equal(await readFile(join(base, "outside", "secret.txt"), "utf8"), "SECRET");
	assert.equal(await readFile(join(root, "hard.txt"), "utf8"), "H\n");
	await missing(join(base, "outside", "w.txt"));
	await missing(join(root, "out"));
});

test("sandboxed commands reach a background server, which still has no other access", { skip }, async (t) => {
	const { root, sandbox, run } = await createProject(t);
	if (!sandbox.programs.includes("python3")) return t.skip("needs python3 in the sandbox");
	const processes = createBackgroundProcesses();
	t.after(async () => {
		await processes.stopAll();
		sandbox.close();
	});
	const started = await processes.start("echo partial > partial.txt; exec python3 -m http.server 8123 --bind 127.0.0.1", { cwd: root, sandbox });
	assert.match(started, /^Process p1 is running/);
	await writeFile(join(root, "a.txt"), "edited later\n");
	const output = await run("python3 -c \"import urllib.request as u; print(u.urlopen('http://127.0.0.1:8123/a.txt').read().decode())\"; id -u; cat ../outside/secret.txt; timeout 2 bash -c 'echo > /dev/tcp/1.1.1.1/443'; echo kept > kept.txt");
	assert.match(output, /edited later/);
	assert.match(output, /\n[1-9]\d*\n/, "not root");
	assert.match(output, /Network is unreachable/);
	assert.doesNotMatch(output, /SECRET/);
	assert.equal(await readFile(join(root, "kept.txt"), "utf8"), "kept\n");
	assert.match(await processes.check({ id: "p1", stop: true }), /was stopped[\s\S]*file changes were discarded/);
	await missing(join(root, "partial.txt"));
});

test("a sandboxed command that is stopped leaves no changes", { skip }, async (t) => {
	const { root, run } = await createProject(t);
	const output = await run("echo partial > partial.txt; sleep 30", { timeout_seconds: 2 });
	assert.match(output, /stopped after 2 seconds[\s\S]*file changes were discarded/);
	await missing(join(root, "partial.txt"));
});

test("a sandbox that does not work is an error, never a fallback", async () => {
	const failing = async () => ({ exitCode: 1, output: "bwrap: not found" });
	await assert.rejects(createSandbox({ mode: "on", rootDirectory: tmpdir(), platform: "win32", run: failing }), /could not start.*WSL 2 with bubblewrap.*bwrap: not found/);
	await assert.rejects(createSandbox({ mode: "on", rootDirectory: tmpdir(), platform: "darwin" }), /only on Windows \(with WSL\) and Linux/);
	const sandbox = await createSandbox({ mode: "on", rootDirectory: tmpdir(), platform: "win32", run: async () => ({ exitCode: 0, output: "wsl: notice\n/usr/bin/git\nsandbox-ready\n" }) });
	assert.deepEqual(sandbox.programs, ["git"]);
	const prompt = buildBaseSystemPrompt({ workspaceName: "w", workspaceListLimit: 0, terminalMode: "auto", terminalCommandShell: "cmd.exe", skillPromptContext: "", mcpConnections: { toolDefinitions: [], serverGuidance: [] }, sandbox }).at(-1).content;
	assert.match(prompt, /bash in a Linux sandbox.*it has git;.*no network/);
	assert.doesNotMatch(prompt, /cmd\.exe/);
	assert.deepEqual([undefined, " on ", "network"].map(parseSandboxMode), ["off", "on", "network"]);
	assert.throws(() => parseSandboxMode("yes"), /TERMINAL_SANDBOX must be/);
});
