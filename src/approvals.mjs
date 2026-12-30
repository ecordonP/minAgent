import { CHANGE_VIEW_MAX_LINES } from "./change-view.mjs";
import { formatLineDiff } from "./diff.mjs";
import { t } from "./i18n.mjs";
import { approvalPreview } from "./secrets.mjs";

// User approvals for file changes (EDIT_MODE=ask) and MCP calls, plus the "always" choices that last until exit.
// getTerminal() returns the readline interface used to ask; terminalCommands is the set of command texts that
// terminal-command.mjs may run without asking again.
// isYolo() says whether YOLO mode is on: then file changes, which never leave the workspace, are not asked about.
// skillsMode and mcpMode (SKILLS_MODE, MCP_MODE) are auto (no question) or ask.
export function createApprovals({ ui, workspaceAccess, getTerminal, editMode = "auto", skillsMode = "auto", mcpMode = "ask", isYolo = () => false }) {
	const { print, uiPrint, uiText, formatDiffLines } = ui;
	let currentEditMode = editMode;
	const approvedMcpTools = new Set();
	const approvedSkills = new Set();
	const approvedOutsideFiles = new Set();
	const terminalCommands = new Set();

	function requireTerminal(purpose) {
		const terminal = getTerminal();
		if (!terminal) throw new Error(`Cannot request ${purpose} approval outside the interactive terminal.`);
		return terminal;
	}

	// EDIT_MODE=ask: shows what the tool would change and asks before anything is written.
	// Other text than y/n/a is passed to the model as feedback so it can revise the change.
	async function requestChange(name, args) {
		const terminal = requireTerminal("edit");
		if (typeof args.path !== "string") return { denial: null, diffShown: false };
		let diff = null;
		let description;
		if (name === "edit_file" || name === "write_file") {
			const decode = (buffer) => new TextDecoder("utf-8", { fatal: true }).decode(buffer);
			let before = null;
			let after;
			if (name === "edit_file") {
				({ before, after } = await workspaceAccess.previewEdit(args));
			} else {
				const current = await workspaceAccess.snapshotFile(args.path).catch(() => null);
				try {
					before = current ? decode(current) : null;
				} catch {
					before = undefined;
				}
				after = typeof args.content === "string" ? args.content : "";
			}
			if (before !== undefined) diff = formatLineDiff(before ?? "", after, { context: 3, maxLines: CHANGE_VIEW_MAX_LINES });
			description = t(name === "edit_file" ? "approve.change.edit" : before === null ? "approve.change.create" : "approve.change.replace");
		} else {
			description = t(name === "delete_file" ? "approve.change.deleteFile" : "approve.change.deleteDirectory");
		}
		print("");
		uiPrint(`${uiText(t("approve.editRequested"), "warning", true)} ${uiText(description, "pale", true)} ${uiText(args.path, "pale")}${diff ? uiText(` · +${diff.added} -${diff.removed}`, "muted") : ""}`);
		if (diff) for (const line of formatDiffLines(diff.lines)) uiPrint(line);
		const answer = (await terminal.question(t("approve.editQuestion"))).trim();
		const normalized = answer.toLowerCase();
		if (["y", "yes", "s", "si", "sí"].includes(normalized)) return { denial: null, diffShown: Boolean(diff) };
		if (["a", "always", "siempre"].includes(normalized)) {
			currentEditMode = "auto";
			uiPrint(uiText(t("approve.editOff"), "muted"));
			return { denial: null, diffShown: Boolean(diff) };
		}
		if (["", "n", "no"].includes(normalized)) return { denial: `Permission denied by the user. The change to ${args.path} was not applied.` };
		return { denial: `The user rejected this change to ${args.path} (not applied) with feedback: ${answer}` };
	}

	// Returns null when the MCP call may run, or the denial text for the model.
	async function approveMcpCall(name, toolLabel, args) {
		if (mcpMode === "auto") return null;
		if (approvedMcpTools.has(name)) {
			uiPrint(uiText(t("approve.mcpAllowed", { tool: toolLabel }), "muted"));
			return null;
		}
		const terminal = requireTerminal("MCP tool");
		const preview = approvalPreview(args, 8000);
		if (preview.includes("[preview truncated]")) throw new Error("MCP arguments exceed the approval preview limit; the call was not run.");
		print("");
		uiPrint(`${uiText(t("approve.mcpRequested"), "warning", true)} ${uiText(toolLabel, "pale")}`);
		uiPrint(`${uiText(t("approve.arguments"), "muted")} ${uiText(preview, "pale")}`);
		const answer = (await terminal.question(t("approve.mcpQuestion"))).trim().toLowerCase();
		if (["a", "always", "siempre"].includes(answer)) approvedMcpTools.add(name);
		else if (!["y", "yes", "s", "si", "sí"].includes(answer)) return "MCP call denied by the user; it was not executed.";
		return null;
	}

	// Asks before read_file opens a file outside the workspace, in every mode: file contents could tell the model to
	// read private files. Returns null when the read may run, or the denial text for the model.
	async function approveOutsideRead(path) {
		if (approvedOutsideFiles.has(path)) return null;
		const terminal = requireTerminal("outside file");
		print("");
		uiPrint(`${uiText(t("approve.outsideRequested"), "warning", true)} ${uiText(JSON.stringify(path), "pale")}`);
		const answer = (await terminal.question(t("approve.outsideQuestion"))).trim().toLowerCase();
		if (["a", "always", "siempre"].includes(answer)) approvedOutsideFiles.add(path);
		else if (!["y", "yes", "s", "si", "sí"].includes(answer)) return `Permission denied by the user. ${path} is outside the workspace and was not read.`;
		return null;
	}

	// Asks in every mode, also YOLO: local servers run outside the sandbox. Returns null, or the denial text for the model.
	async function approveLocalPorts(ports) {
		const terminal = requireTerminal("local server");
		print("");
		uiPrint(`${uiText(t("approve.localhostRequested"), "warning", true)} ${uiText(ports.join(", "), "pale")}`);
		uiPrint(uiText(t("localhost.risk"), "warning"));
		const answer = (await terminal.question(t("approve.localhostQuestion"))).trim().toLowerCase();
		return ["y", "yes", "s", "si", "sí"].includes(answer) ? null : "Permission denied by the user. The local servers stay closed to your commands.";
	}

	// SKILLS_MODE=ask: asks before skill instructions or a skill resource enter the context. Returns null when the
	// call may run, or the denial text for the model.
	async function approveSkillCall(name, args) {
		if (skillsMode !== "ask") return null;
		const skill = String(args?.name ?? "");
		if (approvedSkills.has(skill)) {
			uiPrint(uiText(t("approve.skillAllowed", { skill: approvalPreview(skill, 200) }), "muted"));
			return null;
		}
		const terminal = requireTerminal("skill");
		const resource = typeof args?.path === "string" && args.path ? args.path : null;
		const action = resource ? `${t("approve.skillResource")} ${approvalPreview(`${skill}/${resource}`, 400)}` : `${t("approve.skillLoad")} ${approvalPreview(skill, 200)}`;
		print("");
		uiPrint(`${uiText(t("approve.skillRequested"), "warning", true)} ${uiText(action, "pale")}`);
		const answer = (await terminal.question(t("approve.skillQuestion"))).trim().toLowerCase();
		if (["a", "always", "siempre"].includes(answer)) approvedSkills.add(skill);
		else if (!["y", "yes", "s", "si", "sí"].includes(answer)) return `Permission denied by the user. ${name} for skill ${skill} was not run.`;
		return null;
	}

	return {
		get editMode() {
			return isYolo() ? "auto" : currentEditMode;
		},
		requestChange,
		approveMcpCall,
		approveOutsideRead,
		approveLocalPorts,
		approveSkillCall,
		isMcpToolAllowed: (name) => approvedMcpTools.has(name),
		isSkillAllowed: (name) => approvedSkills.has(name),
		terminalCommands,
	};
}
