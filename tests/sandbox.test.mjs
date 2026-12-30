import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSandboxMode } from "../src/config.mjs";
import { createBackgroundProcesses } from "../src/background.mjs";
import { parseLocalPorts, requestedLocalPorts } from "../src/port-relay.mjs";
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
	assert.equal(output, 'a b|c"d|/tmp|ñ\\|\n[Exit status: 3]');
	assert.equal(await readFile(join(root, "a.txt"), "utf8"), "original\nmore\n");
	assert.equal(await readFile(join(root, "x", "ñ y", "n.txt"), "utf8"), "new\n");
	await missing(join(root, "b.txt"));
	await missing(join(root, "sub", "deep", "c.txt"));

	const outside = await run(`cat ../outside/secret.txt; echo x > ../evil.txt; ls /home /mnt/c/Windows; timeout 2 bash -c 'echo > /dev/tcp/1.1.1.1/443'; echo end`);
	assert.doesNotMatch(outside, /SECRET|System32/);
	assert.match(outside, /Network is unreachable[\s\S]*end\n\[Exit status: 0\]$/);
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

test("sandboxed commands reach only the local ports that the user opened, until they are closed", { skip }, async (t) => {
	const { sandbox, run } = await createProject(t);
	t.after(() => sandbox.close());
	const listen = async () => {
		const server = createServer(async (request, response) => {
			const body = [];
			for await (const chunk of request) body.push(chunk);
			response.end(request.method === "POST" ? Buffer.concat(body) : `hello ${request.headers.host.split(":")[0]}`);
		}).listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(() => server.close());
		return server.address().port;
	};
	const [port, other] = [await listen(), await listen()];
	const get = (target) => `python3 -c "import urllib.request as u; print(u.urlopen('http://localhost:${target}/', timeout=5).read().decode())" 2>&1 | tail -1`;
	assert.match(await run(get(port)), /refused[\s\S]*call open_local_servers/, "closed at first");
	for (const command of ["curl -s http://localhost/", "curl -I http://localhost 2>&1 || echo no", "curl -s -o /dev/null -w '%{http_code}' http://localhost/ || echo no", "echo > /dev/tcp/127.0.0.1/3306"]) {
		assert.match(await run(command), /call open_local_servers/, command);
	}
	assert.doesNotMatch(await run("echo fine"), /open_local_servers/);
	await sandbox.openLocalPorts([port]);
	assert.deepEqual(sandbox.localPorts, [port]);
	const output = await run(`${get(port)}; ${get(other)}; timeout 2 bash -c 'echo > /dev/tcp/1.1.1.1/443'`);
	assert.match(output, /hello localhost\n.*refused.*\n[\s\S]*Network is unreachable/);
	assert.doesNotMatch(output, /open_local_servers/, "only while they are closed");
	const echoed = await run(`python3 -c "
import urllib.request as u, concurrent.futures as c
data = b'0123456789' * 500000
print(list(c.ThreadPoolExecutor().map(lambda _: u.urlopen('http://127.0.0.1:${port}/', data).read() == data, range(12))).count(True))"`);
	assert.match(echoed, /^12\n/, "5 MB both ways, 12 at once");
	await sandbox.openLocalPorts([]);
	assert.match(await run(get(port)), /refused/);
	assert.deepEqual(sandbox.localPorts, []);
});

test("with port 3306 open, commands also find the MySQL socket that localhost means on Linux", { skip }, async (t) => {
	const { sandbox, run } = await createProject(t);
	t.after(() => sandbox.close());
	const probe = `python3 -c "
import socket
s = socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect('/var/run/mysqld/mysqld.sock'); print('connected')" 2>&1 | tail -1; test -w /run/mysqld && echo writable; grep -c skip-ssl /etc/mysql/my.cnf 2>/dev/null`;
	await sandbox.openLocalPorts([80]);
	assert.match(await run(probe), /No such file/);
	await sandbox.openLocalPorts([80, 3306]);
	assert.match(await run(probe), /connected\n1\n\[Exit status: 0\]$/);
	await sandbox.openLocalPorts([]);
	assert.match(await run(probe), /No such file/);
});

test("/localhost accepts on, off, or up to ten ports", () => {
	assert.deepEqual(["on", " OFF ", "80", "80, 3306 80"].map(parseLocalPorts), [[80, 443, 3306], [], [80], [80, 3306]]);
	for (const text of ["", "0", "65536", "80 x", "-1", "1 2 3 4 5 6 7 8 9 10 11"]) assert.equal(parseLocalPorts(text), null, text);
	assert.deepEqual([undefined, [], [8080]].map(requestedLocalPorts), [[80, 443, 3306], [80, 443, 3306], [8080]]);
	for (const value of ["80", ["off"], [0], [70000]]) assert.throws(() => requestedLocalPorts(value), /port numbers/);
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
	const promptFor = (value) => buildBaseSystemPrompt({ workspaceName: "w", workspaceListLimit: 0, terminalMode: "auto", terminalCommandShell: "cmd.exe", skillPromptContext: "", mcpConnections: { toolDefinitions: [], serverGuidance: [] }, sandbox: value }).at(-1).content;
	const prompt = promptFor(sandbox);
	assert.match(prompt, /bash in a Linux sandbox.*it has git;.*no network.*call open_local_servers/);
	assert.doesNotMatch(prompt, /cmd\.exe/);
	assert.match(promptFor({ mode: "on", programs: [], localPorts: [80, 3306] }), /no network, except the user's own servers on 127\.0\.0\.1, ports 80, 3306/);
	assert.deepEqual([undefined, " on ", "network"].map(parseSandboxMode), ["off", "on", "network"]);
	assert.throws(() => parseSandboxMode("yes"), /TERMINAL_SANDBOX must be/);
});
