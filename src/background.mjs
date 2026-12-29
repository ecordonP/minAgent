import { commandOutputText, createOutputBuffer, OUTPUT_LIMITS, spawnCommand } from "./terminal-command.mjs";
import { terminateProcessTree } from "./processes.mjs";

export const MAX_BACKGROUND_PROCESSES = 8;
const MAX_FINISHED_PROCESSES = 20;
// How long a new process is watched, so that one that fails at once is reported at once.
const START_WAIT_MS = 2000;
const MAX_WAIT_SECONDS = 60;
const STOP_WAIT_MS = 5000;

export const CHECK_PROCESS_TOOL = {
	type: "function",
	function: {
		name: "check_process",
		description: "Get the status and the new output of a process started with run_terminal and background: true, or stop it. Without id, list the processes.",
		parameters: {
			type: "object",
			properties: {
				id: { type: "string", description: "Process id, such as p1" },
				wait_seconds: { type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS, description: "Wait up to this time for the process to end before answering; defaults to 0" },
				stop: { type: "boolean", description: "Stop the process" },
			},
		},
	},
};

// Processes that keep running between tool calls and turns, until they end, are stopped, or MinAgent closes.
export function createBackgroundProcesses({ startWaitMs = START_WAIT_MS } = {}) {
	const processes = new Map();
	let nextId = 1;

	const running = () => [...processes.values()].filter((entry) => !entry.outcome);
	const seconds = (entry) => ((entry.endedAt ?? performance.now()) - entry.startedAt) / 1000;
	const describe = (entry) => (entry.outcome ? entry.outcome + " after " + seconds(entry).toFixed(1) + " s" : "is running (" + Math.round(seconds(entry)) + " s)");

	// Waits until the process ends, the time passes, or signal aborts.
	function waitForEnd(entry, milliseconds, signal) {
		if (entry.outcome || milliseconds <= 0 || signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, milliseconds);
			signal?.addEventListener("abort", done, { once: true });
			entry.ended.then(done);
		});
	}

	function report(entry, ...notes) {
		const { output, truncated } = entry.buffer.read();
		entry.buffer = createOutputBuffer(OUTPUT_LIMITS);
		const text = commandOutputText(output).trimEnd();
		return [
			"Process " + entry.id + " " + describe(entry) + ".",
			text ? "New output:\n" + text : "No new output.",
			truncated ? "The middle of the output was left out." : "",
			...notes,
		].filter(Boolean).join("\n");
	}

	async function stopEntry(entry) {
		if (entry.outcome) return;
		entry.stopping = true;
		terminateProcessTree(entry.child);
		await waitForEnd(entry, STOP_WAIT_MS);
	}

	return {
		get running() {
			return running().map(({ id, command }) => ({ id, command }));
		},
		async start(command, { shell, cwd, sandbox, signal }) {
			if (running().length >= MAX_BACKGROUND_PROCESSES) throw new Error("There are already " + MAX_BACKGROUND_PROCESSES + " background processes. Stop one with check_process first.");
			// Later commands must reach a server that this process opens.
			await sandbox?.shareNetwork();
			const entry = { id: "p" + nextId, command, sandboxed: Boolean(sandbox), startedAt: performance.now(), buffer: createOutputBuffer(OUTPUT_LIMITS), outcome: "", stopping: false };
			nextId += 1;
			entry.child = spawnCommand(command, { shell, cwd, sandbox });
			entry.ended = new Promise((resolve) => {
				const finish = (outcome) => {
					if (!entry.outcome) {
						entry.outcome = entry.stopping ? "was stopped" : outcome;
						entry.endedAt = performance.now();
					}
					resolve();
				};
				entry.child.once("error", (error) => finish("could not start (" + error.message + ")"));
				entry.child.once("close", (code, closeSignal) => finish(code === null ? "was terminated (" + closeSignal + ")" : "exited with code " + code));
			});
			const append = (chunk) => entry.buffer.append(chunk);
			entry.child.stdout.on("data", append);
			entry.child.stderr.on("data", append);
			processes.set(entry.id, entry);
			for (const old of [...processes.values()].filter((other) => other.outcome).slice(0, -MAX_FINISHED_PROCESSES)) processes.delete(old.id);
			await waitForEnd(entry, startWaitMs, signal);
			return report(entry,
				entry.outcome ? "" : 'Use check_process with id "' + entry.id + '" for its new output or to stop it.',
				entry.outcome || !sandbox ? "" : "In the sandbox it sees later edits to existing files, but new files perhaps only after a restart. Its own file changes reach the workspace only if it ends by itself.");
		},
		async check({ id, wait_seconds: waitSeconds, stop } = {}, { signal } = {}) {
			if (id === undefined || id === null || id === "") {
				if (processes.size === 0) return "There are no background processes.";
				return [...processes.values()].map((entry) => "Process " + entry.id + " " + describe(entry) + ": " + entry.command).join("\n");
			}
			const entry = processes.get(String(id));
			if (!entry) throw new Error("There is no process " + JSON.stringify(String(id)) + ". Known processes: " + ([...processes.keys()].join(", ") || "none") + ".");
			if (stop === true || stop === "true") {
				const wasRunning = !entry.outcome;
				await stopEntry(entry);
				return report(entry, !entry.outcome ? "It did not stop in time and may still be running." : wasRunning && entry.sandboxed ? "Its file changes were discarded." : "");
			}
			const wait = Number(waitSeconds ?? 0);
			if (!Number.isFinite(wait) || wait < 0) throw new Error("wait_seconds must be a number from 0 to " + MAX_WAIT_SECONDS + ".");
			await waitForEnd(entry, Math.min(wait, MAX_WAIT_SECONDS) * 1000, signal);
			return report(entry);
		},
		// Resolves how many processes were running.
		async stopAll() {
			const entries = running();
			await Promise.all(entries.map(stopEntry));
			return entries.length;
		},
	};
}
