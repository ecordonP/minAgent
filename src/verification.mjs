import { runShellCommand } from "./terminal-command.mjs";
import { safeTerminalText } from "./terminal-text.mjs";

export const VERIFY_TIMEOUT_MS = 300_000;
// Output kept for the model: the end of the output, where test runners print failures and summaries.
export const VERIFY_OUTPUT_LIMIT = 16 * 1024;

// Runs the user's verification command (VERIFY_COMMAND or /verify) in the workspace. It is the user's own command,
// so it needs no approval and runs even when TERMINAL_MODE=off. Resolves { ok, aborted, exitCode, output, durationMs, report }.
export async function runVerification(command, { shell, cwd, signal, timeoutMs = VERIFY_TIMEOUT_MS, run = runShellCommand }) {
	const startedAt = performance.now();
	const result = await run(command, { shell, cwd, signal, timeoutMs, outputLimit: VERIFY_OUTPUT_LIMIT, keep: "tail" });
	const durationMs = performance.now() - startedAt;
	const output = safeTerminalText(result.output ?? "").trimEnd();
	const ok = !result.startError && !result.timedOut && !result.aborted && result.exitCode === 0;
	let outcome;
	if (result.startError) outcome = `could not start (${result.startError})`;
	else if (result.timedOut) outcome = `was stopped after ${Math.round(timeoutMs / 1000)} seconds`;
	else outcome = `exited with code ${result.exitCode ?? `terminated (${result.signal ?? "unknown signal"})`}`;
	const report = ok ? "" : [
		`The verification command \`${command}\` ran after your answer and ${outcome}.`,
		output ? `Output${result.truncated ? " (last part)" : ""}:\n${output}` : "It printed no output.",
		"Fix the cause in the code, then answer again; the command runs automatically after your answer. Do not disable, skip, or weaken the checks.",
	].join("\n");
	return { ok, aborted: Boolean(result.aborted), exitCode: result.exitCode, timedOut: Boolean(result.timedOut), startError: result.startError, outcome, output, truncated: result.truncated, durationMs, report };
}
