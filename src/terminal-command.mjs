import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { childEnvironment } from "./config.mjs";
import { terminateProcessTree } from "./processes.mjs";
import { t } from "./i18n.mjs";
import { safeTerminalText } from "./terminal-text.mjs";

// How long a stopped command may take to close its output before runShellCommand() returns without waiting for it.
const STOP_GRACE_MS = 2000;
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
export const MAX_COMMAND_TIMEOUT_SECONDS = 600;
// Output kept for the model: the start says what ran, and the end usually has the errors and the summary.
// Together about 5,000 tokens.
export const OUTPUT_LIMITS = { headLimit: 2 * 1024, outputLimit: 14 * 1024 };

function commandTimeoutSeconds(value) {
	if (value === undefined || value === null || value === "") return DEFAULT_COMMAND_TIMEOUT_SECONDS;
	const seconds = Number(value);
	if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("timeout_seconds must be a positive number.");
	return Math.min(MAX_COMMAND_TIMEOUT_SECONDS, Math.max(1, Math.round(seconds)));
}

// Command output as plain text: no colors, and only the last state of a progress line redrawn with carriage returns.
export function commandOutputText(value) {
	return safeTerminalText(stripVTControlCharacters(value).replace(/\r+\n/g, "\n").replace(/[^\n]*\r(?=[^\n])/g, ""));
}

// cmd.exe runs only the first line of a command and reports success, so the rest would be lost without a sign.
function multilineError(command, { shell, sandbox }) {
	return !sandbox && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell ?? "") && /[\r\n]/.test(command.trim())
		? "cmd.exe runs only the first line of a command, so this one was not run. Use one line, with && between commands; for code of several lines, write it to a file and run the file."
		: "";
}

export async function runTerminalCommand(args, {
	terminalMode, terminalCommandShell, rootDirectory, interactiveTerminal, print, uiPrint, uiText, approvedCommands, signal, sandbox, startBackground, workspaceName,
}) {
	if (terminalMode === "off") throw new Error("Terminal access is disabled by TERMINAL_MODE.");
	if (typeof args.command !== "string" || !args.command.trim()) throw new Error("command must be a non-empty string.");
	if (args.command.length > 20_000) throw new Error("command is longer than the 20,000 character limit.");
	const multiline = multilineError(args.command, { shell: terminalCommandShell, sandbox });
	if (multiline) throw new Error(multiline);
	const timeoutSeconds = commandTimeoutSeconds(args.timeout_seconds);
	const background = args.background === true || args.background === "true";
	// Allowing a command that ends does not allow leaving it running.
	const approvalKey = background ? `[background] ${args.command}` : args.command;
	if (terminalMode === "ask" && approvedCommands?.has(approvalKey)) {
		uiPrint(uiText(t("approve.terminalAllowed"), "muted"));
	} else if (terminalMode === "ask") {
		if (!interactiveTerminal) throw new Error("Cannot request permission outside the interactive terminal.");
		print("");
		uiPrint(uiText(t("approve.terminalRequested"), "warning", true));
		uiPrint(uiText(JSON.stringify(args.command), "pale"));
		if (background) uiPrint(uiText(t("approve.terminalBackground"), "warning"));
		const answer = (await interactiveTerminal.question(t("approve.terminalQuestion"))).trim().toLowerCase();
		if (["a", "always", "siempre"].includes(answer)) {
			approvedCommands?.add(approvalKey);
		} else if (!["y", "yes", "s", "si", "sí"].includes(answer)) {
			return "Permission denied by the user. The command was not executed.";
		}
	}

	if (background) return startBackground(args.command);
	const result = await runShellCommand(args.command, {
		shell: terminalCommandShell, cwd: rootDirectory, signal, sandbox, timeoutMs: timeoutSeconds * 1000, ...OUTPUT_LIMITS,
	});
	if (result.startError) return `Could not start the command: ${result.startError}`;
	const notes = [];
	// File tools accept paths that start with the workspace name, so models try to enter that folder.
	const entered = args.command.match(/^\s*cd\s+(?:\/d\s+)?["']?(?:\.[\\/])?([^"'&|;\\/]+)/i)?.[1].trim();
	if (result.exitCode !== 0 && workspaceName && entered?.toLowerCase() === workspaceName.toLowerCase()) notes.push(`Commands already start in the workspace root, ${workspaceName}; run it again without cd.`);
	if (result.aborted) notes.push("Command stopped by the user.");
	if (result.timedOut) notes.push(`Command stopped after ${timeoutSeconds} seconds.${timeoutSeconds < MAX_COMMAND_TIMEOUT_SECONDS ? ` If it only needs longer, run it again with a larger timeout_seconds (at most ${MAX_COMMAND_TIMEOUT_SECONDS}).` : ""} If it does not end by itself, such as a server, use background: true.`);
	if (sandbox && (result.aborted || result.timedOut)) notes.push("Its file changes were discarded.");
	// Models otherwise look for a way around, such as installing a server or changing WSL.
	if (sandbox?.mode === "on" && sandbox.localPorts?.length === 0 && (LOCAL_SERVER_FAILURE.test(result.output) || (/\bcurl\b/.test(args.command) && (result.exitCode === 7 || /^000(?!\d)/m.test(result.output))))) {
		notes.push("If this was meant to reach a server on the user's computer, such as Apache or MySQL, it is closed to your commands: call open_local_servers to ask the user to open it.");
	}
	if (result.outputLeftOpen) notes.push("A background process kept the output open and may still be running.");
	if (result.truncated) notes.push("The middle of the output was left out. To see it, run a command that filters the output.");
	return [
		commandOutputText(result.output).trimEnd(),
		// After the output and not called "exit code": as a first line, models gave it as the error code that the output reports.
		`[Exit status: ${result.exitCode ?? `terminated (${result.signal ?? "unknown signal"})`}]`,
		...notes,
	].filter(Boolean).join("\n");
}

// curl, bash, Node.js, Python, PHP, and the MySQL client when nothing listens.
const LOCAL_SERVER_FAILURE = /connection refused|ECONNREFUSED|could(?:n't| not) connect to|mysqld\.sock|\[2002\]/i;

// Starts a command in shell, or in sandbox (sandbox.mjs) when given.
export function spawnCommand(command, { shell, cwd, sandbox }) {
	const [file, args] = sandbox ? sandbox.spawnArguments(command) : [command, []];
	return spawn(file, args, {
		cwd,
		// Without WSL_UTF8, wsl.exe writes its own messages in UTF-16.
		env: sandbox ? { ...childEnvironment(), WSL_UTF8: "1" } : childEnvironment(),
		shell: sandbox ? false : shell,
		windowsHide: true,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

// Keeps the first headLimit bytes and the last outputLimit bytes of an output, cut at line ends when possible.
export function createOutputBuffer({ headLimit = 0, outputLimit }) {
	let head = Buffer.alloc(0);
	let chunks = [];
	let bytesStored = 0;
	let bytesDropped = 0;
	const dropToLimit = () => {
		const joined = Buffer.concat(chunks);
		const kept = joined.subarray(Math.max(0, joined.length - outputLimit));
		bytesDropped += joined.length - kept.length;
		chunks = [kept];
		bytesStored = kept.length;
	};
	return {
		append(chunk) {
			const headPart = chunk.subarray(0, headLimit - head.length);
			if (headPart.length > 0) head = Buffer.concat([head, headPart]);
			chunks.push(chunk.subarray(headPart.length));
			bytesStored += chunk.length - headPart.length;
			// Compact occasionally instead of on every chunk; the last time is in read().
			if (bytesStored > outputLimit * 2) dropToLimit();
		},
		// The output with a mark where the middle is missing; for one use, after the last append().
		read() {
			dropToLimit();
			let [tail] = chunks;
			if (bytesDropped > 0) {
				// Whole lines only, unless a line is so long that this would lose much of the output.
				const headEnd = head.lastIndexOf(10) + 1;
				if (headEnd > headLimit / 2) {
					bytesDropped += head.length - headEnd;
					head = head.subarray(0, headEnd);
				}
				const tailStart = tail.indexOf(10) + 1;
				if (tailStart > 0 && tailStart < outputLimit / 2) {
					bytesDropped += tailStart;
					tail = tail.subarray(tailStart);
				}
			}
			const omitted = bytesDropped > 0 && headLimit > 0 ? `\n[... ${bytesDropped} bytes left out ...]\n` : "";
			const output = omitted ? `${head.toString("utf8").trimEnd()}${omitted}${tail.toString("utf8")}` : Buffer.concat([head, tail]).toString("utf8");
			return { output, truncated: bytesDropped > 0 };
		},
	};
}

// Runs a shell command and collects stdout and stderr together. Long output never stops the command
// (createOutputBuffer()).
// Resolves { exitCode, signal, output, truncated, timedOut, aborted, outputLeftOpen, startError }; it never rejects.
// outputLeftOpen: a background process outlived the stopped command and still held its output.
export function runShellCommand(command, { shell, cwd, timeoutMs = 120_000, headLimit = 0, outputLimit = 64 * 1024, signal, sandbox } = {}) {
	const multiline = multilineError(command, { shell, sandbox });
	if (multiline) return Promise.resolve({ exitCode: null, signal: null, output: "", truncated: false, timedOut: false, aborted: false, outputLeftOpen: false, startError: multiline });
	return new Promise((resolveResult) => {
		const buffer = createOutputBuffer({ headLimit, outputLimit });
		let timedOut = false;
		let aborted = false;
		const child = spawnCommand(command, { shell, cwd, sandbox });
		let stopped = false;
		let graceTimer;
		const stop = () => {
			if (stopped) return;
			stopped = true;
			terminateProcessTree(child);
			// "close" waits for every process holding the pipes, including ones the kill could not reach.
			graceTimer = setTimeout(() => {
				finish({ exitCode: child.exitCode, signal: child.signalCode, outputLeftOpen: true });
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
			}, STOP_GRACE_MS);
		};
		child.stdout.on("data", buffer.append);
		child.stderr.on("data", buffer.append);
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		const onAbort = () => {
			aborted = true;
			stop();
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		const finish = (fields) => {
			clearTimeout(timer);
			clearTimeout(graceTimer);
			signal?.removeEventListener("abort", onAbort);
			resolveResult({ exitCode: null, signal: null, ...buffer.read(), timedOut, aborted, outputLeftOpen: false, startError: null, ...fields });
		};
		child.once("error", (error) => finish({ startError: error.message }));
		child.once("close", (code, closeSignal) => finish({ exitCode: code, signal: closeSignal }));
	});
}
