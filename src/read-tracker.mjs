import { createHash } from "node:crypto";
import { planFilePath } from "./tools.mjs";

const MAX_READ_LINES = 300;
const DENIAL = /^(?:Permission denied by the user|The user rejected)/;

// The read_file/edit_file/write_file view of a call; plan tools map to their plans/ path. Null for other tools and
// for plan names the tool itself will reject.
export function trackedFileCall(name, args) {
	if (["read_file", "edit_file", "write_file"].includes(name)) return { name, args };
	if ((name !== "read_plan" && name !== "write_plan") || !args?.name) return null;
	try {
		const path = planFilePath(args.name);
		return name === "read_plan" ? { name: "read_file", args: { path, offset: args.offset, limit: args.limit } } : { name: "write_file", args: { path } };
	} catch {
		return null;
	}
}

// Wraps executeTool(name, args) with the read tracker: repeated reads get a short note (marked repeatedRead), changes
// to unread files are refused before they run, and reads and successful changes are recorded.
export function withReadEvidence(readTracker, executeTool) {
	return async function executeTrackedTool(name, args) {
		if (name === "read_file") {
			const repeated = await readTracker.check(args);
			if (repeated) return repeated;
		}
		const tracked = trackedFileCall(name, args);
		const unread = tracked && await readTracker.checkChange(tracked.name, tracked.args);
		if (unread) throw new Error(unread);
		let result;
		try {
			result = await executeTool(name, args);
		} catch (error) {
			// The error asks the model to reread the file, so a reread must return the text again.
			if (name === "edit_file") readTracker.forget(args.path);
			throw error;
		}
		if (tracked?.name === "read_file") await readTracker.remember(tracked.args, result);
		else if (tracked && !(typeof result === "string" && DENIAL.test(result))) await readTracker.recordChange(tracked.name, tracked.args);
		return result;
	};
}

function coveredBy(ranges, start, end) {
	let next = start;
	for (const [rangeStart, rangeEnd] of [...ranges].sort((left, right) => left[0] - right[0])) {
		if (rangeStart > next) break;
		if (rangeEnd >= next) next = rangeEnd + 1;
		if (next > end) return true;
	}
	return next > end;
}

function describeRanges(ranges, lineCount) {
	const merged = [];
	for (const [start, end] of [...ranges].sort((left, right) => left[0] - right[0])) {
		const last = merged.at(-1);
		const clipped = Math.min(end, lineCount);
		if (last && start <= last[1] + 1) last[1] = Math.max(last[1], clipped);
		else merged.push([start, clipped]);
	}
	return merged.length ? merged.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(", ") : "none";
}

// Line span (1-based, inclusive) of the only exact occurrence of needle, or null when it is missing or repeated;
// tolerant matches are left to edit_file, which explains its own mismatches.
function uniqueLineSpan(text, needle) {
	const normalizedText = text.replace(/\r\n/g, "\n");
	const normalizedNeedle = needle.replace(/\r\n/g, "\n");
	if (!normalizedNeedle) return null;
	const index = normalizedText.indexOf(normalizedNeedle);
	if (index < 0 || normalizedText.indexOf(normalizedNeedle, index + 1) >= 0) return null;
	const start = normalizedText.slice(0, index).split("\n").length;
	return [start, start + normalizedNeedle.replace(/\n$/, "").split("\n").length - 1];
}

// Remembers which line ranges of which file version were already returned by read_file in this conversation,
// so an unchanged reread can be answered with a short note instead of repeating the same text. The same record
// is the evidence checked before edit_file and write_file change an existing file: the model must have read the
// current version (the block it replaces, or every line before a full replacement). Call clear() whenever earlier
// results leave the context (compaction, pruning, a new or resumed conversation).
export function createReadTracker({ workspaceAccess, platform = process.platform }) {
	const files = new Map();

	function keyFor(path) {
		const key = workspaceAccess.resolvePath(path);
		return platform === "win32" ? key.toLowerCase() : key;
	}

	async function fileState(path) {
		try {
			const buffer = await workspaceAccess.snapshotFile(path);
			if (!buffer) return { key: keyFor(path), missing: true };
			const text = buffer.toString("utf8");
			return { key: keyFor(path), digest: createHash("sha256").update(buffer).digest("hex"), text, lineCount: text.split("\n").length };
		} catch {
			// Outside or unreadable files are not tracked; the tools report their own errors.
			return null;
		}
	}

	function requestedRange(args) {
		const start = args.offset ?? 1;
		const limit = Math.min(args.limit ?? MAX_READ_LINES, MAX_READ_LINES);
		if (!Number.isInteger(start) || !Number.isInteger(limit) || start < 1 || limit < 1) return null;
		if (args.column !== undefined && args.column !== 1) return null;
		return [start, start + limit - 1];
	}

	// Lines a successful read_file result returned in full, or null when it returned none.
	function returnedRange(args, result) {
		const range = requestedRange(args);
		if (!range) return null;
		const stopped = result.match(/\[Read stopped at the output limit\. Continue with offset=(\d+), column=\d+\.\]$/);
		if (stopped) return Number(stopped[1]) - 1 >= range[0] ? [range[0], Number(stopped[1]) - 1] : null;
		const continuation = result.match(/\[\d+ more lines\. Continue with offset=(\d+)\.\]$/);
		return [range[0], continuation ? Number(continuation[1]) - 1 : Number.POSITIVE_INFINITY];
	}

	return {
		clear() {
			files.clear();
		},
		// Forgets one file, for example after a failed edit whose error asks the model to reread it.
		forget(path) {
			if (typeof path !== "string") return;
			try {
				files.delete(keyFor(path));
			} catch {
				// Unresolvable paths were never tracked.
			}
		},
		// Returns a note for the model when the requested lines were already read and the file is unchanged.
		async check(args) {
			if (typeof args?.path !== "string") return null;
			const range = requestedRange(args);
			if (!range) return null;
			const state = await fileState(args.path);
			const known = state?.digest && files.get(state.key);
			if (!known || known.digest !== state.digest || !coveredBy(known.ranges, range[0], range[1])) return null;
			return {
				repeatedRead: true,
				toolText: `Already read: lines ${range[0]}-${range[1]} of ${args.path} were returned earlier in this conversation and the file has not changed since. Reuse that earlier result instead of reading it again; read other lines only if you need them, or continue with the task.`,
				displayText: `Skipped repeated read of ${args.path} lines ${range[0]}-${range[1]} (unchanged since it was read)`,
			};
		},
		async remember(args, result) {
			if (typeof args?.path !== "string" || typeof result !== "string" || result.startsWith("Error:")) return;
			const range = returnedRange(args, result);
			if (range) await this.rememberLines(args.path, range);
		},
		// Records lines the model received another way, such as an @ attachment ([start, end], end may be Infinity).
		async rememberLines(path, range) {
			const state = await fileState(path);
			if (!state?.digest) return;
			let known = files.get(state.key);
			if (!known || known.digest !== state.digest) {
				known = { digest: state.digest, ranges: [], full: false, changedByModel: false };
				files.set(state.key, known);
			}
			known.ranges.push(range);
			if (coveredBy(known.ranges, 1, state.lineCount)) known.full = true;
		},
		// Before edit_file or write_file changes an existing file: returns an error text when the current version
		// was not read (or not the replaced block, or not every line for write_file), otherwise null. New files and
		// paths the tools will reject themselves pass.
		async checkChange(name, args) {
			if ((name !== "edit_file" && name !== "write_file") || typeof args?.path !== "string") return null;
			const state = await fileState(args.path);
			if (!state || state.missing) return null;
			const known = files.get(state.key);
			if (!known || known.digest !== state.digest) {
				return `${args.path} was not changed: read its current contents with read_file first. It has not been read in this conversation, or it changed since it was read (for example by a command or outside MinAgent).`;
			}
			if (name === "write_file") {
				if (known.full) return null;
				return `${args.path} was not changed: write_file replaces the whole file, but only lines ${describeRanges(known.ranges, state.lineCount)} of ${state.lineCount} were read. Read the remaining lines first, or use edit_file for a targeted change.`;
			}
			// After its own successful change the model knows the file well enough to keep editing it.
			if (known.full || known.changedByModel) return null;
			const blocks = Array.isArray(args.edits) ? args.edits.map((edit) => edit?.old_text) : [args.old_text];
			for (const block of blocks) {
				if (typeof block !== "string") continue;
				const span = uniqueLineSpan(state.text, block);
				if (span && !coveredBy(known.ranges, span[0], span[1])) {
					return `${args.path} was not changed: the text to replace is on lines ${span[0]}-${span[1]}, which were not read (read lines: ${describeRanges(known.ranges, state.lineCount)}). Read those lines with read_file first; search results do not count.`;
				}
			}
			return null;
		},
		// After a successful edit_file or write_file: the new version counts as known, without marking its lines
		// as returned, so a later read_file still shows the changed text.
		async recordChange(name, args) {
			if ((name !== "edit_file" && name !== "write_file") || typeof args?.path !== "string") return;
			const state = await fileState(args.path);
			if (!state?.digest) return;
			const previous = files.get(state.key);
			files.set(state.key, { digest: state.digest, ranges: [], full: name === "write_file" || Boolean(previous?.full), changedByModel: true });
		},
	};
}
