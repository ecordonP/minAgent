import { spawn } from "node:child_process";
import { childEnvironment } from "./config.mjs";
import { terminateProcessTree } from "./processes.mjs";
import { t } from "./i18n.mjs";
import { safeTerminalText } from "./terminal-text.mjs";

// How long a stopped command may take to close its output before runShellCommand() returns without waiting for it.
const STOP_GRACE_MS = 2000;

export async function runTerminalCommand(args, {
	terminalMode, terminalCommandShell, rootDirectory, interactiveTerminal, print, uiPrint, uiText, approvedCommands, signal,
}) {
	if (terminalMode === "off") throw new Error("Terminal access is disabled by TERMINAL_MODE.");
	if (typeof args.command !== "string" || !args.command.trim()) throw new Error("command must be a non-empty string.");
	if (args.command.length > 20_000) throw new Error("command is longer than the 20,000 character limit.");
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

	const result = await runShellCommand(args.command, { shell: terminalCommandShell, cwd: rootDirectory, signal });
	if (result.startError) return `Could not start the command: ${result.startError}`;
	const notes = [];
	if (result.aborted) notes.push("Command stopped by the user.");
	if (result.timedOut) notes.push("Command stopped after 120 seconds.");
	if (result.outputLeftOpen) notes.push("A background process kept the output open and may still be running.");
	if (result.truncated) notes.push("Output truncated at 64 KiB; command was stopped.");
	return safeTerminalText([
		`Exit code: ${result.exitCode ?? `terminated (${result.signal ?? "unknown signal"})`}`,
		result.output,
		...notes,
	].filter(Boolean).join("\n"));
}

// Runs a shell command and collects stdout and stderr together. keep "head" stops the command once outputLimit
// bytes are stored; keep "tail" lets it finish and keeps the last outputLimit bytes, where test failures usually are.
// Resolves { exitCode, signal, output, truncated, timedOut, aborted, outputLeftOpen, startError }; it never rejects.
// outputLeftOpen: a background process outlived the stopped command and still held its output.
export function runShellCommand(command, { shell, cwd, timeoutMs = 120_000, outputLimit = 64 * 1024, keep = "head", signal } = {}) {
	return new Promise((resolveResult) => {
		let chunks = [];
		let bytesStored = 0;
		let truncated = false;
		let timedOut = false;
		let aborted = false;
		const child = spawn(command, {
			cwd,
			env: childEnvironment(),
			shell,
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
		const appendHead = (chunk) => {
			const remaining = outputLimit - bytesStored;
			if (remaining <= 0) {
				truncated = true;
				stop();
				return;
			}
			const kept = chunk.subarray(0, remaining);
			chunks.push(kept);
			bytesStored += kept.length;
			if (kept.length < chunk.length) {
				truncated = true;
				stop();
			}
		};
		const appendTail = (chunk) => {
			chunks.push(chunk);
			bytesStored += chunk.length;
			if (bytesStored <= outputLimit * 2) return;
			// Compact occasionally instead of on every chunk; the final slice happens on close.
			const joined = Buffer.concat(chunks);
			chunks = [joined.subarray(joined.length - outputLimit)];
			bytesStored = outputLimit;
			truncated = true;
		};
		const append = keep === "tail" ? appendTail : appendHead;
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
			let buffer = Buffer.concat(chunks);
			if (buffer.length > outputLimit) {
				buffer = buffer.subarray(buffer.length - outputLimit);
				truncated = true;
			}
			resolveResult({ exitCode: null, signal: null, output: buffer.toString("utf8"), truncated, timedOut, aborted, outputLeftOpen: false, startError: null, ...fields });
		};
		child.once("error", (error) => finish({ startError: error.message }));
		child.once("close", (code, closeSignal) => finish({ exitCode: code, signal: closeSignal }));
	});
}
