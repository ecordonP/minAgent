import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMcpServers, executeMcpTool, resolveStdioSpawn } from "../src/mcp.mjs";

test("MCP HTTP accepts a response event while the SSE connection remains open", { timeout: 5000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-test-"));
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		const call = JSON.parse(body);
		if (call.id === undefined) {
			response.writeHead(202);
			response.end();
			return;
		}
		const result = call.method === "initialize"
			? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "test", version: "1" } }
			: call.method === "tools/list"
				? { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] }
				: { content: [{ type: "text", text: "ok" }] };
		response.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "test-session" });
		response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: call.id, result })}\n\n`);
		// Keep the response open. The client must stop reading after the matching ID.
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(root, { recursive: true, force: true });
	});
	const configPath = join(root, "mcp.json");
	await writeFile(configPath, JSON.stringify({ mcpServers: { local: { url: `http://127.0.0.1:${server.address().port}/mcp` } } }));
	const connections = await connectMcpServers({ configPath, defaultCwd: root });
	t.after(() => connections.close());
	assert.deepEqual(connections.warnings, []);
	assert.deepEqual(connections.servers, [{ name: "local", transport: "http", status: "connected" }]);
	assert.equal(connections.toolDefinitions.length, 1);
	const result = await executeMcpTool(connections.toolDefinitions[0].function.name, {}, connections.toolLookup, false);
	assert.match(result.toolText, /ok/);
});

test("MCP tool discovery keeps the first 32 tools from an oversized list", { timeout: 5000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-test-"));
	const server = createServer(async (request, response) => {
		if (request.method === "DELETE") {
			response.writeHead(204);
			response.end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += chunk;
		const call = JSON.parse(body);
		if (call.id === undefined) {
			response.writeHead(202);
			response.end();
			return;
		}
		const result = call.method === "initialize"
			? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "test", version: "1" } }
			: { tools: Array.from({ length: 33 }, (_, index) => ({ name: `tool_${index}`, inputSchema: { type: "object", properties: {} } })) };
		response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "limit-test" });
		response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(root, { recursive: true, force: true });
	});
	const configPath = join(root, "mcp.json");
	await writeFile(configPath, JSON.stringify({ mcpServers: { local: { url: `http://127.0.0.1:${server.address().port}/mcp` } } }));
	const connections = await connectMcpServers({ configPath, defaultCwd: root });
	t.after(() => connections.close());
	assert.equal(connections.toolDefinitions.length, 32);
	assert.ok(connections.warnings.some((warning) => /first 32/.test(warning)));
});

test("MCP tools allowlist and ${VAR} headers", { timeout: 5000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-test-"));
	const authorizations = [];
	const server = createServer(async (request, response) => {
		authorizations.push(request.headers.authorization);
		if (request.method === "DELETE") {
			response.writeHead(204);
			response.end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += chunk;
		const call = JSON.parse(body);
		if (call.id === undefined) {
			response.writeHead(202);
			response.end();
			return;
		}
		const result = call.method === "initialize"
			? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "test", version: "1" } }
			: { tools: Array.from({ length: 40 }, (_, index) => ({ name: `tool_${index}`, inputSchema: { type: "object", properties: {} } })) };
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	process.env.MINAGENT_TEST_TOKEN = "secret-123";
	t.after(async () => {
		delete process.env.MINAGENT_TEST_TOKEN;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(root, { recursive: true, force: true });
	});
	const url = `http://127.0.0.1:${server.address().port}/mcp`;
	const configPath = join(root, "mcp.json");
	await writeFile(configPath, JSON.stringify({ mcpServers: {
		picked: { url, headers: { Authorization: "Bearer ${MINAGENT_TEST_TOKEN}" }, tools: ["tool_39", "tool_2", "missing_tool"] },
		unset: { url, headers: { Authorization: "Bearer ${MINAGENT_TEST_UNSET}" } },
	} }));
	const connections = await connectMcpServers({ configPath, defaultCwd: root });
	t.after(() => connections.close());
	assert.deepEqual([...connections.toolLookup.values()].map((tool) => tool.remoteToolName), ["tool_2", "tool_39"], "only listed tools, even past the 32-tool page limit");
	assert.ok(authorizations.includes("Bearer secret-123"));
	assert.ok(connections.warnings.some((warning) => warning === 'MCP server "picked" has no tool named "missing_tool".'));
	assert.deepEqual(connections.servers.map((entry) => entry.status), ["connected", "failed"]);
	assert.match(connections.servers[1].error, /Header Authorization uses \$\{MINAGENT_TEST_UNSET\}, but MINAGENT_TEST_UNSET is not set/);
	assert.ok(!authorizations.some((value) => /\$\{|Bearer $/.test(value ?? "")), "a missing variable never sends a literal or empty header");
});

test("MCP server status reports configuration failures for /mcp", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const configPath = join(root, "mcp.json");
	await writeFile(configPath, JSON.stringify({ mcpServers: { broken: { args: ["x"] } } }));
	const connections = await connectMcpServers({ configPath, defaultCwd: root });
	assert.equal(connections.servers.length, 1);
	assert.equal(connections.servers[0].name, "broken");
	assert.equal(connections.servers[0].status, "failed");
	assert.match(connections.servers[0].error, /stdio server command or an HTTP server URL/);
	assert.equal(connections.toolDefinitions.length, 0);
	const missing = await connectMcpServers({ configPath: join(root, "absent.json"), defaultCwd: root });
	assert.deepEqual(missing.servers, []);
});

test("resolveStdioSpawn resolves Windows executables without shell: true", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-spawn-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const binDir = join(root, "bin dir");
	await mkdir(binDir, { recursive: true });
	const nativePath = join(binDir, "native.exe");
	const extensionlessPath = join(binDir, "wrapper");
	const cmdPath = join(binDir, "wrapper.cmd");
	await writeFile(nativePath, "");
	await writeFile(extensionlessPath, "#!/bin/sh\n");
	await writeFile(cmdPath, "@echo off\r\n");

	const posixLaunch = resolveStdioSpawn("npx", ["-y", "pkg"], { cwd: root, env: {}, platform: "linux" });
	assert.equal(posixLaunch.command, "npx");
	assert.deepEqual(posixLaunch.args, ["-y", "pkg"]);
	assert.equal(posixLaunch.options.detached, true);
	assert.equal("shell" in posixLaunch.options, false);

	const winEnv = { Path: binDir, PathExt: ".COM;.EXE;.BAT;.CMD", comspec: "C:\\Windows\\System32\\cmd.exe" };
	const nativeLaunch = resolveStdioSpawn("native", ["--flag"], { cwd: root, env: winEnv, platform: "win32" });
	assert.equal(nativeLaunch.command, nativePath);
	assert.deepEqual(nativeLaunch.args, ["--flag"]);
	assert.equal(nativeLaunch.options.detached, false);
	assert.equal("shell" in nativeLaunch.options, false);
	assert.equal("windowsVerbatimArguments" in nativeLaunch.options, false);

	const cmdLaunch = resolveStdioSpawn("wrapper", ["hello & world", 'a"b'], { cwd: root, env: winEnv, platform: "win32" });
	assert.equal(cmdLaunch.command, "C:\\Windows\\System32\\cmd.exe");
	assert.equal(cmdLaunch.args[0], "/d");
	assert.equal(cmdLaunch.args[1], "/s");
	assert.equal(cmdLaunch.args[2], "/c");
	assert.ok(cmdLaunch.args[3].startsWith(`""${cmdPath}" `));
	assert.ok(cmdLaunch.args[3].endsWith('"'));
	assert.equal(cmdLaunch.options.windowsVerbatimArguments, true);
	assert.equal("shell" in cmdLaunch.options, false);

	assert.throws(
		() => resolveStdioSpawn("wrapper", ["line1\nline2"], { cwd: root, env: winEnv, platform: "win32" }),
		/newlines or NUL bytes/,
	);
});

test("MCP stdio connects directly and via Windows .cmd wrapper without DEP0190", { timeout: 10000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-stdio-"));
	let connections;
	t.after(async () => {
		await connections?.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});
	const binDir = join(root, "bin dir");
	await mkdir(binDir, { recursive: true });
	const serverScript = join(root, "echo-server.mjs");
	await writeFile(serverScript, [
		'import { createInterface } from "node:readline";',
		"const value = process.argv[2] ?? '';",
		"const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
		'rl.on("close", () => process.exit(0));',
		'rl.on("line", (line) => {',
		"\tif (!line.trim()) return;",
		"\tconst msg = JSON.parse(line);",
		"\tif (msg.id === undefined) return;",
		'\tconst result = msg.method === "initialize"',
		'\t\t? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "echo-stdio", version: "1" } }',
		'\t\t: msg.method === "tools/list"',
		'\t\t\t? { tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] }',
		'\t\t\t: { content: [{ type: "text", text: value }] };',
		'\tprocess.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\\n`);',
		"});",
	].join("\n"));

	const servers = {
		direct: {
			command: process.execPath,
			args: [serverScript, "direct-arg"],
		},
	};
	if (process.platform === "win32") {
		const cmdWrapper = join(binDir, "echo-wrapper.cmd");
		await writeFile(cmdWrapper, `@echo off\r\n"${process.execPath}" "${serverScript}" %*\r\n`);
		servers.cmdWrapper = {
			command: cmdWrapper,
			args: ["hello & world"],
		};
	}

	const configPath = join(root, "mcp.json");
	await writeFile(configPath, JSON.stringify({ mcpServers: servers }));
	connections = await connectMcpServers({ configPath, defaultCwd: root });
	assert.deepEqual(connections.warnings, []);
	const directTool = connections.toolDefinitions.find((def) => def.function.name.includes("direct_echo"));
	assert.ok(directTool);
	const directResult = await executeMcpTool(directTool.function.name, {}, connections.toolLookup, false);
	assert.match(directResult.toolText, /direct-arg/);

	if (process.platform === "win32") {
		const cmdTool = connections.toolDefinitions.find((def) => def.function.name.includes("cmdWrapper_echo"));
		assert.ok(cmdTool);
		const cmdResult = await executeMcpTool(cmdTool.function.name, {}, connections.toolLookup, false);
		assert.match(cmdResult.toolText, /hello & world/);
	}
});

test("MCP calls stop when the signal aborts and tell the server", { timeout: 10_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-test-"));
	const cancelled = [];
	let onCancelled;
	const httpCancelled = new Promise((resolve) => { onCancelled = resolve; });
	const reply = (call) => (call.method === "initialize"
		? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "test", version: "1" } }
		: { tools: [{ name: "slow", inputSchema: { type: "object", properties: {} } }, { name: "status", inputSchema: { type: "object", properties: {} } }] });
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		const call = body ? JSON.parse(body) : {};
		if (call.method === "notifications/cancelled") {
			cancelled.push(call.params.requestId);
			onCancelled();
		}
		if (call.id === undefined) {
			response.writeHead(202);
			response.end();
			return;
		}
		if (call.method === "tools/call") return; // Never answers.
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: reply(call) }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	// The stdio server never answers "slow"; "status" returns the cancelled request ids.
	const script = join(root, "server.mjs");
	await writeFile(script, `import { createInterface } from "node:readline";
const cancelled = [];
const reply = ${reply};
createInterface({ input: process.stdin }).on("line", (line) => {
	const call = JSON.parse(line);
	if (call.method === "notifications/cancelled") cancelled.push(call.params.requestId);
	if (call.id === undefined || call.params?.name === "slow") return;
	const result = call.method === "tools/call" ? { content: [{ type: "text", text: "cancelled " + cancelled.length }] } : reply(call);
	console.log(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
});
`);
	const configPath = join(root, "mcp.json");
	await writeFile(configPath, JSON.stringify({ mcpServers: { http: { url: `http://127.0.0.1:${server.address().port}/mcp` }, stdio: { command: process.execPath, args: [script] } } }));
	const connections = await connectMcpServers({ configPath, defaultCwd: root });
	t.after(async () => {
		await connections.close();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(root, { recursive: true, force: true });
	});
	assert.deepEqual(connections.warnings, []);
	const nameOf = (serverName, tool) => [...connections.toolLookup].find(([, entry]) => entry.serverName === serverName && entry.remoteToolName === tool)[0];
	for (const serverName of ["http", "stdio"]) {
		await assert.rejects(executeMcpTool(nameOf(serverName, "slow"), {}, connections.toolLookup, false, AbortSignal.timeout(100)), /stopped by the user/);
	}
	await httpCancelled;
	assert.equal(cancelled.length, 1);
	const status = await executeMcpTool(nameOf("stdio", "status"), {}, connections.toolLookup, false);
	assert.match(status.toolText, /cancelled 1/);
});

test("MCP servers connect at the same time and register tools in configuration order", { timeout: 10_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "minagent-mcp-test-"));
	const initializing = new Map();
	const deleted = [];
	const server = createServer(async (request, response) => {
		const name = request.url.slice(1);
		if (request.method === "DELETE") {
			deleted.push(name);
			response.writeHead(204);
			response.end();
			return;
		}
		let body = "";
		for await (const chunk of request) body += chunk;
		const call = JSON.parse(body);
		if (call.id === undefined) {
			response.writeHead(202);
			response.end();
			return;
		}
		const answer = () => {
			if (name === "broken") {
				response.writeHead(500);
				response.end("down");
				return;
			}
			const count = name === "second" ? 32 : 1;
			const result = call.method === "initialize"
				? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name, version: "1" } }
				: { tools: Array.from({ length: count }, (_, index) => ({ name: `${name}_${index}`, inputSchema: { type: "object", properties: {} } })) };
			response.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": name });
			response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
		};
		if (call.method !== "initialize") return answer();
		// Nobody is answered until all four are waiting, so a serial start never finishes; then the last answers first.
		initializing.set(name, answer);
		if (initializing.size === 4) ["extra", "broken", "second", "first"].forEach((key, index) => setTimeout(initializing.get(key), index * 30));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(root, { recursive: true, force: true });
	});
	const configPath = join(root, "mcp.json");
	const url = (name) => ({ url: `http://127.0.0.1:${server.address().port}/${name}` });
	await writeFile(configPath, JSON.stringify({ mcpServers: { first: url("first"), broken: url("broken"), second: url("second"), extra: url("extra") } }));
	const connections = await connectMcpServers({ configPath, defaultCwd: root });
	t.after(() => connections.close());
	assert.deepEqual(connections.servers.map(({ name, status }) => [name, status]), [["first", "connected"], ["broken", "failed"], ["second", "connected"], ["extra", "skipped"]]);
	const names = connections.toolDefinitions.map((tool) => tool.function.name);
	assert.equal(names.length, 32);
	assert.deepEqual(names.slice(0, 2), ["mcp_0_0_first_first_0", "mcp_2_0_second_second_0"]);
	assert.deepEqual(deleted, ["extra"], "a server left out by the tool limit is closed");
});
