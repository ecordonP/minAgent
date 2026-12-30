import { createHash } from "node:crypto";

// Identical results in a row before the model is warned; the next identical call is refused.
export const REPEAT_LIMIT = 3;
// Responses with refused repeats before the turn ends with a summary.
export const MAX_REPEAT_BLOCKS = 3;

// These cannot change anything, so a new result from them is not progress, and running one again is harmless:
// a repeat is judged by its result instead of being refused beforehand.
const READ_ONLY_TOOLS = new Set(["read_file", "read_plan", "list_directory", "search_files", "find_files", "explore", "load_skill", "read_skill_resource", "update_todos"]);
// Refused without running. Other tools (MCP) are only warned about: the same call and result can still be progress there.
const REFUSED_TOOLS = new Set(["run_terminal", "edit_file", "write_file", "write_plan", "delete_file", "delete_directory", "open_local_servers"]);

// Durations that test runners print, which differ although nothing else does.
function withoutDurations(text) {
	return text
		.replace(/\bduration_ms:? [\d.]+/g, "duration_ms #")
		.replace(/\(\s*[\d.]+\s*m?s\)/g, "(#)")
		.replace(/\b(in|time:)\s+[\d.]+\s*(?:ms|s|seconds?)\b/gi, "$1 #");
}

function canonical(value) {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

function fingerprint(result) {
	const hash = createHash("sha256").update(withoutDurations(String(result?.toolText ?? result)));
	for (const image of [result?.image, ...(result?.images ?? [])]) if (image?.data) hash.update(image.data);
	return hash.digest("hex");
}

// Finds a model that repeats a call although nothing changes. Counts start again after progress: a result never seen
// before from a tool that can change something, such as an edit or a command. So running the tests again after each
// edit is fine, while alternating between the same two calls is not.
export function createRepeatGuard() {
	const seen = new Set();
	let calls = new Map();
	let blockedRounds = 0;
	let lastBlockedRound = -1;

	const refusal = (name, count) => `This exact ${name} call has already given the same result ${count} times and nothing has changed since, so it was not run again. Use the result you have, and do something different: check your assumption, read another file, change the approach, or tell the user what blocks you.${name === "run_terminal" ? " If something needs time, wait for it in one command or with check_process; if you need several runs, make them in one command." : ""}`;
	function block(round) {
		if (round !== lastBlockedRound) blockedRounds += 1;
		lastBlockedRound = round;
	}

	return {
		get exhausted() {
			return blockedRounds >= MAX_REPEAT_BLOCKS;
		},
		// Earlier results left the conversation, so asking for them again is legitimate.
		reset() {
			seen.clear();
			calls = new Map();
			blockedRounds = 0;
		},
		// Error text for a call that must not run, or null.
		check(name, args, round) {
			const count = calls.get(`${name} ${canonical(args)}`)?.count ?? 0;
			if (count < REPEAT_LIMIT || !REFUSED_TOOLS.has(name)) return null;
			block(round);
			return refusal(name, count);
		},
		// Records a finished call and returns its result, with a note or replaced by one when it repeats.
		record(name, args, result, round) {
			if (name === "check_process") {
				// Waiting for a process repeats calls by design; new output is progress.
				const print = fingerprint(String(result).replace(/\b\d+(?:\.\d+)? s\b/g, "#"));
				if (!seen.has(print)) calls = new Map();
				seen.add(print);
				return result;
			}
			const key = `${name} ${canonical(args)}`;
			const print = fingerprint(result);
			const failed = typeof result === "string" && result.startsWith("Error:");
			if (!READ_ONLY_TOOLS.has(name) && !failed && !seen.has(`${key} ${print}`)) {
				calls = new Map();
				blockedRounds = 0;
			}
			seen.add(`${key} ${print}`);
			const previous = calls.get(key);
			const count = previous?.print === print ? previous.count + 1 : 1;
			calls.set(key, { print, count });
			if (count < REPEAT_LIMIT) return result;
			if (count > REPEAT_LIMIT && READ_ONLY_TOOLS.has(name)) {
				block(round);
				return `Error: ${refusal(name, count).replace("so it was not run again", "so the result is not repeated here")}`;
			}
			const note = `[MinAgent note: this is the same result as the last ${count} times you made this exact call. Repeating it will not help; use the result or try something different.]`;
			if (result && typeof result === "object" && "toolText" in result) return { ...result, toolText: `${result.toolText}\n${note}` };
			return `${result}\n${note}`;
		},
	};
}
