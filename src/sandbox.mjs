import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { childEnvironment } from "./config.mjs";
import { commandOutputText, runShellCommand } from "./terminal-command.mjs";

// Programs reported to the model, because the ones installed on Windows are not in the sandbox.
const REPORTED_PROGRAMS = ["git", "node", "npm", "python3", "pip3", "gcc", "make", "cargo", "go", "java", "dotnet", "rg", "jq"];

// Runs commands for run_terminal and the verification with bubblewrap (sandbox-runner.py), on Windows inside the
// default WSL distribution. mode is "on" (no network) or "network". Rejects when a test command does not work, so
// MinAgent never falls back to running commands without the sandbox. programs lists the REPORTED_PROGRAMS found.
export async function createSandbox({ mode, rootDirectory, platform = process.platform, run = runShellCommand }) {
	if (!["win32", "linux"].includes(platform)) throw new Error("TERMINAL_SANDBOX works only on Windows (with WSL) and Linux.");
	const runner = (await readFile(new URL("./sandbox-runner.py", import.meta.url), "utf8")).replaceAll("\r\n", "\n");
	const inLinux = (args) => (platform === "win32" ? ["wsl.exe", ["-e", ...args]] : [args[0], args.slice(1)]);
	// The process that holds the network shared by the commands, once shareNetwork() started it.
	let network = null;
	const sandbox = {
		mode,
		programs: [],
		// The program and arguments that run command.
		spawnArguments: (command) => inLinux(["python3", "-I", "-c", runner, rootDirectory, network?.pid ?? mode, command]),
		// Every command has its own empty network, so a server in one is out of reach for the others. From now on they
		// share one, still without access to anything else.
		async shareNetwork() {
			if (mode === "network" || network) return;
			const [file, args] = inLinux(["unshare", "--user", "--map-root-user", "--net", "sh", "-c", "ip link set lo up && echo $$ && exec cat"]);
			// It ends when its input closes, also if MinAgent is killed.
			const child = spawn(file, args, { env: { ...childEnvironment(), WSL_UTF8: "1" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
			const pid = await new Promise((resolve, reject) => {
				let output = "";
				const fail = (error) => reject(new Error(`Could not prepare the sandbox network. ${error?.message ?? output.trim()}`));
				const read = (chunk) => {
					output += chunk;
					const line = output.match(/^(\d+)\r?\n/m);
					if (line) resolve(line[1]);
				};
				child.stdout.on("data", read);
				child.stderr.on("data", (chunk) => { output += chunk; });
				child.once("error", fail);
				child.once("close", () => fail());
			});
			network = { pid, child };
			child.once("close", () => { network = null; });
			for (const handle of [child, child.stdin, child.stdout, child.stderr]) handle.unref();
		},
		close() {
			network?.child.stdin.end();
		},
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
