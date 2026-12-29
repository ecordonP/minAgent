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
const OUTPUT_HEAD_LIMIT = 8 * 1024;
const OUTPUT_TAIL_LIMIT = 40 * 1024;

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

export async function runTerminalCommand(args, {
	terminalMode, terminalCommandShell, rootDirectory, interactiveTerminal, print, uiPrint, uiText, approvedCommands, signal, sandbox,
}) {
	if (terminalMode === "off") throw new Error("Terminal access is disabled by TERMINAL_MODE.");
	if (typeof args.command !== "string" || !args.command.trim()) throw new Error("command must be a non-empty string.");
	if (args.command.length > 20_000) throw new Error("command is longer than the 20,000 character limit.");
	const timeoutSeconds = commandTimeoutSeconds(args.timeout_seconds);
	if (terminalMode === "ask" && approvedCommands?.has(args.command)) {
		uiPrint(uiText(t("approve.terminalAllowed"), "muted"));
	} else if (terminalMode === "ask") {
		if (!interactiveTerminal) throw new Error("Cannot request permission outside the interactive terminal.");
		print("");
		uiPrint(uiText(t("approve.terminalRequested"), "warning", true));
		uiPrint(uiText(JSON.stringify(args.command), "pale"));
		const answer = (await interactiveTerminal.question(t("approve.terminalQuestion"))).trim().toLowerCase();
		if (["a", "always", "siempre"].includes(answer)) {
			approvedCommands?.add(args.command);
		} else if (!["y", "yes", "s", "si", "sí"].includes(answer)) {
			return "Permission denied by the user. The command was not executed.";
		}
	}

	const result = await runShellCommand(args.command, {
		shell: terminalCommandShell, cwd: rootDirectory, signal, sandbox, timeoutMs: timeoutSeconds * 1000, headLimit: OUTPUT_HEAD_LIMIT, outputLimit: OUTPUT_TAIL_LIMIT,
	});
	if (result.startError) return `Could not start the command: ${result.startError}`;
	const notes = [];
	if (result.aborted) notes.push("Command stopped by the user.");
	if (result.timedOut) notes.push(`Command stopped after ${timeoutSeconds} seconds.${timeoutSeconds < MAX_COMMAND_TIMEOUT_SECONDS ? ` If it only needs longer, run it again with a larger timeout_seconds (at most ${MAX_COMMAND_TIMEOUT_SECONDS}).` : ""}`);
	if (sandbox && (result.aborted || result.timedOut)) notes.push("Its file changes were discarded.");
	if (result.outputLeftOpen) notes.push("A background process kept the output open and may still be running.");
	if (result.truncated) notes.push("The middle of the output was left out. To see it, run a command that filters the output.");
	return [
		`Exit code: ${result.exitCode ?? `terminated (${result.signal ?? "unknown signal"})`}`,
		commandOutputText(result.output).trimEnd(),
		...notes,
	].filter(Boolean).join("\n");
}

// Runs a shell command and collects stdout and stderr together. Long output never stops the command: the first
// headLimit bytes and the last outputLimit bytes are kept, cut at line ends when possible. With sandbox (sandbox.mjs) the command runs in it instead of in shell.
// Resolves { exitCode, signal, output, truncated, timedOut, aborted, outputLeftOpen, startError }; it never rejects.
// outputLeftOpen: a background process outlived the stopped command and still held its output.
export function runShellCommand(command, { shell, cwd, timeoutMs = 120_000, headLimit = 0, outputLimit = 64 * 1024, signal, sandbox } = {}) {
	return new Promise((resolveResult) => {
		let head = Buffer.alloc(0);
		let chunks = [];
		let bytesStored = 0;
		let bytesDropped = 0;
		let timedOut = false;
		let aborted = false;
		const [file, args] = sandbox ? sandbox.spawnArguments(command) : [command, []];
		const child = spawn(file, args, {
			cwd,
			// Without WSL_UTF8, wsl.exe writes its own messages in UTF-16.
			env: sandbox ? { ...childEnvironment(), WSL_UTF8: "1" } : childEnvironment(),
			shell: sandbox ? false : shell,
			windowsHide: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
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
		const dropToLimit = () => {
			const joined = Buffer.concat(chunks);
			const kept = joined.subarray(Math.max(0, joined.length - outputLimit));
			bytesDropped += joined.length - kept.length;
			chunks = [kept];
			bytesStored = kept.length;
		};
		const append = (chunk) => {
			const headPart = chunk.subarray(0, headLimit - head.length);
			if (headPart.length > 0) head = Buffer.concat([head, headPart]);
			chunks.push(chunk.subarray(headPart.length));
			bytesStored += chunk.length - headPart.length;
			// Compact occasionally instead of on every chunk; the last time is on close.
			if (bytesStored > outputLimit * 2) dropToLimit();
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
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
			resolveResult({ exitCode: null, signal: null, output, truncated: bytesDropped > 0, timedOut, aborted, outputLeftOpen: false, startError: null, ...fields });
		};
		child.once("error", (error) => finish({ startError: error.message }));
		child.once("close", (code, closeSignal) => finish({ exitCode: code, signal: closeSignal }));
	});
}
