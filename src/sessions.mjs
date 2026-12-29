import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SESSION_VERSION = 1;
const MAX_SAVED_SESSIONS = 30;
const MAX_SESSION_BYTES = 32 * 1024 * 1024;
const SESSION_ID_PATTERN = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const VALID_ROLES = new Set(["user", "assistant", "tool"]);

// Folder name for one workspace's saved data (sessions, input history).
export function workspaceKey(rootDirectory, platform = process.platform) {
	const normalized = platform === "win32" ? rootDirectory.toLowerCase() : rootDirectory;
	return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function newSessionId(date) {
	const stamp = date.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
	return `${stamp}-${randomBytes(3).toString("hex")}`;
}

// Images are replaced by a note so saved sessions stay small; the paths remain in the text.
function withoutImages(message) {
	if (!Array.isArray(message.content)) return message;
	return {
		...message,
		content: message.content.map((part) => part?.type === "image_url" ? { type: "text", text: "[Image omitted from saved session]" } : part),
	};
}

function messageText(message) {
	if (typeof message?.content === "string") return message.content;
	if (Array.isArray(message?.content)) return message.content.filter((part) => part?.type === "text").map((part) => part.text).join(" ");
	return "";
}

export function sessionTitle(messages) {
	const firstUserText = messageText(messages.find((message) => message.role === "user")).replace(/\s+/g, " ").trim();
	const characters = [...firstUserText];
	return characters.length > 60 ? `${characters.slice(0, 59).join("")}…` : firstUserText || "(untitled)";
}

function validateSession(data, id) {
	if (!data || typeof data !== "object" || data.version !== SESSION_VERSION || data.id !== id) {
		throw new Error(`Saved session ${id} has an unsupported format.`);
	}
	if (!Array.isArray(data.messages) || !data.messages.every((message) => message && VALID_ROLES.has(message.role))) {
		throw new Error(`Saved session ${id} contains invalid messages.`);
	}
	if (typeof data.compactedSummary !== "string") throw new Error(`Saved session ${id} contains an invalid summary.`);
	return data;
}

export function createSessionStore({ baseDirectory, rootDirectory, platform = process.platform, now = () => new Date() }) {
	const directory = join(baseDirectory, workspaceKey(rootDirectory, platform));
	const sessionPath = (id) => {
		if (!SESSION_ID_PATTERN.test(id)) throw new Error(`Invalid session id: ${id}`);
		return join(directory, `${id}.json`);
	};

	async function readSession(id) {
		const content = await readFile(sessionPath(id), "utf8");
		if (Buffer.byteLength(content, "utf8") > MAX_SESSION_BYTES) throw new Error(`Saved session ${id} exceeds ${MAX_SESSION_BYTES} bytes.`);
		return validateSession(JSON.parse(content), id);
	}

	async function list() {
		let names;
		try {
			names = await readdir(directory);
		} catch (error) {
			if (error?.code === "ENOENT") return [];
			throw error;
		}
		const sessions = [];
		for (const name of names) {
			const id = name.replace(/\.json$/, "");
			if (!name.endsWith(".json") || !SESSION_ID_PATTERN.test(id)) continue;
			try {
				const data = await readSession(id);
				sessions.push({ id, title: data.title, model: data.model, updatedAt: data.updatedAt, messageCount: data.messages.length });
			} catch {
				// Unreadable or incompatible files are left in place and not offered for resume.
			}
		}
		return sessions.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
	}

	async function prune(keepId) {
		const sessions = await list();
		for (const session of sessions.slice(MAX_SAVED_SESSIONS)) {
			if (session.id === keepId) continue;
			try {
				await unlink(sessionPath(session.id));
			} catch {
				// Another MinAgent instance may have removed it already.
			}
		}
	}

	return {
		directory,
		create() {
			const createdAt = now();
			return { id: newSessionId(createdAt), createdAt: createdAt.toISOString() };
		},
		async save(session, { messages, compactedSummary, model, todos = [] }) {
			const conversation = messages.filter((message) => message.role !== "system");
			const data = {
				version: SESSION_VERSION,
				id: session.id,
				workspace: rootDirectory,
				model,
				createdAt: session.createdAt,
				updatedAt: now().toISOString(),
				title: sessionTitle(conversation),
				compactedSummary,
				todos,
				messages: conversation.map(withoutImages),
			};
			const content = JSON.stringify(data);
			if (Buffer.byteLength(content, "utf8") > MAX_SESSION_BYTES) throw new Error(`Session exceeds the ${MAX_SESSION_BYTES} byte save limit.`);
			await mkdir(directory, { recursive: true });
			const target = sessionPath(session.id);
			const tempPath = `${target}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
			try {
				await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
				await rename(tempPath, target);
			} catch (error) {
				await unlink(tempPath).catch(() => {});
				throw error;
			}
			await prune(session.id);
		},
		list,
		async load(reference, sessions) {
			const available = sessions ?? await list();
			const index = /^\d+$/.test(reference) ? Number(reference) - 1 : -1;
			const match = index >= 0 ? available[index] : available.find((session) => session.id === reference);
			if (!match) throw new Error(`No saved session matches ${JSON.stringify(reference)}. Run /resume to list saved sessions.`);
			return readSession(match.id);
		},
	};
}
