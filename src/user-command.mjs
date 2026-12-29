import { redactLikelySecrets } from "./secrets.mjs";
import { runShellCommand } from "./terminal-command.mjs";
import { safeTerminalText } from "./terminal-text.mjs";

export const USER_COMMAND_TIMEOUT_MS = 300_000;
// Output kept from a !command: the end, where errors and summaries usually are.
export const USER_COMMAND_OUTPUT_LIMIT = 16 * 1024;
// The part of that output passed to the model with the next user message.
export const USER_COMMAND_NOTE_LIMIT = 8 * 1024;

// "!command" at the prompt runs command in the workspace shell; "!" alone is not a command.
export function parseUserCommand(input) {
	const match = String(input ?? "").trim().match(/^!\s*([\s\S]*\S)$/);
	return match ? match[1] : null;
}

// Runs the user's own command, so it needs no approval and runs in any mode and with TERMINAL_MODE=off. Resolves the
// runShellCommand() result plus { output, outcome, durationMs, note }; note tells the model what ran and what it printed.
export async function runUserCommand(command, { shell, cwd, signal, timeoutMs = USER_COMMAND_TIMEOUT_MS, run = runShellCommand }) {
	const startedAt = performance.now();
	const result = await run(command, { shell, cwd, signal, timeoutMs, outputLimit: USER_COMMAND_OUTPUT_LIMIT, keep: "tail" });
	const durationMs = performance.now() - startedAt;
	const output = safeTerminalText(result.output ?? "").trimEnd();
	let outcome;
	if (result.startError) outcome = `could not start (${result.startError})`;
	else if (result.aborted) outcome = "was stopped by the user";
	else if (result.timedOut) outcome = `was stopped after ${Math.round(timeoutMs / 1000)} seconds`;
	else outcome = `exited with code ${result.exitCode ?? `terminated (${result.signal ?? "unknown signal"})`}`;
	const noteOutput = output.length > USER_COMMAND_NOTE_LIMIT ? output.slice(-USER_COMMAND_NOTE_LIMIT) : output;
	const note = [
		`The user ran \`${command}\` in the workspace terminal; it ${outcome}.`,
		noteOutput ? `Output${result.truncated || noteOutput !== output ? " (last part)" : ""}:\n${redactLikelySecrets(noteOutput)}` : "It printed no output.",
	].join("\n");
	return { ...result, output, outcome, durationMs, note };
}
