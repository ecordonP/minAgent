import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { childEnvironment } from "./config.mjs";
import { terminateProcessTree } from "./processes.mjs";

const MCP_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", MCP_PROTOCOL_VERSION]);
const REQUEST_TIMEOUT_MS = 120_000;
const STOPPED_CALL_TEXT = "The MCP call was stopped by the user; the server may already have acted on it.";
const MAX_MCP_TEXT_RESULT_CHARS = 48_000;
const MAX_MCP_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_MCP_IMAGE_COUNT = 4;
const MAX_MCP_CONFIG_BYTES = 1024 * 1024;
const MAX_MCP_SERVERS = 32;
const MAX_MCP_TOOLS = 32;
const MAX_MCP_SCHEMA_BYTES = 8 * 1024;
const MAX_MCP_TOTAL_TOOL_BYTES = 64 * 1024;
const MAX_MCP_TOOL_DESCRIPTION_CHARS = 1_500;
const MAX_MCP_GUIDANCE_CHARS = 8 * 1024;

export async function connectMcpServers({ configPath, defaultCwd }) {
	let config;
	try {
		const directory = await lstat(dirname(configPath));
		if (directory.isSymbolicLink() || !directory.isDirectory()) throw new Error("MCP configuration directory must be a regular directory.");
		const file = await lstat(configPath);
		if (file.isSymbolicLink() || !file.isFile() || file.nlink > 1) {
			throw new Error("MCP configuration must be a regular, unlinked file.");
		}
		if (file.size > MAX_MCP_CONFIG_BYTES) throw new Error(`MCP configuration exceeds ${MAX_MCP_CONFIG_BYTES} bytes.`);
		config = JSON.parse(await readFile(configPath, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return emptyConnections();
		return emptyConnections([`Could not load MCP configuration ${configPath}: ${error.message}`]);
	}
	if (!config || typeof config !== "object" || !config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
		return emptyConnections([`MCP configuration must contain an object named "mcpServers": ${configPath}`]);
	}

	const clients = [];
	const warnings = [];
	const entries = Object.entries(config.mcpServers);
	if (entries.length > MAX_MCP_SERVERS) {
		return emptyConnections([`MCP configuration contains more than ${MAX_MCP_SERVERS} servers.`]);
	}
	const toolDefinitions = [];
	const toolLookup = new Map();
	const serverGuidance = [];
	const servers = [];
	const transportOf = (serverConfig) => (typeof serverConfig?.url === "string" && serverConfig.url.trim() ? "http" : "stdio");
	let totalToolDefinitionBytes = 0;
	let totalToolBudgetReached = false;

	// Servers start at the same time; their tools are then registered in configuration order, so tool names and limits do
	// not depend on which server answers first.
	const connected = await Promise.all(entries.map(([serverName, serverConfig]) => connectServer(serverName, serverConfig, defaultCwd)));

	for (let serverIndex = 0; serverIndex < entries.length; serverIndex += 1) {
		if (totalToolBudgetReached) break;
		if (toolDefinitions.length >= MAX_MCP_TOOLS) {
			warnings.push(`Ignoring additional MCP tools after the ${MAX_MCP_TOOLS}-tool limit.`);
			break;
		}
		const [serverName, serverConfig] = entries[serverIndex];
		const { client, toolList, missing, error } = connected[serverIndex];
		if (error) {
			warnings.push(`MCP server "${serverName}" could not be connected: ${error.message}`);
			servers.push({ name: serverName, transport: transportOf(serverConfig), status: "failed", error: error.message });
			continue;
		}
		const remoteTools = toolList.tools;
		if (missing.length > 0 && !toolList.truncated) warnings.push(`MCP server "${serverName}" has no tool named ${missing.map((name) => JSON.stringify(name)).join(", ")}.`);
		if (toolList.truncated) warnings.push(`MCP server "${serverName}" returned more than ${MAX_MCP_TOOLS} tools; only the first ${MAX_MCP_TOOLS} were considered.`);
		clients.push(client);
		servers.push({ name: serverName, transport: transportOf(serverConfig), status: "connected" });
		if (client.instructions) serverGuidance.push({ serverName, instructions: client.instructions });
		for (let toolIndex = 0; toolIndex < remoteTools.length; toolIndex += 1) {
			if (toolDefinitions.length >= MAX_MCP_TOOLS) {
				warnings.push(`Ignoring additional MCP tools after the ${MAX_MCP_TOOLS}-tool limit.`);
				totalToolBudgetReached = true;
				break;
			}
			const remoteTool = remoteTools[toolIndex];
			if (!remoteTool || typeof remoteTool.name !== "string" || !remoteTool.name.trim()) {
				warnings.push(`Ignoring an MCP tool with no valid name from server "${serverName}".`);
				continue;
			}
			const functionName = makeFunctionName(serverIndex, toolIndex, serverName, remoteTool.name);
			let parameters = remoteTool.inputSchema && typeof remoteTool.inputSchema === "object" && !Array.isArray(remoteTool.inputSchema)
				? remoteTool.inputSchema
				: { type: "object", properties: {} };
			try {
				if (parameters.type !== "object" || (parameters.properties !== undefined
					&& (!parameters.properties || typeof parameters.properties !== "object" || Array.isArray(parameters.properties)))) {
					throw new Error("inputSchema must describe an object with object properties.");
				}
				if (parameters.required !== undefined && (!Array.isArray(parameters.required)
					|| parameters.required.some((item) => typeof item !== "string"))) {
					throw new Error("inputSchema.required must be an array of strings.");
				}
				if (Buffer.byteLength(JSON.stringify(parameters), "utf8") > MAX_MCP_SCHEMA_BYTES) {
					throw new Error(`inputSchema exceeds ${MAX_MCP_SCHEMA_BYTES} bytes.`);
				}
			} catch (error) {
				warnings.push(`Ignoring MCP tool "${remoteTool.name}" from "${serverName}": ${error.message}`);
				continue;
			}
			const description = [remoteTool.title, remoteTool.description || `Call the ${remoteTool.name} MCP tool.`]
				.filter(Boolean)
				.join(". ")
				.replace(/[\u0000-\u001f\u007f]/g, " ")
				.slice(0, MAX_MCP_TOOL_DESCRIPTION_CHARS);
			const definition = {
				type: "function",
				function: {
					name: functionName,
					description: description + " (MCP server: " + serverName.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 128) + ".)",
					parameters,
				},
			};
			const definitionBytes = Buffer.byteLength(JSON.stringify(definition), "utf8");
			if (totalToolDefinitionBytes + definitionBytes > MAX_MCP_TOTAL_TOOL_BYTES) {
				warnings.push("Ignoring additional MCP tools after reaching the 64 KiB combined schema limit.");
				totalToolBudgetReached = true;
				break;
			}
			toolDefinitions.push(definition);
			totalToolDefinitionBytes += definitionBytes;
			toolLookup.set(functionName, { client, serverName, remoteToolName: remoteTool.name });
		}
	}
	for (const [serverIndex, [serverName, serverConfig]] of entries.entries()) {
		if (!servers.some((server) => server.name === serverName)) {
			await connected[serverIndex].client?.close();
			servers.push({ name: serverName, transport: transportOf(serverConfig), status: "skipped", error: "Not loaded after the MCP tool limit was reached." });
		}
	}

	return {
		clients,
		servers,
		toolDefinitions,
		toolLookup,
		serverGuidance,
		warnings,
		close: () => Promise.allSettled(clients.map((client) => client.close())),
	};
}

// Connects one server and lists its tools. Resolves { client, toolList, missing } or { error }; it never rejects.
async function connectServer(serverName, serverConfig, defaultCwd) {
	let client;
	try {
		// Optional "tools": names to expose from this server, so a large server does not use up the tool limit.
		const allowed = serverConfig?.tools;
		if (allowed !== undefined && (!Array.isArray(allowed) || allowed.some((name) => typeof name !== "string"))) {
			throw new Error("Server tools must be an array of tool names.");
		}
		client = createClient(serverName, serverConfig, defaultCwd);
		await client.connect();
		const toolList = await client.listTools(allowed ? (tool) => allowed.includes(tool?.name) : undefined);
		const missing = allowed ? allowed.filter((name) => !toolList.tools.some((tool) => tool?.name === name)) : [];
		return { client, toolList, missing };
	} catch (error) {
		await client?.close();
		return { error };
	}
}

function emptyConnections(warnings = []) {
	return { clients: [], servers: [], toolDefinitions: [], toolLookup: new Map(), serverGuidance: [], warnings, close: async () => {} };
}

function createClient(serverName, config, defaultCwd) {
	if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("Server settings must be a JSON object.");
	if (typeof config.url === "string" && config.url.trim()) {
		return new McpHttpClient(serverName, config);
	}
	if (typeof config.command !== "string" || !config.command.trim()) {
		throw new Error("Set either a stdio server command or an HTTP server URL.");
	}
	const args = config.args ?? [];
	if (!Array.isArray(args) || args.some((value) => typeof value !== "string")) {
		throw new Error("Server args must be an array of strings.");
	}
	const env = config.env ?? {};
	if (!env || typeof env !== "object" || Array.isArray(env) || Object.values(env).some((value) => typeof value !== "string")) {
		throw new Error("Server env must be an object containing string values.");
	}
	if (config.cwd !== undefined && typeof config.cwd !== "string") throw new Error("Server cwd must be a string.");
	const cwd = config.cwd ? resolve(defaultCwd, config.cwd) : defaultCwd;
	return new McpStdioClient(serverName, config.command, args, env, cwd);
}

function makeFunctionName(serverIndex, toolIndex, serverName, toolName) {
	const safeNames = `${serverName}_${toolName}`.replace(/[^A-Za-z0-9_-]/g, "_");
	return `mcp_${serverIndex}_${toolIndex}_${safeNames}`.slice(0, 64);
}

export function formatMcpContext(serverGuidance) {
	if (serverGuidance.length === 0) return "";
	let context = "MCP server guidance:";
	for (const { serverName, instructions } of serverGuidance) {
		const safeName = String(serverName).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 128);
		const heading = "\n\n### " + JSON.stringify(safeName) + "\n";
		const remaining = MAX_MCP_GUIDANCE_CHARS - context.length - heading.length;
		if (remaining <= 0) break;
		const safeInstructions = String(instructions).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
		if (safeInstructions.length > remaining) {
			const marker = "\n[truncated]";
			const contentLimit = Math.max(0, remaining - marker.length);
			context += heading + safeInstructions.slice(0, contentLimit) + (remaining > marker.length ? marker : "");
			break;
		}
		context += heading + safeInstructions;
	}
	return context;
}

export async function executeMcpTool(functionName, args, toolLookup, imageEnabled, signal) {
	const entry = toolLookup.get(functionName);
	if (!entry) throw new Error(`MCP tool is not available: ${functionName}`);
	const result = await entry.client.callTool(entry.remoteToolName, args, { signal });
	const textParts = [];
	const images = [];
	for (const item of Array.isArray(result?.content) ? result.content : []) {
		if (item?.type === "text" && typeof item.text === "string") textParts.push(item.text);
		else if (item?.type === "resource" && typeof item.resource?.text === "string") textParts.push(item.resource.text);
		else if (item?.type === "resource_link") textParts.push(`Resource link: ${item.name || item.uri}\n${item.uri}`);
		else if (item?.type === "image") {
			const encoded = typeof item.data === "string" ? item.data : "";
			const encodedLimit = Math.ceil(MAX_MCP_IMAGE_BYTES / 3) * 4;
			const validBase64 = encoded.length > 0
				&& encoded.length <= encodedLimit
				&& encoded.length % 4 === 0
				&& /^[A-Za-z0-9+/]*={0,2}$/.test(encoded);
			const canIncludeImage = imageEnabled
				&& images.length < MAX_MCP_IMAGE_COUNT
				&& /^image\/(?:png|jpeg|gif|webp)$/i.test(item.mimeType || "")
				&& validBase64;
			const data = canIncludeImage ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
			if (canIncludeImage && data.length > 0 && data.length <= MAX_MCP_IMAGE_BYTES) {
				images.push({ mimeType: item.mimeType, data: data.toString("base64"), path: `MCP server ${entry.serverName}` });
			} else {
				const reason = !imageEnabled
					? "image input is disabled for the model"
					: images.length >= MAX_MCP_IMAGE_COUNT
						? `the ${MAX_MCP_IMAGE_COUNT}-image limit was reached`
						: "its format, encoding, or size is unsupported";
				textParts.push(`[An MCP image was omitted because ${reason}.]`);
			}
		} else if (item?.type) {
			textParts.push(`[MCP returned content of type ${String(item.type).slice(0, 80)}.]`);
		}
	}
	if (result?.structuredContent && typeof result.structuredContent === "object") {
		textParts.push(`Structured result:\n${JSON.stringify(result.structuredContent)}`);
	}
	let toolText = textParts.join("\n\n").trim() || "The MCP tool returned no text content.";
	if (result?.isError) toolText = `MCP tool reported an error.\n${toolText}`;
	if (toolText.length > MAX_MCP_TEXT_RESULT_CHARS) toolText = `${toolText.slice(0, MAX_MCP_TEXT_RESULT_CHARS)}\n[Tool result truncated.]`;
	return { toolText: `[MCP ${entry.serverName}/${entry.remoteToolName}]\n${toolText}`, images };
}

const WINDOWS_EXECUTABLE_EXTENSIONS = new Set([".com", ".exe", ".bat", ".cmd"]);

function envValue(env, name) {
	const target = name.toLowerCase();
	let value;
	for (const [key, entry] of Object.entries(env ?? {})) {
		if (key.toLowerCase() === target && typeof entry === "string") value = entry;
	}
	return value;
}

function isExistingFile(filePath) {
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function resolveWindowsExecutable(command, env, cwd) {
	const rawPathExt = envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD";
	const filtered = rawPathExt
		.split(";")
		.map((ext) => ext.trim().toLowerCase())
		.filter((ext) => WINDOWS_EXECUTABLE_EXTENSIONS.has(ext));
	const extensions = filtered.length > 0 ? filtered : [".com", ".exe", ".bat", ".cmd"];
	const commandExt = extname(command).toLowerCase();
	const candidates = extensions.includes(commandExt) ? [command] : extensions.map((ext) => `${command}${ext}`);

	if (/[\\/]/.test(command)) {
		for (const candidate of candidates) {
			const fullPath = resolve(cwd, candidate);
			if (isExistingFile(fullPath)) return fullPath;
		}
		return null;
	}

	const pathDirs = (envValue(env, "PATH") || "")
		.split(";")
		.map((entry) => entry.trim().replace(/^"+|"+$/g, ""))
		.filter(Boolean);
	for (const dir of [cwd, ...pathDirs]) {
		for (const candidate of candidates) {
			const fullPath = join(dir, candidate);
			if (isExistingFile(fullPath)) return fullPath;
		}
	}
	return null;
}

function quoteWindowsCmdPath(commandPath) {
	return `"${String(commandPath).replace(/"/g, "")}"`;
}

function escapeWindowsCmdArg(arg) {
	let value = String(arg);
	value = value.replace(/(\\*)"/g, '$1$1\\"');
	value = value.replace(/(\\+)$/, "$1$1");
	value = `"${value}"`;
	return value.replace(/[()!^"<>&|%]/g, "^$&");
}

export function resolveStdioSpawn(command, args, { env = process.env, cwd = process.cwd(), platform = process.platform } = {}) {
	const options = {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		detached: platform !== "win32",
	};
	if (platform !== "win32") return { command, args, options };

	const resolved = resolveWindowsExecutable(command, env, cwd);
	if (resolved && /\.(?:cmd|bat)$/i.test(resolved)) {
		if (/[\0\r\n]/.test(resolved) || args.some((arg) => /[\0\r\n]/.test(String(arg)))) {
			throw new Error("Windows batch MCP server commands and arguments cannot contain newlines or NUL bytes.");
		}
		const commandLine = [quoteWindowsCmdPath(resolved), ...args.map(escapeWindowsCmdArg)].join(" ");
		const comSpec = envValue(env, "ComSpec") || "cmd.exe";
		return {
			command: comSpec,
			args: ["/d", "/s", "/c", `"${commandLine}"`],
			options: { ...options, windowsVerbatimArguments: true },
		};
	}
	return { command: resolved ?? command, args, options };
}

class McpStdioClient {
	constructor(serverName, command, args, serverEnv, cwd) {
		this.serverName = serverName;
		this.command = command;
		this.args = args;
		this.serverEnv = serverEnv;
		this.cwd = cwd;
		this.child = null;
		this.pending = new Map();
		this.nextId = 1;
		this.buffer = "";
		this.stderrTail = "";
		this.closed = false;
		this.failure = null;
		this.instructions = "";
	}

	async connect() {
		const launch = resolveStdioSpawn(this.command, this.args, {
			cwd: this.cwd,
			env: { ...childEnvironment(), ...this.serverEnv },
		});
		this.child = spawn(launch.command, launch.args, launch.options);
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk) => this.consumeStdout(chunk));
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk) => {
			this.stderrTail = `${this.stderrTail}${chunk}`.slice(-8000);
		});
		this.child.once("error", (error) => this.fail(error));
		this.child.once("close", (code, signal) => {
			this.fail(new Error(`Server exited (${code ?? signal ?? "unknown status"})${this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ""}`));
		});
		const result = await this.request("initialize", {
			protocolVersion: MCP_PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "MinAgent", version: "1.0.0" },
		});
		this.setProtocolVersion(result?.protocolVersion);
		this.instructions = typeof result?.instructions === "string" ? result.instructions.slice(0, 12_000) : "";
		this.notify("notifications/initialized");
	}

	setProtocolVersion(version) {
		if (!SUPPORTED_PROTOCOL_VERSIONS.has(version)) throw new Error(`Server selected unsupported MCP protocol version: ${version || "missing"}`);
		this.protocolVersion = version;
	}

	consumeStdout(chunk) {
		this.buffer += chunk;
		if (this.buffer.length > 16 * 1024 * 1024) {
				this.fail(new Error("MCP server sent an oversized stdio message."));
			this.buffer = "";
			return;
		}
		let newline;
		while ((newline = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (!line) continue;
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				this.fail(new Error("MCP server wrote a non-JSON line to stdout."));
				return;
			}
			this.receive(message);
		}
	}

	receive(message) {
		if (message?.id === undefined || message.id === null) return;
		const pending = this.pending.get(String(message.id));
		if (!pending) return;
		this.pending.delete(String(message.id));
		clearTimeout(pending.timer);
		if (message.error) pending.reject(new Error(message.error.message || "MCP request failed."));
		else pending.resolve(message.result);
	}

	request(method, params, signal) {
		if (this.failure) return Promise.reject(this.failure);
		if (signal?.aborted) return Promise.reject(new Error(STOPPED_CALL_TEXT));
		if (!this.child || !this.child.stdin.writable) return Promise.reject(new Error("MCP server is not available."));
		const id = this.nextId++;
		return new Promise((resolveResult, reject) => {
			const onAbort = () => {
				const pending = this.pending.get(String(id));
				if (!pending) return;
				this.pending.delete(String(id));
				clearTimeout(pending.timer);
				reject(new Error(STOPPED_CALL_TEXT));
				this.notify("notifications/cancelled", { requestId: id, reason: "Stopped by the user" });
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => {
				this.pending.delete(String(id));
				reject(new Error(`MCP request timed out: ${method}`));
			}, REQUEST_TIMEOUT_MS);
			this.pending.set(String(id), { resolve: resolveResult, reject, timer });
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
				if (!error) return;
				clearTimeout(timer);
				this.pending.delete(String(id));
				reject(error);
			});
		});
	}

	notify(method, params) {
		if (!this.child?.stdin.writable) return;
		this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`, (error) => {
			if (error) this.fail(error);
		});
	}

	async listTools(accept = () => true) {
		const tools = [];
		let cursor;
		for (let page = 0; page < 100; page += 1) {
			const result = await this.request("tools/list", cursor ? { cursor } : {});
			const pageTools = (Array.isArray(result?.tools) ? result.tools : []).filter(accept);
			const remaining = MAX_MCP_TOOLS - tools.length;
			tools.push(...pageTools.slice(0, remaining));
			if (pageTools.length > remaining || (tools.length >= MAX_MCP_TOOLS && result?.nextCursor)) {
				return { tools, truncated: true };
			}
			if (!result?.nextCursor) return { tools, truncated: false };
			cursor = result.nextCursor;
		}
		throw new Error("MCP tools/list exceeded the 100-page limit.");
	}

	callTool(name, argumentsValue, { signal } = {}) {
		return this.request("tools/call", { name, arguments: argumentsValue }, signal);
	}

	fail(error) {
		if (this.failure) return;
		this.failure = error instanceof Error ? error : new Error(String(error));
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(this.failure);
		}
		this.pending.clear();
	}

	async close() {
		if (this.closed || !this.child) return;
		this.closed = true;
		if (this.child.stdin.writable) this.child.stdin.end();
		await new Promise((resolveResult) => {
			if (this.child.exitCode !== null || this.child.signalCode !== null) return resolveResult();
			const timer = setTimeout(() => {
				terminateProcessTree(this.child);
				resolveResult();
			}, 1000);
			this.child.once("close", () => {
				clearTimeout(timer);
				resolveResult();
			});
		});
	}
}

// Replaces ${NAME} in an HTTP header value with the environment variable (the MinAgent .env is loaded into it), so
// tokens can stay out of mcp.json. A missing or empty variable is an error naming it, never an empty header.
export function expandEnvironment(value, headerName, env = process.env) {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
		const replacement = env[name];
		if (typeof replacement !== "string" || replacement === "") throw new Error(`Header ${headerName} uses \${${name}}, but ${name} is not set; add it to the MinAgent .env or the environment.`);
		return replacement;
	});
}

class McpHttpClient {
	constructor(serverName, config) {
		this.serverName = serverName;
		this.url = new URL(config.url);
		if (!/^https?:$/.test(this.url.protocol)) throw new Error("MCP server URLs must use HTTP or HTTPS.");
		this.serverHeaders = config.headers ?? {};
		if (!this.serverHeaders || typeof this.serverHeaders !== "object" || Array.isArray(this.serverHeaders)
			|| Object.values(this.serverHeaders).some((value) => typeof value !== "string")) {
			throw new Error("HTTP server headers must be an object containing string values.");
		}
		this.serverHeaders = Object.fromEntries(Object.entries(this.serverHeaders).map(([name, value]) => [name, expandEnvironment(value, name)]));
		this.protocolVersion = null;
		this.sessionId = null;
		this.nextId = 1;
		this.instructions = "";
	}

	async connect() {
		const result = await this.request("initialize", {
			protocolVersion: MCP_PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "MinAgent", version: "1.0.0" },
		});
		this.setProtocolVersion(result?.protocolVersion);
		this.instructions = typeof result?.instructions === "string" ? result.instructions.slice(0, 12_000) : "";
		await this.notify("notifications/initialized");
	}

	setProtocolVersion(version) {
		if (!SUPPORTED_PROTOCOL_VERSIONS.has(version)) throw new Error(`Server selected unsupported MCP protocol version: ${version || "missing"}`);
		this.protocolVersion = version;
	}

	async request(method, params, signal) {
		const id = this.nextId++;
		try {
			return await this.post({ jsonrpc: "2.0", id, method, params }, id, signal);
		} catch (error) {
			if (!signal?.aborted) throw error;
			// Closing the connection does not cancel the call on the server; MCP asks for this notification.
			this.notify("notifications/cancelled", { requestId: id, reason: "Stopped by the user" }).catch(() => {});
			throw new Error(STOPPED_CALL_TEXT);
		}
	}

	async notify(method, params) {
		await this.post({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
	}

	async post(message, id, signal) {
		const headers = new Headers({
			Accept: "application/json, text/event-stream",
			"Content-Type": "application/json",
			...this.serverHeaders,
		});
		if (this.sessionId) headers.set("Mcp-Session-Id", this.sessionId);
		if (this.protocolVersion) headers.set("MCP-Protocol-Version", this.protocolVersion);
		const response = await fetch(this.url, {
			method: "POST",
			headers,
			body: JSON.stringify(message),
			redirect: "error",
			signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		const sessionId = response.headers.get("mcp-session-id");
		if (sessionId) this.sessionId = sessionId;
		if (!response.ok) {
			const body = await readLimitedResponseText(response, 16 * 1024 * 1024);
			let detail = body.slice(0, 1000);
			try {
				const parsed = JSON.parse(body);
				detail = parsed?.error?.message || detail;
			} catch {}
			throw new Error(`MCP HTTP ${response.status}: ${detail || response.statusText}`);
		}
		if (id === undefined) {
			await response.body?.cancel().catch(() => {});
			return undefined;
		}
		const contentType = response.headers.get("content-type")?.toLowerCase() || "";
		let result;
		if (contentType.includes("text/event-stream")) {
			result = await readSseResponse(response, id, 16 * 1024 * 1024);
		} else {
			const body = await readLimitedResponseText(response, 16 * 1024 * 1024);
			if (!body.trim()) throw new Error(`MCP server returned an empty response for ${message.method}.`);
			result = JSON.parse(body);
		}
		if (!result) throw new Error(`MCP server did not return a response for ${message.method}.`);
		if (String(result.id) !== String(id)) throw new Error(`MCP server returned the wrong response ID for ${message.method}.`);
		if (result.error) throw new Error(result.error.message || "MCP request failed.");
		return result.result;
	}

	async listTools(accept = () => true) {
		const tools = [];
		let cursor;
		for (let page = 0; page < 100; page += 1) {
			const result = await this.request("tools/list", cursor ? { cursor } : {});
			const pageTools = (Array.isArray(result?.tools) ? result.tools : []).filter(accept);
			const remaining = MAX_MCP_TOOLS - tools.length;
			tools.push(...pageTools.slice(0, remaining));
			if (pageTools.length > remaining || (tools.length >= MAX_MCP_TOOLS && result?.nextCursor)) {
				return { tools, truncated: true };
			}
			if (!result?.nextCursor) return { tools, truncated: false };
			cursor = result.nextCursor;
		}
		throw new Error("MCP tools/list exceeded the 100-page limit.");
	}

	callTool(name, argumentsValue, { signal } = {}) {
		return this.request("tools/call", { name, arguments: argumentsValue }, signal);
	}

	async close() {
		if (!this.sessionId) return;
		try {
			const headers = new Headers(this.serverHeaders);
			headers.set("Mcp-Session-Id", this.sessionId);
			if (this.protocolVersion) headers.set("MCP-Protocol-Version", this.protocolVersion);
			await fetch(this.url, { method: "DELETE", headers, redirect: "error", signal: AbortSignal.timeout(3000) });
		} catch {}
	}
}

async function readLimitedResponseText(response, maxBytes) {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel();
				throw new Error(`MCP HTTP response exceeds ${maxBytes} bytes.`);
			}
			chunks.push(Buffer.from(value));
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function readSseResponse(response, id, maxBytes) {
	if (!response.body) throw new Error("MCP server returned an empty event stream.");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) throw new Error(`MCP HTTP response exceeds ${maxBytes} bytes.`);
			buffer += decoder.decode(value, { stream: true });
			let boundary;
			while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
				const frame = buffer.slice(0, boundary.index);
				buffer = buffer.slice(boundary.index + boundary[0].length);
				const data = frame.split(/\r?\n/)
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (!data.trim()) continue;
				let message;
				try {
					message = JSON.parse(data);
				} catch {
					throw new Error("MCP server sent an invalid JSON-RPC event.");
				}
				if (String(message?.id) === String(id)) return message;
			}
		}
		throw new Error("MCP server closed the event stream before returning the requested response.");
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
