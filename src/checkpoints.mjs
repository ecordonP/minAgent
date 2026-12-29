import { createHash } from "node:crypto";

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_GROUPS = 20;

function digest(buffer) {
	return buffer === null ? null : createHash("sha256").update(buffer).digest("hex");
}

// Keeps the pre-turn contents of files changed by the model so /undo can restore them in memory.
export function createCheckpointStore({ workspaceAccess, platform = process.platform, maxBytes = DEFAULT_MAX_BYTES, maxGroups = DEFAULT_MAX_GROUPS }) {
	let groups = [];
	let current = null;
	const keyFor = (path) => {
		const resolved = workspaceAccess.resolvePath(path);
		return platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const groupBytes = (group) => [...group.changes.values()].reduce((sum, change) => sum + (change.before?.length ?? 0), 0);

	function trim() {
		let totalBytes = groups.reduce((sum, group) => sum + groupBytes(group), 0);
		while (groups.length > maxGroups || (groups.length > 1 && totalBytes > maxBytes)) {
			totalBytes -= groupBytes(groups.shift());
		}
	}

	return {
		beginTurn(label) {
			current = { label, changes: new Map() };
		},
		endTurn() {
			if (current?.changes.size > 0) {
				groups.push(current);
				trim();
			}
			current = null;
		},
		clear() {
			groups = [];
			current = null;
		},
		get undoableTurns() {
			return groups.length;
		},
		// Returns the file's current bytes (null when missing) plus the state /undo returns to:
		// the first capture of a path in a turn.
		async capture(path) {
			try {
				const key = keyFor(path);
				const snapshot = await workspaceAccess.snapshotFile(path);
				const existing = current?.changes.get(key);
				return { key, path, before: existing ? existing.before : snapshot, current: snapshot };
			} catch {
				// Unreadable targets (links, oversized files) cannot be checkpointed; the tool reports its own error.
				return null;
			}
		},
		// Records the change and returns the file's bytes after the tool ran (null when missing).
		async record(capture) {
			if (!capture) return undefined;
			let after;
			try {
				after = await workspaceAccess.snapshotFile(capture.path);
			} catch {
				return undefined;
			}
			if (!current) return after;
			const afterDigest = digest(after);
			const existing = current.changes.get(capture.key);
			if (existing || afterDigest !== digest(capture.before)) {
				current.changes.set(capture.key, { path: capture.path, before: capture.before, afterDigest });
			}
			return after;
		},
		async undo() {
			const group = groups.pop();
			if (!group) return null;
			const results = [];
			for (const change of [...group.changes.values()].reverse()) {
				try {
					const now = await workspaceAccess.snapshotFile(change.path);
					if (digest(now) !== change.afterDigest) {
						results.push({ path: change.path, status: "skipped", reason: "changed after the model edited it" });
						continue;
					}
					if (digest(now) === digest(change.before)) {
						results.push({ path: change.path, status: "unchanged" });
						continue;
					}
					await workspaceAccess.restoreFile(change.path, change.before);
					results.push({ path: change.path, status: change.before === null ? "removed" : now === null ? "recreated" : "restored" });
				} catch (error) {
					results.push({ path: change.path, status: "failed", reason: error instanceof Error ? error.message : String(error) });
				}
			}
			return { label: group.label, results };
		},
	};
}
