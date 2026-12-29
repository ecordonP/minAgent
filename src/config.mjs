import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { MAX_TOOL_ROUNDS } from "./agent-turn.mjs";
import { PERSISTENT_MAX_TURNS } from "./persistent.mjs";

// Variables that came only from the MinAgent .env, such as OPENAI_API_KEY; see childEnvironment().
const envFileNames = new Set();

// Environment for commands and MCP servers: without the variables loaded from the MinAgent .env, so they cannot read
// its API key. Variables set in the operating-system environment are inherited as usual.
export function childEnvironment() {
	return Object.fromEntries(Object.entries(process.env).filter(([name]) => !envFileNames.has(name)));
}

export function loadEnvFile(filePath, target = process.env) {
	let contents;
	try {
		contents = readFileSync(filePath, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return;
		throw error;
	}
	for (const [index, line] of contents.split(/\r?\n/).entries()) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
		if (!match) throw new Error(`Invalid .env entry on line ${index + 1}. Expected NAME=value.`);
		if (target[match[1]] !== undefined) continue;
		let value = match[2].trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		} else {
			value = value.replace(/\s+#.*$/, "").trim();
		}
		target[match[1]] = value;
		if (target === process.env) envFileNames.add(match[1]);
	}
}

export function parsePositiveInteger(value, name, fallback) {
	if (value === undefined || value.trim() === "") return fallback;
	if (!/^\d+$/.test(value.trim())) throw new Error(`${name} must be a positive integer.`);
	const parsed = Number(value.trim());
	if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer.`);
	return parsed;
}

// Used when OPENAI_CONTEXT_WINDOW is auto and the endpoint does not report its context (no llama.cpp /props).
export const DEFAULT_CONTEXT_WINDOW = 262144;

// OPENAI_CONTEXT_WINDOW: unset or "auto" follows the endpoint (null); a number is an upper limit.
export function parseContextWindowLimit(value) {
	if (value === undefined || value.trim() === "" || value.trim().toLowerCase() === "auto") return null;
	if (!/^\d+$/.test(value.trim()) || Number(value.trim()) < 1) throw new Error("OPENAI_CONTEXT_WINDOW must be auto or a positive integer.");
	return Number(value.trim());
}

// The context to budget for: the endpoint's per-request n_ctx when known, else the configured limit or the default,
// never above the configured limit or a smaller size reported by a "prompt too long" error for the same n_ctx.
export function chooseContextWindow({ limit = null, serverContext = null, errorCap = null } = {}) {
	let size = serverContext ?? limit ?? DEFAULT_CONTEXT_WINDOW;
	if (limit) size = Math.min(size, limit);
	if (errorCap) size = Math.min(size, errorCap);
	return size;
}

// Automatic compaction runs once the context passes this share of the window.
const COMPACTION_CONTEXT_RATIO = 0.85;

export function compactionBudgets(contextWindow) {
	return {
		compactionThresholdTokens: Math.floor(contextWindow * COMPACTION_CONTEXT_RATIO),
		compactionReserveTokens: Math.min(16384, Math.floor(contextWindow / 8)),
		compactionKeepRecentTokens: Math.min(20000, Math.floor(contextWindow / 8)),
	};
}

export function parseToolRoundLimit(value) {
	const limit = parsePositiveInteger(value, "MAX_TOOL_ROUNDS", MAX_TOOL_ROUNDS);
	if (limit > 500) throw new Error("MAX_TOOL_ROUNDS must be at most 500.");
	return limit;
}

// PERSISTENT_MAX_TURNS: answers per /persistent goal before MinAgent stops.
export function parsePersistentTurnLimit(value) {
	const limit = parsePositiveInteger(value, "PERSISTENT_MAX_TURNS", PERSISTENT_MAX_TURNS);
	if (limit > 1000) throw new Error("PERSISTENT_MAX_TURNS must be at most 1000.");
	return limit;
}

// UI_LANGUAGE: language of the interface texts (i18n.mjs); what the model reads stays in English.
export function parseUiLanguage(value) {
	if (value === undefined || value.trim() === "") return "en";
	const normalized = value.trim().toLowerCase();
	if (!["en", "es"].includes(normalized)) throw new Error("UI_LANGUAGE must be en or es.");
	return normalized;
}

// VERIFY_RETRIES: how many failed verifications per turn are sent back to the model (0 only reports them).
export function parseVerifyRetries(value) {
	if (value === undefined || value.trim() === "") return 2;
	if (!/^\d+$/.test(value.trim()) || Number(value.trim()) > 10) throw new Error("VERIFY_RETRIES must be an integer from 0 to 10.");
	return Number(value.trim());
}

const SAMPLING_SETTINGS = [
	{ variable: "OPENAI_TEMPERATURE", field: "temperature", min: 0, max: 2 },
	{ variable: "OPENAI_TOP_P", field: "top_p", min: 0, max: 1 },
	{ variable: "OPENAI_TOP_K", field: "top_k", min: 0, max: 1000, integer: true },
	{ variable: "OPENAI_MIN_P", field: "min_p", min: 0, max: 1 },
	{ variable: "OPENAI_PRESENCE_PENALTY", field: "presence_penalty", min: -2, max: 2 },
	// Output limit per response; replaces the server default (llama.cpp -n / n_predict). Requests with their own
	// limit, such as compaction summaries, keep theirs.
	{ variable: "OPENAI_MAX_TOKENS", field: "max_tokens", min: 1, max: 1000000, integer: true },
];

// Only sampling values that are set are sent; the endpoint's defaults apply to the rest.
export function parseSamplingSettings(env) {
	const sampling = {};
	for (const { variable, field, min, max, integer } of SAMPLING_SETTINGS) {
		const raw = env[variable]?.trim();
		if (!raw) continue;
		const value = Number(raw);
		if (!/^-?\d+(?:\.\d+)?$/.test(raw) || value < min || value > max || (integer && !Number.isInteger(value))) {
			throw new Error(`${variable} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}.`);
		}
		sampling[field] = value;
	}
	return sampling;
}

// auto sends nothing; on/off set chat_template_kwargs.enable_thinking (Qwen3 and similar templates).
export function parseThinkingMode(value) {
	const normalized = value?.trim() || "auto";
	if (!["auto", "on", "off"].includes(normalized)) throw new Error("OPENAI_THINKING must be lowercase: auto, on, or off.");
	return normalized;
}

// ask shows each file change as a diff and waits for approval before it is written.
export function parseEditMode(value) {
	const normalized = value?.trim() || "auto";
	if (!["auto", "ask"].includes(normalized)) throw new Error("EDIT_MODE must be lowercase: auto or ask.");
	return normalized;
}

export function parseDirectoryEntryLimit(value) {
	if (value === undefined || value.trim() === "") return 0;
	const normalized = value.trim();
	if (!/^-?\d+$/.test(normalized)) throw new Error("WORKSPACE_LIST_LIMIT must be 0, -1, or a positive integer.");
	const parsed = Number(normalized);
	if (!Number.isSafeInteger(parsed) || parsed < -1) throw new Error("WORKSPACE_LIST_LIMIT must be 0, -1, or a positive integer.");
	return parsed;
}

export function parseTerminalMode(value, name = "TERMINAL_MODE") {
	const normalized = value.trim();
	if (normalized === "auto") return "auto";
	if (normalized === "ask") return "ask";
	if (normalized === "off") return "off";
	throw new Error(`${name} must be lowercase: auto, ask, or off.`);
}

export function parseSandboxMode(value) {
	const normalized = value?.trim() || "off";
	if (["off", "on", "network"].includes(normalized)) return normalized;
	throw new Error("TERMINAL_SANDBOX must be lowercase: off, on, or network.");
}

// SKILLS_MODE / MCP_MODE (auto, ask, off). The older SKILLS_ENABLED / MCP_ENABLED (on, off) still work when the mode
// is unset: on keeps its earlier behavior, which is `enabledMode`.
export function parseFeatureMode(env, name, legacyName, enabledMode) {
	if (env[name] !== undefined && env[name].trim() !== "") return parseTerminalMode(env[name], name);
	return parseBooleanSetting(env[legacyName], legacyName, false) ? enabledMode : "off";
}

export function parseBooleanSetting(value, name, fallback) {
	if (value === undefined || value.trim() === "") return fallback;
	const normalized = value.trim().toLowerCase();
	if (normalized === "on") return true;
	if (normalized === "off") return false;
	throw new Error(`${name} must be on or off.`);
}

export function parseInputModalities(value) {
	const items = (value === undefined || value.trim() === "" ? "text,image" : value)
		.split(/[\s,]+/)
		.map((item) => item.toLowerCase())
		.filter(Boolean);
	const unique = [...new Set(items)];
	if (!unique.includes("text") || unique.some((item) => !["text", "image"].includes(item))) {
		throw new Error("OPENAI_INPUT must include text and only supports the values text,image.");
	}
	return unique;
}

export function assertSupportedNodeVersion(version = process.versions.node) {
	const major = Number(String(version).split(".")[0]);
	if (!Number.isInteger(major) || major < 22) throw new Error(`MinAgent requires Node.js 22 or later. Installed version: ${version}.`);
}

export function makeEndpoint(baseUrl) {
	let parsed;
	try {
		parsed = new URL(baseUrl.trim());
	} catch {
		throw new Error("OPENAI_BASE_URL must be a valid HTTP or HTTPS URL.");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("OPENAI_BASE_URL must use HTTP or HTTPS.");
	}
	if (!parsed.pathname.replace(/\/$/, "").endsWith("/chat/completions")) {
		parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}/chat/completions`;
	}
	return parsed.toString();
}

export async function loadConfiguration({ appDirectory, cwd = process.cwd(), env = process.env } = {}) {
	assertSupportedNodeVersion();
	if (!appDirectory) throw new Error("The MinAgent application directory could not be determined.");
	const applicationRoot = resolve(appDirectory, "..");
	loadEnvFile(join(applicationRoot, ".env"), env);
	const rootDirectory = await realpath(cwd);
	const model = env.OPENAI_MODEL?.trim();
	if (!model) throw new Error("Set OPENAI_MODEL to the model identifier available on your endpoint.");
	const contextWindowLimit = parseContextWindowLimit(env.OPENAI_CONTEXT_WINDOW);
	const contextWindow = chooseContextWindow({ limit: contextWindowLimit });
	const inputModalities = parseInputModalities(env.OPENAI_INPUT);
	const terminalMode = parseTerminalMode(env.TERMINAL_MODE || "ask");
	return {
		appDirectory,
		applicationRoot,
		rootDirectory,
		workspaceName: basename(rootDirectory) || "workspace",
		endpoint: makeEndpoint(env.OPENAI_BASE_URL || "https://api.openai.com/v1"),
		apiKey: env.OPENAI_API_KEY?.trim(),
		model,
		contextWindow,
		contextWindowLimit,
		inputModalities,
		...compactionBudgets(contextWindow),
		workspaceListLimit: parseDirectoryEntryLimit(env.WORKSPACE_LIST_LIMIT),
		terminalMode,
		sandboxMode: parseSandboxMode(env.TERMINAL_SANDBOX),
		terminalCommandShell: process.platform === "win32" ? (env.ComSpec?.trim() || "cmd.exe") : "/bin/sh",
		skillsMode: parseFeatureMode(env, "SKILLS_MODE", "SKILLS_ENABLED", "auto"),
		showReasoning: parseBooleanSetting(env.OPENAI_SHOW_REASONING, "OPENAI_SHOW_REASONING", false),
		mcpMode: parseFeatureMode(env, "MCP_MODE", "MCP_ENABLED", "ask"),
		persistentMaxTurns: parsePersistentTurnLimit(env.PERSISTENT_MAX_TURNS),
		maxToolRounds: parseToolRoundLimit(env.MAX_TOOL_ROUNDS),
		sampling: parseSamplingSettings(env),
		thinkingMode: parseThinkingMode(env.OPENAI_THINKING),
		editMode: parseEditMode(env.EDIT_MODE),
		verifyCommand: env.VERIFY_COMMAND?.trim() ?? "",
		verifyRetries: parseVerifyRetries(env.VERIFY_RETRIES),
		uiLanguage: parseUiLanguage(env.UI_LANGUAGE),
	};
}
