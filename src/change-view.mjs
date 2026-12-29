import { t } from "./i18n.mjs";
import { safeTerminalText } from "./terminal-text.mjs";

// Lines per change kept for the change view and the edit-approval diff.
export const CHANGE_VIEW_MAX_LINES = 400;
const MAX_REMEMBERED_CHANGES = 50;

// Change view: Ctrl+O opens it, showing the diffs of the latest turn and every later change as it happens, and closes
// it again. Output produced while a response streams waits until it ends.
// isRequestInFlight() says whether a response is streaming; promptTerminal() returns the readline interface while the
// user is typing at the prompt (so it can be redrawn), or null.
export function createChangeView({ stdout, ui, isRequestInFlight, promptTerminal }) {
	const { uiText, uiPrint, formatDiffLines } = ui;
	const state = { enabled: false, hintShown: false, turn: 0, changes: [], pendingLines: [] };

	// Prints lines triggered by a key press without breaking a streaming response or the text being typed.
	function printOutOfBand(lines) {
		if (isRequestInFlight()) {
			state.pendingLines.push(...lines);
			return;
		}
		const terminal = promptTerminal();
		if (terminal) stdout.write("\r\u001b[2K");
		for (const line of lines) uiPrint(line);
		if (terminal) terminal.prompt(true);
	}

	// Opens the change view and shows the latest turn's changes, or closes it.
	function setEnabled(enabled) {
		if (state.enabled === enabled) return;
		const lines = [];
		if (enabled) {
			const latestTurn = state.changes.at(-1)?.turn;
			const changes = state.changes.filter((change) => change.turn === latestTurn);
			const contents = changes.length > 0 ? t("changes.count", { count: changes.length }) : t("changes.none");
			lines.push("", uiText(t("changes.open", { contents }), "magenta", true));
			for (const change of changes) {
				lines.push(`${uiText("  ●", "cyan")} ${uiText(change.summary, "pale")}`);
				lines.push(...formatDiffLines(change.lines));
			}
		} else {
			lines.push(uiText(t("changes.closed"), "muted"));
		}
		state.enabled = enabled;
		state.hintShown = true;
		printOutOfBand(lines);
	}

	// Shows a tool result; results with a diff are remembered for the view and printed while it is open.
	function printToolResult(name, args, result) {
		if (result && typeof result === "object" && "toolText" in result) {
			const displayText = safeTerminalText(result.displayText ?? result.toolText).slice(0, 3000);
			uiPrint(`  ${uiText("└─", "cyan")} ${uiText(displayText, "pale")}`);
			if (!result.displayText && displayText.length < result.toolText.length) {
				uiPrint(uiText(t("tool.truncatedForModel"), "muted"));
			}
			if (Array.isArray(result.diffLines)) {
				const change = { turn: state.turn, path: String(args.path ?? ""), summary: displayText, lines: result.diffLines };
				state.changes.push(change);
				if (state.changes.length > MAX_REMEMBERED_CHANGES) state.changes.shift();
				if (state.enabled && !result.diffShown) {
					for (const line of formatDiffLines(change.lines)) uiPrint(line);
				} else if (!state.hintShown) {
					state.hintShown = true;
					uiPrint(uiText(t("changes.hint"), "muted"));
				}
			}
			return;
		}
		const text = String(result);
		if (text.startsWith("Error:")) {
			uiPrint(`  ${uiText("└─", "error")} ${uiText(text, "error")}`);
			return;
		}
		if (name === "read_file") {
			uiPrint(`  ${uiText("└─", "cyan")} ${uiText(t("tool.fileRead"), "muted")} ${uiText(args.path, "pale")}`);
			return;
		}
		// The progress lines already showed each subagent; the reports are for the model.
		if (name === "explore") return;
		if (name === "update_todos") {
			const items = text.split("\n").filter((line) => /^\[[ >x]\] /.test(line));
			const heading = items.length === 0 ? t("todos.cleared") : t("todos.updated", { done: items.filter((item) => item.startsWith("[x]")).length, total: items.length });
			uiPrint(`  ${uiText("└─", "cyan")} ${uiText(heading, "muted")}`);
			const colors = { "[x]": "muted", "[>]": "cyan", "[ ]": "pale" };
			for (const item of items) uiPrint(`     ${uiText(item, colors[item.slice(0, 3)] ?? "muted")}`);
			return;
		}
		if (name === "run_terminal" || name === "check_process") {
			const shown = safeTerminalText(text).slice(0, 3000);
			uiPrint(`  ${uiText("└─", "cyan")} ${uiText(t("tool.commandOutput"), "muted")}`);
			for (const line of shown.split(/\r?\n/)) uiPrint(`     ${uiText(line, "pale")}`);
			if (shown.length < text.length) uiPrint(uiText(t("tool.truncatedAvailable"), "muted"));
			return;
		}
		uiPrint(`  ${uiText("└─", "cyan")} ${uiText(text, "pale")}`);
	}

	return {
		get enabled() {
			return state.enabled;
		},
		get changeCount() {
			return state.changes.length;
		},
		// Changes recorded after this call belong to a new turn.
		beginTurn() {
			state.turn += 1;
		},
		toggle() {
			setEnabled(!state.enabled);
		},
		setEnabled,
		// Prints output that waited for a streaming response to end.
		flush() {
			if (state.pendingLines.length === 0) return;
			for (const line of state.pendingLines.splice(0)) uiPrint(line);
		},
		printToolResult,
		// Hint for the status line before each prompt ("" when there is nothing to show).
		statusHint() {
			if (state.enabled) return t("changes.statusHide");
			return state.changes.length > 0 ? t("changes.statusShow", { count: state.changes.length }) : "";
		},
		// Hint for the activity line, or null.
		activityHint() {
			if (state.enabled) return t("changes.activityHide");
			return state.changes.length > 0 ? t("changes.activityShow") : null;
		},
	};
}
