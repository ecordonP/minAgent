import { readFile } from "node:fs/promises";
import { commandOutputText, runShellCommand } from "./terminal-command.mjs";

// Programs reported to the model, because the ones installed on Windows are not in the sandbox.
const REPORTED_PROGRAMS = ["git", "node", "npm", "python3", "pip3", "gcc", "make", "cargo", "go", "java", "dotnet", "rg", "jq"];

// Runs commands for run_terminal and the verification with bubblewrap (sandbox-runner.py), on Windows inside the
// default WSL distribution. mode is "on" (no network) or "network". Rejects when a test command does not work, so
// MinAgent never falls back to running commands without the sandbox. programs lists the REPORTED_PROGRAMS found.
export async function createSandbox({ mode, rootDirectory, platform = process.platform, run = runShellCommand }) {
	if (!["win32", "linux"].includes(platform)) throw new Error("TERMINAL_SANDBOX works only on Windows (with WSL) and Linux.");
	const runner = (await readFile(new URL("./sandbox-runner.py", import.meta.url), "utf8")).replaceAll("\r\n", "\n");
	const python = ["python3", "-I", "-c", runner, rootDirectory, mode];
	const sandbox = {
		mode,
		programs: [],
		// The program and arguments that run command.
		spawnArguments: (command) => (platform === "win32" ? ["wsl.exe", ["-e", ...python, command]] : [python[0], [...python.slice(1), command]]),
	};
	const marker = "sandbox-ready";
	const result = await run(`for name in ${REPORTED_PROGRAMS.join(" ")}; do command -v "$name"; done; echo ${marker}`, { sandbox, cwd: rootDirectory, timeoutMs: 60_000 });
	const output = commandOutputText(result.output ?? "").trim();
	if (result.exitCode !== 0 || !output.endsWith(marker)) {
		throw new Error(`TERMINAL_SANDBOX could not start. It needs ${platform === "win32" ? "WSL 2 with " : ""}bubblewrap 0.11 or later and python3 (Ubuntu: sudo apt install bubblewrap python3). Set TERMINAL_SANDBOX=off to run commands without it. ${result.startError || (result.timedOut ? "The test command timed out." : output)}`);
	}
	const found = new Set(output.split("\n").map((line) => line.split("/").at(-1)));
	sandbox.programs = REPORTED_PROGRAMS.filter((name) => found.has(name));
	return sandbox;
}
