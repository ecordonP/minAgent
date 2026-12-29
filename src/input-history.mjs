import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const MAX_HISTORY_ENTRIES = 200;
// Longer entries, usually large pastes, are kept in memory for this process but not saved.
export const MAX_HISTORY_ENTRY_CHARS = 4000;

// Prompt history for one workspace, saved as a JSON array in readline's order (newest first) and format
// (a multiline entry is stored as readline keeps it). Reading or saving never throws.
export function createInputHistory(path) {
	let pendingSave = Promise.resolve();

	function savable(entries) {
		return entries.filter((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= MAX_HISTORY_ENTRY_CHARS).slice(0, MAX_HISTORY_ENTRIES);
	}

	async function load() {
		try {
			const data = JSON.parse(await readFile(path, "utf8"));
			return Array.isArray(data) ? savable(data) : [];
		} catch {
			return [];
		}
	}

	// Saves are queued so an older snapshot never overwrites a newer one.
	function save(entries) {
		const snapshot = JSON.stringify(savable(entries));
		pendingSave = pendingSave.then(async () => {
			await mkdir(dirname(path), { recursive: true });
			const temporaryPath = `${path}.${process.pid}.tmp`;
			await writeFile(temporaryPath, snapshot, { encoding: "utf8", mode: 0o600 });
			await rename(temporaryPath, path);
		}).catch(() => {});
		return pendingSave;
	}

	return { load, save };
}
