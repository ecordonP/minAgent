import { AUTOCOMPLETE_PANEL_ROWS, formatAutocompletePanel } from "./editor.mjs";
import { resetPromptRows } from "./readline-adapter.mjs";
import { t } from "./i18n.mjs";
import { approvalPreview } from "./secrets.mjs";
import { safeTerminalText, terminalRowsForInput, terminalTextWidth, truncateTerminalText, wrapMessage } from "./terminal-text.mjs";

export const UI_COLORS = {
	cyan: [31, 226, 220],
	magenta: [255, 48, 167],
	pale: [226, 239, 241],
	muted: [130, 153, 164],
	warning: [255, 177, 109],
	error: [255, 108, 132],
	added: [124, 222, 146],
	yolo: [255, 140, 140],
	persistent: [140, 190, 255],
	userBackground: [18, 49, 58],
	assistantBackground: [13, 21, 35],
};

// Tools with their own header label (i18n.mjs "tool.<name>"); others show "Tool <name>".
const LABELED_TOOLS = new Set(["list_directory", "search_files", "find_files", "read_file", "edit_file", "write_file", "delete_file", "delete_directory", "run_terminal", "check_process", "open_local_servers", "explore", "update_todos", "read_plan", "write_plan", "verify"]);

export function tokenCount(value) {
	return new Intl.NumberFormat("en-US").format(Math.max(0, Math.round(value)));
}

export function usageMeter(percent, width = 20) {
	const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
	return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

// Terminal presentation only: every function receives the data it shows, and colors follow getUseColor().
export function createUi({ stdout, getUseColor }) {
	function print(value) {
		stdout.write(`${safeTerminalText(value)}\n`);
	}

	function uiText(value, color = "pale", bold = false) {
		const safe = safeTerminalText(value);
		if (!getUseColor()) return safe;
		const [red, green, blue] = UI_COLORS[color] ?? UI_COLORS.pale;
		return `\u001b[${bold ? "1;" : ""}38;2;${red};${green};${blue}m${safe}\u001b[0m`;
	}

	function uiPrint(value) {
		stdout.write(`${value}${getUseColor() ? "\u001b[0m" : ""}\n`);
	}

	function uiBubbleText(value, foreground, background) {
		const safe = safeTerminalText(value);
		if (!getUseColor()) return safe;
		const [fr, fg, fb] = UI_COLORS[foreground] ?? UI_COLORS.pale;
		const [br, bg, bb] = UI_COLORS[background] ?? UI_COLORS.assistantBackground;
		return `\u001b[38;2;${fr};${fg};${fb};48;2;${br};${bg};${bb}m${safe}\u001b[0m`;
	}

	function clearSubmittedInput(input, promptWidth, renderedRows) {
		const rows = Number.isInteger(renderedRows) && renderedRows > 0
			? renderedRows
			: terminalRowsForInput(input, promptWidth, stdout.columns || 80);
		stdout.write(`\u001b[${rows}A\r\u001b[0J`);
	}

	function printUserBubble(text) {
		const columns = stdout.columns || 80;
		const maxContentWidth = Math.max(4, Math.min(66, columns - 8));
		const lines = wrapMessage(text, maxContentWidth);
		const title = `╭─ ${t("bubble.user")} `;
		// Wide enough for the title and the closing corner, even for short messages.
		const contentWidth = Math.max(terminalTextWidth(title) - 3, ...lines.map(terminalTextWidth));
		const outerWidth = contentWidth + 4;
		const indent = " ".repeat(Math.max(0, columns - outerWidth));
		const titleFill = Math.max(0, outerWidth - terminalTextWidth(title) - 1);
		uiPrint(`${indent}${uiText(title, "magenta", true)}${uiText("─".repeat(titleFill) + "╮", "magenta")}`);
		for (const line of lines) {
			const padding = " ".repeat(Math.max(0, contentWidth - terminalTextWidth(line)));
			uiPrint(`${indent}${uiText("│", "magenta")}${uiBubbleText(` ${line}${padding} `, "pale", "userBackground")}${uiText("│", "magenta")}`);
		}
		uiPrint(`${indent}${uiText(`╰${"─".repeat(contentWidth + 2)}╯`, "magenta")}`);
	}

	function printError(error) {
		const text = safeTerminalText(error instanceof Error ? error.message : String(error));
		const errorWidth = Math.max(4, (stdout.columns || 80) - 4);
		print("");
		uiPrint(uiText("╭─ ERROR", "error", true));
		for (const sourceLine of text.split(/\r?\n/)) {
			for (const line of wrapMessage(sourceLine, errorWidth)) uiPrint(`${uiText("│", "error")} ${uiText(line, "pale")}`);
		}
		uiPrint(uiText(`╰${"─".repeat(Math.max(8, errorWidth))}`, "error"));
	}

	// rows: [label, value] pairs shown in the startup panel, followed by the key hints.
	function printStartupPanel(rows) {
		print("");
		// Labels are padded to the longest one, which depends on UI_LANGUAGE.
		const labelWidth = Math.max(10, ...rows.map(([label]) => terminalTextWidth(label)));
		const padLabel = (label) => `${label}${" ".repeat(Math.max(0, labelWidth - terminalTextWidth(label)))}`;
		const contents = [t("panel.session"), ...rows.map(([label, value]) => `${padLabel(label)} ${value}`)];
		const maxInnerWidth = Math.max(4, (stdout.columns || 80) - 4);
		const innerWidth = Math.min(maxInnerWidth, Math.max(4, ...contents.map(terminalTextWidth)));
		const edge = (left, right) => `${left}${"─".repeat(innerWidth + 2)}${right}`;
		const panelLine = (content, color = "pale") => {
			for (const line of wrapMessage(content, innerWidth)) {
				const padding = " ".repeat(Math.max(0, innerWidth - terminalTextWidth(line)));
				uiPrint(`${uiText("│", "cyan")} ${uiText(line, color)}${padding} ${uiText("│", "cyan")}`);
			}
		};
		uiPrint(uiText(edge("╭", "╮"), "cyan"));
		panelLine(contents[0], "magenta");
		for (const [label, value] of rows) {
			const content = `${padLabel(label)} ${value}`;
			if (terminalTextWidth(content) <= innerWidth) {
				const padding = " ".repeat(Math.max(0, innerWidth - terminalTextWidth(content)));
				uiPrint(`${uiText("│", "cyan")} ${uiText(padLabel(label), "muted")} ${uiText(value, "pale")}${padding} ${uiText("│", "cyan")}`);
			} else {
				panelLine(label.trimEnd(), "muted");
				panelLine(`  ${value}`, "pale");
			}
		}
		uiPrint(uiText(edge("╰", "╯"), "cyan"));
		// Keys keep their colors and the words between them are muted, in whatever order the language puts them.
		const keys = { tab: uiText("Tab", "pale", true), bang: uiText("!", "warning", true), slash: uiText("/", "magenta", true), at: uiText("@", "cyan", true), ctrlJ: uiText("Ctrl+J", "pale", true), esc: uiText("Esc", "pale", true) };
		uiPrint(t("panel.keys").split(/(\{\w+\})/).map((part) => {
			const key = part.match(/^\{(\w+)\}$/)?.[1];
			return key ? keys[key] : part.trim() ? uiText(part, "muted") : part;
		}).join(""));
	}

	function printTurnStatus({ model, used, percent, contextWindow, modes, changeHint }) {
		const context = t("status.context", { used: tokenCount(used), window: tokenCount(contextWindow), percent: percent.toFixed(1), meter: usageMeter(percent) });
		uiPrint("");
		uiPrint(`${uiText("◆", "magenta")} ${uiText(model, "pale", true)}  ${uiText(context, "cyan")}`);
		uiPrint(`${uiText(modes, "muted")}${uiText(changeHint, "cyan")}`);
	}

	// mcpTool is the MCP lookup entry for name, when the tool comes from an MCP server.
	function printToolStart(name, args, mcpTool) {
		const searchSubject = () => t("tool.searchSubject", { pattern: JSON.stringify(String(args.pattern ?? "")), path: typeof args.path === "string" ? args.path : "." });
		const subject = name === "find_files" ? searchSubject()
			: name === "search_files" ? `${searchSubject()}${typeof args.glob === "string" ? ` (${args.glob})` : ""}`
			: typeof args.path === "string" ? args.path : name === "list_directory" ? "." : typeof args.command === "string" ? args.command
				: name === "explore" ? [args.questions].flat().map((question, index) => `${index + 1}. ${question}`).join("  ")
				: name === "open_local_servers" ? [args.ports ?? "80, 443, 3306"].flat().join(", ")
				: name === "check_process" ? [args.id, args.stop ? "stop" : ""].filter((part) => typeof part === "string" && part).join(" · ")
				: name === "read_plan" || name === "write_plan" ? `plans/${typeof args.name === "string" ? args.name : ""}` : "";
		const label = mcpTool ? `MCP ${mcpTool.serverName}/${mcpTool.remoteToolName}` : LABELED_TOOLS.has(name) ? t(`tool.${name}`) : t("tool.generic", { name });
		print("");
		uiPrint(`${uiText("╭─", "magenta")} ${uiText(label.toUpperCase(), "pale", true)}`);
		if (subject) uiPrint(`${uiText("│", "magenta")} ${uiText(subject, "muted")}`);
		else if (mcpTool && Object.keys(args).length > 0) uiPrint(`${uiText("│", "magenta")} ${uiText(approvalPreview(args), "muted")}`);
	}

	function formatDiffLines(lines) {
		const diffColors = { add: "added", remove: "error", equal: "muted", hunk: "magenta", note: "muted" };
		const width = Math.max(20, (stdout.columns || 80) - 6);
		return lines.map((line) => `     ${uiText(truncateTerminalText(line.text, width), diffColors[line.kind] ?? "muted")}`);
	}

	function showAutocompletePanel(terminal, state, alreadyVisible) {
		if (alreadyVisible) {
			const cursorPosition = terminal.getCursorPos();
			stdout.write(`\r\u001b[${AUTOCOMPLETE_PANEL_ROWS + cursorPosition.rows}A\r`);
		} else {
			stdout.write("\r\u001b[2K");
		}
		for (const line of formatAutocompletePanel(state, { columns: stdout.columns || 80, useColor: getUseColor(), uiText })) stdout.write(`\u001b[2K${line}\r\n`);
		resetPromptRows(terminal);
		return true;
	}

	function hideAutocompletePanel(terminal, alreadyVisible) {
		if (!alreadyVisible) return false;
		const cursorPosition = terminal.getCursorPos();
		stdout.write(`\r\u001b[${AUTOCOMPLETE_PANEL_ROWS + cursorPosition.rows}A\r`);
		for (let index = 0; index < AUTOCOMPLETE_PANEL_ROWS; index += 1) stdout.write("\u001b[2K\r\n");
		resetPromptRows(terminal);
		return false;
	}

	function clearAutocompletePanelAfterSubmit() {
		stdout.write(`\r\u001b[${AUTOCOMPLETE_PANEL_ROWS + 1}A\r`);
		for (let index = 0; index < AUTOCOMPLETE_PANEL_ROWS; index += 1) stdout.write("\u001b[2K\r\n");
		stdout.write("\u001b[1B\r");
	}

	// Removes the panel and the question under it once the question has ended.
	function clearSelection() {
		stdout.write(`\r\u001b[${AUTOCOMPLETE_PANEL_ROWS + 1}A\u001b[0J`);
	}

	return {
		print,
		uiText,
		uiPrint,
		uiBubbleText,
		clearSubmittedInput,
		printUserBubble,
		printError,
		printStartupPanel,
		printTurnStatus,
		printToolStart,
		formatDiffLines,
		showAutocompletePanel,
		hideAutocompletePanel,
		clearAutocompletePanelAfterSubmit,
		clearSelection,
	};
}
