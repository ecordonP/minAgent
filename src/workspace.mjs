import { randomBytes } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import {
	lstat,
	mkdir,
	open,
	readdir,
	realpath,
	rm,
	rename,
	unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { detectImageMimeType } from "./image.mjs";

export const MAX_READ_BYTES = 10 * 1024 * 1024;
export const MAX_WRITE_BYTES = 10 * 1024 * 1024;
export const MAX_READ_OUTPUT_BYTES = 48 * 1024;
export const MAX_READ_LINES = 300;
const MAX_AGENTS_BYTES = 64 * 1024;
const MAX_INVENTORY_ENTRIES = 10_000;
const MAX_INVENTORY_CHARS = 128 * 1024;
const MAX_DIRECTORY_ENTRIES = 10_000;
const MAX_DIRECTORY_OUTPUT_BYTES = 50 * 1024;
const EXCLUDED_DIRECTORIES = new Set([".git", ".hg", ".svn", "node_modules", ".next", ".cache", "dist", "build", "coverage"]);
const MAX_SEARCH_PATTERN_CHARS = 1000;
const MAX_SEARCH_RESULTS = 500;
const MAX_SEARCH_FILES = 10_000;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_LINE_CHARS = 240;
const MAX_SEARCH_OUTPUT_BYTES = 48 * 1024;
const DEFAULT_REGEX_TIMEOUT_MS = 3000;
const MAX_FIND_RESULTS = 1000;
const MAX_EDITS_PER_CALL = 50;
const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const expression = new RegExp(workerData.pattern, workerData.flags);
parentPort.on("message", ({ id, content }) => {
	const lines = content.split(/\\r?\\n/);
	const matches = [];
	for (let index = 0; index < lines.length; index += 1) if (expression.test(lines[index])) matches.push(index);
	parentPort.postMessage({ id, matches });
});
`;

// Model-supplied regular expressions run in a worker so catastrophic backtracking cannot block MinAgent.
function createRegexLineMatcher(pattern, flags, timeoutMs) {
	const worker = new Worker(REGEX_WORKER_SOURCE, { eval: true, workerData: { pattern, flags } });
	let nextId = 0;
	return {
		match(content) {
			return new Promise((resolveMatches, rejectMatches) => {
				const id = nextId;
				nextId += 1;
				const cleanup = () => {
					clearTimeout(timer);
					worker.off("message", onMessage);
					worker.off("error", onError);
				};
				const onMessage = (message) => {
					if (message?.id !== id) return;
					cleanup();
					resolveMatches(message.matches);
				};
				const onError = (error) => {
					cleanup();
					rejectMatches(error);
				};
				const timer = setTimeout(() => {
					cleanup();
					worker.terminate();
					rejectMatches(new Error(`The regular expression took longer than ${timeoutMs} ms on one file, so the search was stopped. Use a simpler pattern or plain text.`));
				}, timeoutMs);
				worker.on("message", onMessage);
				worker.on("error", onError);
				worker.postMessage({ id, content });
			});
		},
		close: () => worker.terminate(),
	};
}

export function globToRegExp(glob) {
	let source = "";
	for (let index = 0; index < glob.length; index += 1) {
		const character = glob[index];
		if (character === "*" && glob[index + 1] === "*") {
			const followedBySlash = glob[index + 2] === "/";
			source += followedBySlash ? "(?:.*/)?" : ".*";
			index += followedBySlash ? 2 : 1;
		} else if (character === "*") {
			source += "[^/]*";
		} else if (character === "?") {
			source += "[^/]";
		} else {
			source += character.replace(/[\\^$.|+()[\]{}]/g, "\\$&");
		}
	}
	return new RegExp(`^${source}$`, process.platform === "win32" ? "i" : "");
}

function uniqueIndex(content, text) {
	const first = content.indexOf(text);
	if (first < 0) return { count: 0 };
	return { count: content.indexOf(text, first + text.length) >= 0 ? 2 : 1, index: first };
}

// Finds oldLines as whole lines of fileLines, comparing normalized lines; stops after a second match.
function findLineMatches(fileLines, oldLines, normalize) {
	const target = oldLines.map(normalize);
	const found = [];
	for (let start = 0; start + target.length <= fileLines.length && found.length < 2; start += 1) {
		if (target.every((line, offset) => normalize(fileLines[start + offset]) === line)) found.push(start);
	}
	return found;
}

// Replaces one unique occurrence of oldText. Exact matches come first; then the same text with the file's CRLF line
// endings; then whole lines compared without trailing whitespace, and finally without any surrounding whitespace, in
// which case the replacement is reindented to the file's indentation. Returns { content, tolerant } or throws.
export function applyTextEdit(content, oldText, newText) {
	const exact = uniqueIndex(content, oldText);
	if (exact.count > 1) throw Object.assign(new Error("old_text occurs more than once"), { reason: "ambiguous" });
	if (exact.count === 1) {
		// In a file with only CRLF line endings, new lines get them too; a file with mixed endings is left to the caller.
		const onlyCrlf = content.includes("\r\n") && !/(?<!\r)\n/.test(content);
		const replacement = onlyCrlf ? newText.replace(/\r?\n/g, "\r\n") : newText;
		return { content: content.slice(0, exact.index) + replacement + content.slice(exact.index + oldText.length), tolerant: false };
	}
	const crlf = content.includes("\r\n");
	if (crlf && oldText.includes("\n") && !oldText.includes("\r\n")) {
		const converted = oldText.replace(/\n/g, "\r\n");
		const match = uniqueIndex(content, converted);
		if (match.count > 1) throw Object.assign(new Error("old_text occurs more than once"), { reason: "ambiguous" });
		if (match.count === 1) {
			const replacement = newText.replace(/\r?\n/g, "\r\n");
			return { content: content.slice(0, match.index) + replacement + content.slice(match.index + converted.length), tolerant: true };
		}
	}
	const oldLines = oldText.split(/\r?\n/);
	const oldEndsWithNewline = oldLines.length > 1 && oldLines.at(-1) === "";
	if (oldEndsWithNewline) oldLines.pop();
	if (oldLines.every((line) => line.trim() === "")) throw Object.assign(new Error("old_text was not found"), { reason: "missing" });
	const fileLines = content.split("\n");
	let reindent = false;
	let matches = findLineMatches(fileLines, oldLines, (line) => line.trimEnd());
	if (matches.length === 0) {
		matches = findLineMatches(fileLines, oldLines, (line) => line.trim());
		reindent = true;
	}
	if (matches.length > 1) throw Object.assign(new Error("old_text occurs more than once"), { reason: "ambiguous" });
	if (matches.length === 0) throw Object.assign(new Error("old_text was not found"), { reason: "missing" });
	const [start] = matches;
	const end = start + oldLines.length;
	let newLines = newText.split(/\r?\n/);
	if (oldEndsWithNewline && newLines.length > 1 && newLines.at(-1) === "") newLines.pop();
	if (reindent) {
		const indentOf = (line) => line.match(/^[ \t]*/)[0];
		const fileIndent = indentOf(fileLines.slice(start, end).find((line) => line.trim()) ?? "");
		const oldIndent = indentOf(oldLines.find((line) => line.trim()) ?? "");
		if (fileIndent !== oldIndent) {
			newLines = newLines.map((line) => (line.trim() && line.startsWith(oldIndent) ? fileIndent + line.slice(oldIndent.length) : line));
		}
	}
	const eol = crlf ? "\r\n" : "\n";
	const startOffset = fileLines.slice(0, start).reduce((sum, line) => sum + line.length + 1, 0);
	const lastLine = fileLines[end - 1];
	let endOffset = startOffset + fileLines.slice(start, end).reduce((sum, line) => sum + line.length + 1, 0) - 1;
	if (lastLine.endsWith("\r")) endOffset -= 1;
	let replacement = newLines.join(eol);
	// Deleting whole lines also removes the line break that ended them.
	if (newText === "" && oldEndsWithNewline && end < fileLines.length) {
		endOffset += lastLine.endsWith("\r") ? 2 : 1;
		replacement = "";
	}
	return { content: content.slice(0, startOffset) + replacement + content.slice(endOffset), tolerant: true };
}

const MAX_MISMATCH_COMPARISONS = 2_000_000;
const MAX_MISMATCH_LINE_CHARS = 160;

// Explains why old_text was not found: the longest run of old_text lines that does appear in the file (ignoring
// surrounding whitespace) and the first line where they part, so the model can fix the text without rereading.
// A small model copying a long block often changes a single character, such as "</body>" becoming "</body".
export function describeEditMismatch(content, oldText, label = "old_text") {
	const fileLines = content.split("\n").map((line) => line.replace(/\r$/, ""));
	const oldLines = oldText.split(/\r?\n/);
	if (oldLines.length > 1 && oldLines.at(-1) === "") oldLines.pop();
	const shown = (line) => JSON.stringify(line.length > MAX_MISMATCH_LINE_CHARS ? `${line.slice(0, MAX_MISMATCH_LINE_CHARS)}…` : line);
	const alignAnyLine = fileLines.length * oldLines.length <= MAX_MISMATCH_COMPARISONS;
	let best = { oldStart: 0, fileStart: 0, length: 0 };
	for (let oldStart = 0; oldStart < (alignAnyLine ? oldLines.length : 1); oldStart += 1) {
		if (!oldLines[oldStart].trim() || oldLines.length - oldStart <= best.length) continue;
		for (let fileStart = 0; fileStart < fileLines.length; fileStart += 1) {
			let length = 0;
			while (oldStart + length < oldLines.length && fileStart + length < fileLines.length
				&& oldLines[oldStart + length].trim() === fileLines[fileStart + length].trim()) length += 1;
			if (length > best.length) best = { oldStart, fileStart, length };
		}
	}
	const parts = [];
	if (best.length === 0) {
		parts.push(`None of the lines in ${label} appear in the file; it may describe an older version or a different file.`);
	} else {
		// The first difference is just before the matching run when the run does not start at old_text line 1.
		const oldIndex = best.oldStart > 0 ? best.oldStart - 1 : best.oldStart + best.length;
		const fileIndex = best.oldStart > 0 ? best.fileStart - 1 : best.fileStart + best.length;
		const fileText = fileIndex >= 0 && fileIndex < fileLines.length ? shown(fileLines[fileIndex]) : "no line (end of file)";
		parts.push(`Lines ${best.oldStart + 1}-${best.oldStart + best.length} of ${label} match file lines ${best.fileStart + 1}-${best.fileStart + best.length}, but ${label} line ${oldIndex + 1} differs: the file has ${fileText} at line ${fileIndex + 1}, while ${label} has ${shown(oldLines[oldIndex])}.`);
	}
	if (oldLines.length >= 20 && oldLines.length >= fileLines.length * 0.8) {
		parts.push(`${label} copies most of the file (${oldLines.length} of ${fileLines.length} lines): to rewrite the file, use write_file with the complete new content; otherwise put only the lines that change, plus a little context, in ${label}.`);
	} else {
		parts.push(`Copy that text exactly as the file has it (reread the lines if unsure), or use a shorter, unique ${label}.`);
	}
	return parts.join(" ");
}

export function createWorkspaceAccess(rootDirectory, workspaceName, listLimit = -1, { regexTimeoutMs = DEFAULT_REGEX_TIMEOUT_MS } = {}) {
	function isWithinRoot(candidate) {
		const rel = relative(rootDirectory, candidate);
		return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	}

	function resolvePath(input, { allowOutside = false } = {}) {
		if (typeof input !== "string" || input.length === 0 || input.includes("\0")) {
			throw new Error("A non-empty file path is required.");
		}
		const absolute = isAbsolute(input);
		let candidate = absolute ? resolve(input) : resolve(rootDirectory, input);
		if (!allowOutside && !isWithinRoot(candidate)) throw new Error("Path is outside the current workspace.");
		const explicitlyRelative = /^\.[\\/]/.test(input);
		if (!absolute && !explicitlyRelative) {
			const parts = input.split(process.platform === "win32" ? /[\\/]/ : /\//).filter((part) => part && part !== ".");
			const namesWorkspace = process.platform === "win32"
				? parts[0]?.toLowerCase() === workspaceName.toLowerCase()
				: parts[0] === workspaceName;
			if (namesWorkspace && !parts.includes("..")) {
				// A real child with this name takes precedence over the redundant workspace prefix.
				let childExists = true;
				try {
					lstatSync(join(rootDirectory, parts[0]));
				} catch (error) {
					if (error?.code === "ENOENT" || error?.code === "ENOTDIR") childExists = false;
					else throw error;
				}
				if (!childExists) candidate = resolve(rootDirectory, ...parts.slice(1));
			}
		}
		if (!allowOutside && !isWithinRoot(candidate)) throw new Error("Path is outside the current workspace.");
		if (process.platform === "win32") {
			if (/^[\\/]{2}[?.][\\/]/.test(input)) throw new Error("Windows device paths are not allowed.");
			const baseDirectory = isWithinRoot(candidate) ? rootDirectory : parsePath(candidate).root;
			const parts = relative(baseDirectory, candidate).split(/[\\/]/).filter(Boolean);
			for (const part of parts) {
				if (part.includes(":") || /[. ]$/.test(part)) throw new Error("This Windows path form is not allowed.");
				const deviceName = part.split(".")[0];
				if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(deviceName)) throw new Error("Windows device paths are not allowed.");
			}
		}
		return candidate;
	}

	// The absolute path when input names a file outside the workspace, otherwise null.
	function outsidePath(input) {
		const target = resolvePath(input, { allowOutside: true });
		return isWithinRoot(target) ? null : target;
	}

	async function assertPath(candidate) {
		if (!isWithinRoot(candidate)) throw new Error("Path is outside the current workspace.");
		const rel = relative(rootDirectory, candidate);
		if (rel === "") return;
		let current = rootDirectory;
		for (const part of rel.split(sep)) {
			if (!part) continue;
			current = join(current, part);
			let entry;
			try {
				entry = await lstat(current);
			} catch (error) {
				if (error?.code === "ENOENT") return;
				throw error;
			}
			if (entry.isSymbolicLink()) {
				throw new Error("Symbolic links and junctions are blocked to keep file access inside the workspace.");
			}
		}
	}

	function relativeName(target) {
		return relative(rootDirectory, target).split(sep).join("/");
	}

	async function regularFile(target, action, { allowOutside = false } = {}) {
		if (!allowOutside || isWithinRoot(target)) await assertPath(target);
		if (target === rootDirectory) {
			throw new Error(`${action} requires a file path; ${workspaceName} names the workspace directory.`);
		}
		const entry = await lstat(target);
		if (!entry.isFile()) throw new Error(`${action} only works on regular files.`);
		if (entry.nlink > 1) throw new Error("Hard-linked files are blocked to keep access inside the workspace.");
		return entry;
	}

	function sameFile(left, right) {
		return left.dev === right.dev && left.ino === right.ino;
	}

	function sameVersion(left, right) {
		return sameFile(left, right) && left.size === right.size
			&& left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
	}

	async function readRegularBuffer(target, action, { allowOutside = false } = {}) {
		const before = await regularFile(target, action, { allowOutside });
		if (before.size > MAX_READ_BYTES) throw new Error(`File is larger than the ${MAX_READ_BYTES} byte ${action} limit.`);
		const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
		try {
			const entry = await handle.stat();
			if (!entry.isFile() || entry.nlink > 1 || !sameFile(before, entry)) {
				throw new Error("The file changed while it was being opened.");
			}
			const resolved = await realpath(target);
			if (!allowOutside && !isWithinRoot(resolved)) throw new Error("Path resolved outside the current workspace.");
			const current = await lstat(target);
			if (!current.isFile() || current.nlink > 1 || !sameFile(entry, current)) {
				throw new Error("The file changed while it was being opened.");
			}
			const buffer = await handle.readFile();
			if (buffer.length > MAX_READ_BYTES) throw new Error(`File grew beyond the ${MAX_READ_BYTES} byte ${action} limit while being read.`);
			const after = await lstat(target);
			if (!after.isFile() || !sameVersion(current, after)) throw new Error("The file changed while it was being read.");
			return { entry: after, buffer };
		} finally {
			await handle.close();
		}
	}

	function decodeText(buffer, action) {
		if (buffer.includes(0)) throw new Error(`${action} cannot process binary files.`);
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
		} catch {
			throw new Error(`${action} requires a UTF-8 text file.`);
		}
	}

	async function readText(target, action) {
		const { entry, buffer } = await readRegularBuffer(target, action);
		return { entry, buffer, content: decodeText(buffer, action) };
	}

	async function writeAtomically(target, content, previousEntry) {
		const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
		if (bytes.length > MAX_WRITE_BYTES) throw new Error(`File content exceeds the ${MAX_WRITE_BYTES} byte write limit.`);
		const directory = dirname(target);
		const tempPath = join(directory, `.${basename(target)}.minagent-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
		let created = false;
		try {
			await assertPath(directory);
			const tempHandle = await open(tempPath, "wx", previousEntry ? previousEntry.mode & 0o777 : 0o666);
			created = true;
			try {
				const resolvedTemp = await realpath(tempPath);
				if (!isWithinRoot(resolvedTemp)) throw new Error("Temporary file resolved outside the current workspace.");
				await tempHandle.writeFile(bytes);
			} finally {
				await tempHandle.close();
			}
			await assertPath(target);
			try {
				const current = await lstat(target);
				if (current.isSymbolicLink()) throw new Error("Symbolic links and junctions are blocked to keep file access inside the workspace.");
				if (current.isDirectory()) throw new Error("The target path is a directory.");
				if (!current.isFile()) throw new Error("Only regular files can be overwritten.");
				if (current.nlink > 1) throw new Error("Hard-linked files are blocked to keep access inside the workspace.");
				if (!previousEntry || !sameVersion(previousEntry, current)) throw new Error("The target file changed before it could be replaced.");
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
				if (previousEntry) throw new Error("The target file disappeared before it could be replaced.");
			}
			await assertPath(directory);
			if (!isWithinRoot(await realpath(directory))) throw new Error("Target directory resolved outside the current workspace.");
			await rename(tempPath, target);
			created = false;
		} finally {
			if (created) {
				try {
					if (isWithinRoot(await realpath(tempPath))) await unlink(tempPath);
				} catch {
					// The temporary file may already have been removed or moved.
				}
			}
		}
	}

	async function verifyWrittenText(target, expected) {
		try {
			const { content } = await readText(target, "write verification");
			if (content !== expected) throw new Error("Written file does not match the requested content.");
		} catch (error) {
			error.mayHaveChanged = true;
			throw error;
		}
	}

	async function readRawFile(input, { allowOutside = false } = {}) {
		const target = resolvePath(input, { allowOutside });
		const { buffer } = await readRegularBuffer(target, "attachment", { allowOutside });
		return buffer;
	}

	// Captures a file before a model change so it can be restored by /undo; null means it did not exist.
	async function snapshotFile(input) {
		const target = resolvePath(input);
		try {
			const { buffer } = await readRegularBuffer(target, "checkpoint");
			return buffer;
		} catch (error) {
			if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
			throw error;
		}
	}

	async function restoreFile(input, previous) {
		const target = resolvePath(input);
		await assertPath(target);
		let currentEntry;
		try {
			currentEntry = await lstat(target);
			if (currentEntry.isSymbolicLink()) throw new Error("Symbolic links and junctions are blocked to keep file access inside the workspace.");
			if (!currentEntry.isFile()) throw new Error("Only regular files can be restored.");
			if (currentEntry.nlink > 1) throw new Error("Hard-linked files are blocked to keep access inside the workspace.");
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
			currentEntry = undefined;
		}
		if (previous === null) {
			if (!currentEntry) return;
			if (!isWithinRoot(await realpath(dirname(target)))) throw new Error("Parent directory resolved outside the current workspace.");
			await unlink(target);
			return;
		}
		await mkdir(dirname(target), { recursive: true });
		await assertPath(target);
		await writeAtomically(target, previous, currentEntry);
		const { buffer } = await readRegularBuffer(target, "restore verification");
		if (!buffer.equals(previous)) throw new Error("Restored file does not match its checkpoint.");
	}

	function escapeDirectoryLabel(value) {
		return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => `\\u${character.codePointAt(0).toString(16).padStart(4, "0")}`);
	}

	async function listDirectoryTool(args = {}) {
		const inputPath = args.path ?? ".";
		const limit = args.limit ?? 500;
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DIRECTORY_ENTRIES) {
			throw new Error(`limit must be an integer from 1 to ${MAX_DIRECTORY_ENTRIES}.`);
		}
		const target = resolvePath(inputPath);
		const displayPath = relativeName(target) || ".";
		const safeDisplayPath = escapeDirectoryLabel(displayPath);
		await assertPath(target);
		let directoryEntry;
		try {
			directoryEntry = await lstat(target);
		} catch (error) {
			if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
				throw new Error(`Directory does not exist: ${JSON.stringify(safeDisplayPath)}.`);
			}
			throw new Error(`Could not inspect directory ${JSON.stringify(safeDisplayPath)}: ${error?.code || "access error"}.`);
		}
		if (directoryEntry.isSymbolicLink()) throw new Error("Symbolic links and junctions are blocked to keep file access inside the workspace.");
		if (!directoryEntry.isDirectory()) throw new Error(`list_directory requires a directory: ${JSON.stringify(safeDisplayPath)}.`);
		let resolvedDirectory;
		try {
			resolvedDirectory = await realpath(target);
		} catch (error) {
			throw new Error(`Could not verify directory ${JSON.stringify(safeDisplayPath)}: ${error?.code || "access error"}.`);
		}
		if (!isWithinRoot(resolvedDirectory)) throw new Error("Path resolved outside the current workspace.");
		let entries;
		try {
			entries = await readdir(target, { withFileTypes: true });
		} catch (error) {
			throw new Error(`Could not list directory ${JSON.stringify(safeDisplayPath)}: ${error?.code || "access error"}.`);
		}
		let currentDirectoryEntry;
		let currentResolvedDirectory;
		try {
			currentDirectoryEntry = await lstat(target);
			currentResolvedDirectory = await realpath(target);
		} catch (error) {
			throw new Error(`Could not verify directory ${JSON.stringify(safeDisplayPath)} after listing: ${error?.code || "access error"}.`);
		}
		if (!currentDirectoryEntry.isDirectory() || !sameFile(directoryEntry, currentDirectoryEntry)
			|| !isWithinRoot(currentResolvedDirectory)) {
			throw new Error("The directory changed while it was being listed.");
		}
		entries.sort((left, right) => left.name.toLowerCase().localeCompare(right.name.toLowerCase()) || left.name.localeCompare(right.name));
		const totalEntries = entries.length;
		if (totalEntries === 0) {
			return {
				toolText: `Directory: ${JSON.stringify(safeDisplayPath)}\n(empty directory)`,
				displayText: `Listed ${JSON.stringify(safeDisplayPath)} · empty directory`,
			};
		}

		const candidates = entries.slice(0, limit);
		const outputLines = [`Directory: ${JSON.stringify(safeDisplayPath)}`];
		let outputBytes = Buffer.byteLength(outputLines[0], "utf8");
		let byteLimitReached = false;
		for (const entry of candidates) {
			const kind = entry.isSymbolicLink() ? "LINK, not traversed"
				: entry.isDirectory() ? "DIR"
					: entry.isFile() ? "FILE"
						: "SPECIAL, not readable";
			const suffix = entry.isDirectory() ? "/" : "";
			const line = `[${kind}] ${escapeDirectoryLabel(entry.name)}${suffix}`;
			const lineBytes = Buffer.byteLength(line, "utf8") + 1;
			if (outputBytes + lineBytes > MAX_DIRECTORY_OUTPUT_BYTES - 512) {
				byteLimitReached = true;
				break;
			}
			outputLines.push(line);
			outputBytes += lineBytes;
		}
		const shownEntries = outputLines.length - 1;
		const omittedEntries = totalEntries - shownEntries;
		if (omittedEntries > 0) {
			if (byteLimitReached) {
				outputLines.push(`[Output capped at ${MAX_DIRECTORY_OUTPUT_BYTES} bytes; ${omittedEntries} of ${totalEntries} entries were omitted. List a subdirectory to narrow the results.]`);
			} else if (limit === MAX_DIRECTORY_ENTRIES) {
				outputLines.push(`[Showing ${shownEntries} of ${totalEntries} entries; list a subdirectory to inspect the remainder beyond the ${MAX_DIRECTORY_ENTRIES}-entry limit.]`);
			} else {
				outputLines.push(`[Showing ${shownEntries} of ${totalEntries} entries. Call list_directory with a larger limit to see more.]`);
			}
		}
		const wasTruncated = omittedEntries > 0;
		return {
			toolText: outputLines.join("\n"),
			displayText: `Listed ${JSON.stringify(safeDisplayPath)} · ${shownEntries}/${totalEntries} entries${wasTruncated ? " · truncated" : ""}`,
		};
	}

	async function searchFilesTool(args = {}) {
		const { pattern } = args;
		if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_SEARCH_PATTERN_CHARS) {
			throw new Error(`pattern must be a non-empty string of at most ${MAX_SEARCH_PATTERN_CHARS} characters.`);
		}
		const limit = args.limit ?? 100;
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_RESULTS) {
			throw new Error(`limit must be an integer from 1 to ${MAX_SEARCH_RESULTS}.`);
		}
		for (const option of ["regex", "case_sensitive"]) {
			if (args[option] !== undefined && typeof args[option] !== "boolean") throw new Error(`${option} must be a boolean.`);
		}
		if (args.glob !== undefined && (typeof args.glob !== "string" || args.glob.length === 0)) throw new Error("glob must be a non-empty string.");
		const regexFlags = args.case_sensitive ? "u" : "iu";
		let matches;
		if (args.regex) {
			try {
				new RegExp(pattern, regexFlags);
			} catch (error) {
				throw new Error(`Invalid regular expression: ${error.message}`);
			}
		} else if (args.case_sensitive) {
			matches = (line) => line.includes(pattern);
		} else {
			const needle = pattern.toLowerCase();
			matches = (line) => line.toLowerCase().includes(needle);
		}
		const glob = args.glob?.replaceAll("\\", "/");
		const globExpression = glob ? globToRegExp(glob) : null;
		// A glob without a slash filters file names; with a slash it matches workspace-relative paths.
		const globMatchesPath = Boolean(glob?.includes("/"));
		const target = resolvePath(args.path ?? ".");
		const safeDisplayPath = escapeDirectoryLabel(relativeName(target) || ".");
		await assertPath(target);
		let targetEntry;
		try {
			targetEntry = await lstat(target);
		} catch (error) {
			if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new Error(`Path does not exist: ${JSON.stringify(safeDisplayPath)}.`);
			throw error;
		}
		if (targetEntry.isSymbolicLink()) throw new Error("Symbolic links and junctions are blocked to keep file access inside the workspace.");
		if (!targetEntry.isDirectory() && !targetEntry.isFile()) throw new Error("search_files requires a directory or a regular file.");
		if (!isWithinRoot(await realpath(target))) throw new Error("Path resolved outside the current workspace.");

		const results = [];
		let outputBytes = 0;
		let scannedFiles = 0;
		let skippedFiles = 0;
		let matchedFiles = 0;
		let stopReason = "";
		async function searchFile(filePath, explicitlyNamed) {
			const relativePath = relativeName(filePath);
			if (globExpression && !explicitlyNamed && !globExpression.test(globMatchesPath ? relativePath : basename(filePath))) return;
			if (scannedFiles >= MAX_SEARCH_FILES) {
				stopReason = "files";
				return;
			}
			scannedFiles += 1;
			let content;
			try {
				const entry = await lstat(filePath);
				if (!entry.isFile() || entry.nlink > 1 || entry.size > MAX_SEARCH_FILE_BYTES) {
					skippedFiles += 1;
					return;
				}
				const { buffer } = await readRegularBuffer(filePath, "search_files");
				content = decodeText(buffer, "search_files");
			} catch {
				// Binary, non-UTF-8, unreadable, or concurrently changed files are skipped.
				skippedFiles += 1;
				return;
			}
			const lines = content.split(/\r?\n/);
			const matchingIndexes = regexMatcher
				? await regexMatcher.match(content)
				: lines.flatMap((line, index) => (matches(line) ? [index] : []));
			let fileMatched = false;
			for (const index of matchingIndexes) {
				if (!fileMatched) {
					fileMatched = true;
					matchedFiles += 1;
				}
				const text = lines[index].trim();
				const characters = [...text];
				const shownText = characters.length > MAX_SEARCH_LINE_CHARS ? `${characters.slice(0, MAX_SEARCH_LINE_CHARS).join("")}…` : text;
				const line = `${escapeDirectoryLabel(relativePath)}:${index + 1}: ${shownText}`;
				const lineBytes = Buffer.byteLength(line, "utf8") + 1;
				if (outputBytes + lineBytes > MAX_SEARCH_OUTPUT_BYTES - 512) {
					stopReason = "bytes";
					return;
				}
				results.push(line);
				outputBytes += lineBytes;
				if (results.length >= limit) {
					stopReason = "limit";
					return;
				}
			}
		}
		async function searchDirectory(directoryPath) {
			let entries;
			try {
				entries = await readdir(directoryPath, { withFileTypes: true });
			} catch {
				skippedFiles += 1;
				return;
			}
			entries = entries.filter((entry) => !(entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())));
			entries.sort((left, right) => left.name.localeCompare(right.name));
			for (const entry of entries) {
				if (stopReason) return;
				const childPath = join(directoryPath, entry.name);
				if (entry.isSymbolicLink()) continue;
				if (entry.isDirectory()) await searchDirectory(childPath);
				else if (entry.isFile()) await searchFile(childPath, false);
			}
		}
		const regexMatcher = args.regex ? createRegexLineMatcher(pattern, regexFlags, regexTimeoutMs) : null;
		try {
			if (targetEntry.isDirectory()) await searchDirectory(target);
			else await searchFile(target, true);
		} finally {
			await regexMatcher?.close();
		}

		const summary = `${results.length} match${results.length === 1 ? "" : "es"} in ${matchedFiles} file${matchedFiles === 1 ? "" : "s"} · ${scannedFiles} scanned${skippedFiles > 0 ? ` · ${skippedFiles} skipped` : ""}`;
		const outputLines = [`Search ${JSON.stringify(pattern)} in ${JSON.stringify(safeDisplayPath)}: ${summary}`];
		if (results.length === 0) outputLines.push("(no matches)");
		outputLines.push(...results);
		if (stopReason === "limit") outputLines.push(`[Stopped at ${limit} matching lines. Narrow path or glob, or raise limit.]`);
		else if (stopReason === "bytes") outputLines.push(`[Output capped at ${MAX_SEARCH_OUTPUT_BYTES} bytes. Narrow path or glob.]`);
		else if (stopReason === "files") outputLines.push(`[Stopped after scanning ${MAX_SEARCH_FILES} files. Narrow path or glob.]`);
		if (skippedFiles > 0) outputLines.push(`[Skipped ${skippedFiles} binary, non-UTF-8, linked, unreadable, or over-${MAX_SEARCH_FILE_BYTES}-byte entries.]`);
		return {
			toolText: outputLines.join("\n"),
			displayText: `Searched ${JSON.stringify(safeDisplayPath)} · ${summary}${stopReason ? " · truncated" : ""}`,
		};
	}

	async function findFilesTool(args = {}) {
		const { pattern } = args;
		if (typeof pattern !== "string" || pattern.trim().length === 0 || pattern.length > MAX_SEARCH_PATTERN_CHARS) {
			throw new Error(`pattern must be a non-empty string of at most ${MAX_SEARCH_PATTERN_CHARS} characters.`);
		}
		const limit = args.limit ?? 200;
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FIND_RESULTS) throw new Error(`limit must be an integer from 1 to ${MAX_FIND_RESULTS}.`);
		const type = args.type ?? "any";
		if (!["file", "directory", "any"].includes(type)) throw new Error("type must be file, directory, or any.");
		// Globs (* ?) and plain text both match the entry name, or the workspace-relative path when the pattern has a slash.
		const normalized = pattern.trim().replaceAll("\\", "/");
		const matchesPath = normalized.includes("/");
		const globExpression = /[*?]/.test(normalized) ? globToRegExp(normalized) : null;
		const needle = normalized.toLowerCase();
		const matches = (relativePath, name) => {
			const subject = matchesPath ? relativePath : name;
			return globExpression ? globExpression.test(subject) : subject.toLowerCase().includes(needle);
		};
		const target = resolvePath(args.path ?? ".");
		const safeDisplayPath = escapeDirectoryLabel(relativeName(target) || ".");
		await assertPath(target);
		let targetEntry;
		try {
			targetEntry = await lstat(target);
		} catch (error) {
			if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw new Error(`Path does not exist: ${JSON.stringify(safeDisplayPath)}.`);
			throw error;
		}
		if (!targetEntry.isDirectory() || targetEntry.isSymbolicLink()) throw new Error("find_files requires a directory path.");
		if (!isWithinRoot(await realpath(target))) throw new Error("Path resolved outside the current workspace.");

		const results = [];
		let outputBytes = 0;
		let visitedEntries = 0;
		let stopReason = "";
		async function visit(directoryPath) {
			let entries;
			try {
				entries = await readdir(directoryPath, { withFileTypes: true });
			} catch {
				return;
			}
			entries = entries.filter((entry) => !(entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())));
			entries.sort((left, right) => left.name.localeCompare(right.name));
			for (const entry of entries) {
				if (stopReason) return;
				if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) continue;
				if (visitedEntries >= MAX_SEARCH_FILES) {
					stopReason = "entries";
					return;
				}
				visitedEntries += 1;
				const childPath = join(directoryPath, entry.name);
				const relativePath = relativeName(childPath);
				const wanted = type === "any" || (type === "directory") === entry.isDirectory();
				if (wanted && matches(relativePath, entry.name)) {
					const line = `${escapeDirectoryLabel(relativePath)}${entry.isDirectory() ? "/" : ""}`;
					const lineBytes = Buffer.byteLength(line, "utf8") + 1;
					if (outputBytes + lineBytes > MAX_SEARCH_OUTPUT_BYTES - 512) {
						stopReason = "bytes";
						return;
					}
					results.push(line);
					outputBytes += lineBytes;
					if (results.length >= limit) {
						stopReason = "limit";
						return;
					}
				}
				if (entry.isDirectory()) await visit(childPath);
			}
		}
		await visit(target);

		const summary = `${results.length} path${results.length === 1 ? "" : "s"} · ${visitedEntries} entries checked`;
		const outputLines = [`Find ${JSON.stringify(pattern)} in ${JSON.stringify(safeDisplayPath)}: ${summary}`];
		if (results.length === 0) outputLines.push("(no matching paths)");
		outputLines.push(...results);
		if (stopReason === "limit") outputLines.push(`[Stopped at ${limit} paths. Narrow pattern or path, or raise limit.]`);
		else if (stopReason === "bytes") outputLines.push(`[Output capped at ${MAX_SEARCH_OUTPUT_BYTES} bytes. Narrow pattern or path.]`);
		else if (stopReason === "entries") outputLines.push(`[Stopped after checking ${MAX_SEARCH_FILES} entries. Narrow path.]`);
		return {
			toolText: outputLines.join("\n"),
			displayText: `Found in ${JSON.stringify(safeDisplayPath)} · ${summary}${stopReason ? " · truncated" : ""}`,
		};
	}

	async function readFileTool(args, { imageEnabled = false } = {}) {
		const target = resolvePath(args.path, { allowOutside: true });
		const { buffer } = await readRegularBuffer(target, "read_file", { allowOutside: true });
		const imageMimeType = detectImageMimeType(buffer);
		if (imageMimeType) {
			if (!imageEnabled) throw new Error("The configured model does not accept images.");
			return {
				toolText: `Read image file [${imageMimeType}] ${args.path}`,
				image: { path: args.path, mimeType: imageMimeType, data: buffer.toString("base64") },
			};
		}
		if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(args.path)) {
			throw new Error("Image format not recognized. Supported images are PNG, JPEG, GIF, and WebP.");
		}
		const content = decodeText(buffer, "read_file");
		const lines = content.split("\n");
		const offset = args.offset ?? 1;
		const column = args.column ?? 1;
		const limit = Math.min(args.limit ?? MAX_READ_LINES, MAX_READ_LINES);
		if (!Number.isInteger(offset) || offset < 1) throw new Error("offset must be an integer of at least 1.");
		if (!Number.isInteger(column) || column < 1) throw new Error("column must be an integer of at least 1.");
		if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be an integer of at least 1.");
		if (offset > lines.length) throw new Error(`offset is beyond the end of the file (${lines.length} lines).`);
		let output = "";
		let outputBytes = 0;
		let returnedLines = 0;
		const contentBudget = MAX_READ_OUTPUT_BYTES - 160;
		for (let lineIndex = offset - 1; lineIndex < Math.min(lines.length, offset - 1 + limit); lineIndex += 1) {
			const line = lines[lineIndex];
			const startColumn = lineIndex === offset - 1 ? column : 1;
			const prefix = returnedLines === 0 ? "" : "\n";
			let fragment = "";
			let fragmentBytes = 0;
			let currentColumn = 1;
			for (const character of line) {
				if (currentColumn < startColumn) {
					currentColumn += 1;
					continue;
				}
				const characterBytes = Buffer.byteLength(character, "utf8");
				if (outputBytes + Buffer.byteLength(prefix) + fragmentBytes + characterBytes > contentBudget) {
					output += `${prefix}${fragment}`;
					return `${output}\n\n[Read stopped at the output limit. Continue with offset=${lineIndex + 1}, column=${currentColumn}.]`;
				}
				fragment += character;
				fragmentBytes += characterBytes;
				currentColumn += 1;
			}
			if (startColumn > currentColumn) throw new Error(`column is beyond the end of line ${lineIndex + 1}.`);
			if (outputBytes + Buffer.byteLength(prefix) + fragmentBytes > contentBudget) {
				return `${output}\n\n[Read stopped at the output limit. Continue with offset=${lineIndex + 1}, column=${startColumn}.]`;
			}
			output += `${prefix}${fragment}`;
			outputBytes += Buffer.byteLength(prefix) + fragmentBytes;
			returnedLines += 1;
		}
		const nextOffset = offset + returnedLines;
		if (nextOffset <= lines.length) output += `\n\n[${lines.length - nextOffset + 1} more lines. Continue with offset=${nextOffset}.]`;
		return output;
	}

	// One replacement (old_text/new_text) or several applied in order (edits); all succeed or nothing is written.
	async function editFileTool(args) {
		const { target, entry, changed, edits, tolerantEdits } = await computeEdit(args);
		await writeAtomically(target, changed, entry);
		await verifyWrittenText(target, changed);
		const count = edits.length > 1 ? ` (${edits.length} edits)` : "";
		const tolerance = tolerantEdits.length === 0
			? ""
			: ` ${edits.length > 1 ? `Edits ${tolerantEdits.join(", ")} matched` : "old_text matched"} only after ignoring whitespace or line-ending differences; the file's own indentation and line endings were kept.`;
		return `Updated ${args.path}${count}.${tolerance}`;
	}

	// The contents edit_file would write, without writing them; used to show a diff before approval.
	async function previewEdit(args) {
		const { content, changed } = await computeEdit(args);
		return { before: content, after: changed };
	}

	async function computeEdit(args) {
		const hasSingle = args.old_text !== undefined || args.new_text !== undefined;
		if (args.edits !== undefined && hasSingle) throw new Error("Use either old_text/new_text or edits, not both.");
		if (args.edits === undefined && !hasSingle) throw new Error("edit_file needs old_text and new_text for one replacement, or edits for several; none were given.");
		const edits = args.edits ?? [{ old_text: args.old_text, new_text: args.new_text }];
		if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX_EDITS_PER_CALL) {
			throw new Error(`edits must be a non-empty array of at most ${MAX_EDITS_PER_CALL} items.`);
		}
		for (const [index, edit] of edits.entries()) {
			const label = edits.length > 1 ? `edits[${index}].` : "";
			if (typeof edit?.old_text !== "string" || edit.old_text.length === 0) throw new Error(`${label}old_text must be a non-empty string.`);
			if (typeof edit.new_text !== "string") throw new Error(`${label}new_text must be a string.`);
			if (Buffer.byteLength(edit.old_text, "utf8") > MAX_WRITE_BYTES || Buffer.byteLength(edit.new_text, "utf8") > MAX_WRITE_BYTES) {
				throw new Error(`old_text and new_text must each fit within the ${MAX_WRITE_BYTES} byte edit limit.`);
			}
		}
		const target = resolvePath(args.path);
		const { content, entry } = await readText(target, "edit_file");
		let changed = content;
		const tolerantEdits = [];
		for (const [index, edit] of edits.entries()) {
			const label = edits.length > 1 ? `edits[${index}].old_text` : "old_text";
			try {
				const result = applyTextEdit(changed, edit.old_text, edit.new_text);
				changed = result.content;
				if (result.tolerant) tolerantEdits.push(index);
			} catch (error) {
				if (error?.reason === "ambiguous") throw new Error(`${label} occurs more than once in ${args.path}; no changes were made. Reread this path with read_file and choose a unique exact text block.`);
				const detail = describeEditMismatch(changed, edit.old_text, label);
				throw new Error(`${label} was not found in ${args.path}${edits.length > 1 && index > 0 ? " after the earlier edits" : ""}; no changes were made. ${detail}`);
			}
		}
		if (Buffer.byteLength(changed, "utf8") > MAX_WRITE_BYTES) throw new Error(`The edited file would exceed the ${MAX_WRITE_BYTES} byte write limit.`);
		return { target, entry, content, changed, edits, tolerantEdits };
	}

	async function writeFileTool(args) {
		if (typeof args.content !== "string") throw new Error("content must be a string.");
		if (Buffer.byteLength(args.content, "utf8") > MAX_WRITE_BYTES) throw new Error(`File content exceeds the ${MAX_WRITE_BYTES} byte write limit.`);
		const target = resolvePath(args.path);
		await assertPath(target);
		await mkdir(dirname(target), { recursive: true });
		await assertPath(target);
		let previousEntry;
		try {
			previousEntry = await lstat(target);
			if (previousEntry.isSymbolicLink()) throw new Error("Symbolic links and junctions are blocked to keep file access inside the workspace.");
			if (previousEntry.isDirectory()) throw new Error("The target path is a directory.");
			if (!previousEntry.isFile()) throw new Error("Only regular files can be overwritten.");
			if (previousEntry.nlink > 1) throw new Error("Hard-linked files are blocked to keep access inside the workspace.");
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
		await writeAtomically(target, args.content, previousEntry);
		await verifyWrittenText(target, args.content);
		return `Wrote ${args.path}.`;
	}

	async function deleteFileTool(args) {
		const target = resolvePath(args.path);
		await assertPath(target);
		const entry = await lstat(target);
		if (entry.isDirectory()) throw new Error("Directories cannot be deleted. delete_file removes files only.");
		if (entry.isSymbolicLink()) throw new Error("Symbolic links and junctions are blocked to keep file access inside the workspace.");
		if (!entry.isFile()) throw new Error("Only regular files can be deleted.");
		if (entry.nlink > 1) throw new Error("Hard-linked files are blocked to keep access inside the workspace.");
		if (!isWithinRoot(await realpath(dirname(target)))) throw new Error("Parent directory resolved outside the current workspace.");
		const current = await lstat(target);
		if (!current.isFile() || !sameVersion(entry, current)) throw new Error("The file changed before it could be deleted.");
		await unlink(target);
		return `Deleted ${args.path}.`;
	}

	async function validateDeletableDirectory(directoryPath) {
		const entry = await lstat(directoryPath);
		if (entry.isSymbolicLink()) throw new Error("Symbolic links and junctions are blocked inside deletable directories.");
		if (entry.isDirectory()) {
			for (const child of await readdir(directoryPath, { withFileTypes: true })) await validateDeletableDirectory(join(directoryPath, child.name));
			return;
		}
		if (!entry.isFile()) throw new Error("Directories containing special files cannot be deleted.");
		if (entry.nlink > 1) throw new Error("Hard-linked files are blocked to keep access inside the workspace.");
	}

	async function deleteDirectoryTool(args) {
		const target = resolvePath(args.path);
		const isRoot = process.platform === "win32" ? target.toLowerCase() === rootDirectory.toLowerCase() : target === rootDirectory;
		if (isRoot) throw new Error("The workspace root cannot be deleted.");
		await assertPath(target);
		const entry = await lstat(target);
		if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("delete_directory only works on a regular subdirectory.");
		await validateDeletableDirectory(target);
		if (!isWithinRoot(await realpath(target))) throw new Error("Directory resolved outside the current workspace.");
		const current = await lstat(target);
		if (!current.isDirectory() || !sameFile(entry, current)) throw new Error("The directory changed before it could be deleted.");
		await rm(target, { recursive: true, force: false, maxRetries: 2, retryDelay: 100 });
		return `Deleted directory ${args.path} and its contents.`;
	}

	async function refreshInventory({ includeSnapshot = listLimit !== 0, listLimitOverride = listLimit } = {}) {
		// A disabled prompt inventory still needs a bounded local file index for @ autocomplete.
		const traversalLimit = listLimitOverride === 0 && !includeSnapshot ? -1 : listLimitOverride;
		const lines = includeSnapshot ? [
			"## Workspace inventory (paths only; generated directories excluded)",
			`Per-directory limit: ${listLimitOverride === -1 ? "unlimited" : listLimitOverride}`,
		] : [];
		const filePaths = [];
		let omittedEntries = 0;
		let visitedEntries = 0;
		let listedChars = lines.join("\n").length;
		let inventoryFull = false;
		function addLine(line) {
			if (!includeSnapshot) return;
			if (listedChars + line.length + 1 > MAX_INVENTORY_CHARS) {
				inventoryFull = true;
				return;
			}
			lines.push(line);
			listedChars += line.length + 1;
		}
		async function appendDirectory(directoryPath, indent) {
			if ((includeSnapshot && inventoryFull) || visitedEntries >= MAX_INVENTORY_ENTRIES) return;
			let entries;
			try {
				entries = await readdir(directoryPath, { withFileTypes: true });
			} catch (error) {
				addLine(`${indent}[Could not list this directory: ${error?.code || "access error"}]`);
				return;
			}
			entries = entries.filter((entry) => !(entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())));
			entries.sort((left, right) => left.name.localeCompare(right.name));
			const visibleEntries = traversalLimit === -1 ? entries : entries.slice(0, traversalLimit);
			omittedEntries += entries.length - visibleEntries.length;
			for (const entry of visibleEntries) {
				if ((includeSnapshot && inventoryFull) || visitedEntries >= MAX_INVENTORY_ENTRIES) {
					inventoryFull = true;
					break;
				}
				visitedEntries += 1;
				const childPath = join(directoryPath, entry.name);
				if (entry.isSymbolicLink()) {
					addLine(`${indent}[LINK, not traversed] ${entry.name}`);
				} else if (entry.isDirectory()) {
					addLine(`${indent}[DIR] ${entry.name}/`);
					await appendDirectory(childPath, `${indent}  `);
				} else if (entry.isFile()) {
					filePaths.push(relativeName(childPath));
					addLine(`${indent}[FILE] ${entry.name}`);
				} else {
					addLine(`${indent}[SPECIAL, not readable] ${entry.name}`);
				}
			}
		}
		if (traversalLimit !== 0) await appendDirectory(rootDirectory, "");
		if (includeSnapshot && omittedEntries > 0) lines.push(`[${omittedEntries} entries omitted by WORKSPACE_LIST_LIMIT]`);
		if (includeSnapshot && inventoryFull) lines.push(`[Inventory stopped at ${MAX_INVENTORY_ENTRIES} entries or ${MAX_INVENTORY_CHARS} characters.]`);
		let guidance = "";
		let agentsContent = "";
		let agentsExists = false;
		try {
			const target = join(rootDirectory, "AGENTS.md");
			await assertPath(target);
			const entry = await lstat(target);
			if (!entry.isFile() || entry.nlink > 1) {
				guidance = "## AGENTS.md project guidance\nAGENTS.md is not a regular unlinked file and could not be loaded.";
			} else if (entry.size > MAX_AGENTS_BYTES) {
				guidance = `## AGENTS.md project guidance\nAGENTS.md exceeds the ${MAX_AGENTS_BYTES} byte limit.`;
			} else {
				const { buffer } = await readRegularBuffer(target, "AGENTS.md");
				if (buffer.length > MAX_AGENTS_BYTES) throw new Error("AGENTS.md grew beyond its size limit.");
				agentsContent = decodeText(buffer, "AGENTS.md");
				agentsExists = true;
				guidance = `## AGENTS.md project guidance (reloaded before each model request)\n${agentsContent}`;
			}
		} catch (error) {
			if (error?.code !== "ENOENT") guidance = `## AGENTS.md project guidance\nCould not load AGENTS.md: ${error?.code || error.message}`;
		}
		return {
			snapshot: includeSnapshot ? lines.join("\n") : "",
			files: filePaths.sort((left, right) => left.localeCompare(right)),
			agentsContext: guidance,
			agentsContent,
			agentsExists,
		};
	}

	return {
		rootDirectory,
		workspaceName,
		resolvePath,
		outsidePath,
		assertPath,
		listDirectory: listDirectoryTool,
		searchFiles: searchFilesTool,
		findFiles: findFilesTool,
		readFile: readFileTool,
		readRawFile,
		snapshotFile,
		restoreFile,
		editFile: editFileTool,
		previewEdit,
		writeFile: writeFileTool,
		deleteFile: deleteFileTool,
		deleteDirectory: deleteDirectoryTool,
		refreshInventory,
	};
}
