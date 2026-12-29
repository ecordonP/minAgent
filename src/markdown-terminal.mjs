import { t } from "./i18n.mjs";
import { graphemes, safeTerminalText, terminalCharacterWidth, terminalTextWidth, truncateTerminalText } from "./terminal-text.mjs";

// A longer table is drawn with the widths of its first rows, and later rows stream with those widths.
const MAX_BUFFERED_TABLE_ROWS = 200;

export function createTerminalRendering({ stdout, getUseColor, UI_COLORS, uiText, uiPrint, print }) {
	class MarkdownTerminalRenderer {
		constructor(write) {
			this.writeDisplay = write;
			this.atLineStart = true;
			this.startProbe = "";
			this.tableLine = null;
			this.pendingTableHeader = null;
			this.tableMode = false;
			this.tableWidths = [];
			this.tableAlignments = [];
			// { header, separator, rows, trailingNewline } while a table's rows are collected; see flushBufferedTable().
			this.bufferedTable = null;
			this.inFence = false;
			this.openingFence = false;
			this.closingFence = false;
			this.ignoreLine = false;
			this.fenceInfo = "";
			this.linkBuffer = null;
			this.pendingBang = false;
			this.pendingMarker = "";
			this.bold = false;
			this.italic = false;
			this.italicMarker = "";
			this.inlineCode = false;
			this.heading = false;
			this.quote = false;
			this.linkStyle = false;
			this.lastVisibleChar = "";
		}

		emitText(value) {
			this.writeDisplay(safeTerminalText(value));
		}

		syncStyle() {
			if (!getUseColor()) return;
			const background = UI_COLORS.assistantBackground;
			const codes = [`48;2;${background.join(";")}`];
			if (this.bold || this.heading) codes.push("1");
			if (this.italic) codes.push("3");
			if (this.linkStyle) codes.push("4");
			const color = this.heading || this.inlineCode || this.linkStyle
				? UI_COLORS.cyan
				: this.quote ? UI_COLORS.muted : this.inFence ? UI_COLORS.pale : null;
			if (color) codes.push(`38;2;${color.join(";")}`);
			this.writeDisplay(`\u001b[0m${codes.length ? `\u001b[${codes.join(";")}m` : ""}`);
		}

		write(input) {
			for (const character of String(input)) {
				if (character === "\r") continue;
				if (character === "\n") {
					this.newline();
					continue;
				}
				this.accept(character);
			}
		}

		accept(character) {
			if (this.tableLine !== null) {
				this.tableLine += character;
				return;
			}
			if (this.openingFence) {
				this.fenceInfo += character;
				return;
			}
			if (this.ignoreLine) return;
			if (this.atLineStart) {
				this.acceptLineStart(character);
				return;
			}
			if (this.inFence) {
				this.emitText(character);
				return;
			}
			this.acceptInline(character);
		}

		acceptLineStart(character) {
			if (character !== "|") this.finishTableBeforeText();
			this.startProbe += character;
			const probe = this.startProbe;

			if (this.inFence) {
				if (["`", "``"].includes(probe)) return;
				if (probe === "```") {
					this.inFence = false;
					this.closingFence = true;
					this.startProbe = "";
					this.atLineStart = false;
					this.syncStyle();
					return;
				}
				this.startProbe = "";
				this.atLineStart = false;
				this.emitText(`  ${probe}`);
				return;
			}

			if (probe === "|") {
				this.tableLine = probe;
				this.startProbe = "";
				this.atLineStart = false;
				return;
			}
			if (/^`{1,2}$/.test(probe)) return;
			if (probe === "```") {
				this.inFence = true;
				this.openingFence = true;
				this.fenceInfo = "";
				this.startProbe = "";
				this.atLineStart = false;
				this.syncStyle();
				return;
			}
			if (/^#{1,6}$/.test(probe)) return;
			if (/^#{1,6} $/.test(probe)) {
				this.startProbe = "";
				this.atLineStart = false;
				this.heading = true;
				this.syncStyle();
				return;
			}
			if (/^#{1,6}\s/.test(probe)) {
				this.startProbe = "";
				this.atLineStart = false;
				this.heading = true;
				this.syncStyle();
				this.acceptInline(probe.replace(/^#{1,6}\s/, ""));
				return;
			}
			if (["-", "--", "---"].includes(probe)) return;
			if (/^-{3,} $/.test(probe)) {
				this.startProbe = "";
				this.atLineStart = false;
				this.ignoreLine = true;
				this.emitText("────────────────────────────────────");
				return;
			}
			if (["- ", "+ ", "* "].includes(probe)) {
				this.startProbe = "";
				this.atLineStart = false;
				this.emitText("• ");
				return;
			}
			if (probe === "> ") {
				this.startProbe = "";
				this.atLineStart = false;
				this.quote = true;
				this.syncStyle();
				this.emitText("│ ");
				return;
			}
			if (/^\d{1,5}$/.test(probe) || /^\d{1,5}\.$/.test(probe)) return;
			const numberedList = probe.match(/^(\d{1,5})\. $/);
			if (numberedList) {
				this.startProbe = "";
				this.atLineStart = false;
				this.emitText(`${numberedList[1]}. `);
				return;
			}
			if (/^-{3,}$/.test(probe) || /^[+*-]$/.test(probe)) return;

			this.startProbe = "";
			this.atLineStart = false;
			for (const pending of probe) this.acceptInline(pending);
		}

		acceptInline(character) {
			if (this.pendingBang) {
				this.pendingBang = false;
				if (character === "[") {
					this.linkBuffer = "![";
					return;
				}
				this.emitText("!");
			}
			if (this.linkBuffer !== null) {
				this.linkBuffer += character;
				if (this.linkBuffer.length > 4096) {
					this.emitText(this.linkBuffer);
					this.linkBuffer = null;
					return;
				}
				const targetStart = this.linkBuffer.startsWith("![") ? 2 : 1;
				const linkStart = this.linkBuffer.indexOf("](", targetStart);
				if (linkStart < 0) {
					const lastClose = this.linkBuffer.lastIndexOf("]");
					if (lastClose >= 0 && lastClose < this.linkBuffer.length - 1) {
						this.emitText(this.linkBuffer);
						this.linkBuffer = null;
					}
					return;
				}
				if (!this.linkBuffer.endsWith(")")) return;
				const image = this.linkBuffer.startsWith("![");
				const label = this.linkBuffer.slice(targetStart, linkStart);
				const url = this.linkBuffer.slice(linkStart + 2, -1);
				this.linkBuffer = null;
				if (image) this.emitText("🖼 ");
				this.linkStyle = true;
				this.syncStyle();
				this.emitText(label || url);
				this.linkStyle = false;
				this.syncStyle();
				if (label && url) this.emitText(` (${url})`);
				return;
			}
			if (character === "!") {
				this.pendingBang = true;
				return;
			}
			if (character === "[") {
				this.linkBuffer = "[";
				return;
			}
			if (this.inlineCode) {
				if (character === "`") {
					this.inlineCode = false;
					this.syncStyle();
				} else {
					this.emitText(character);
				}
				return;
			}
			if (this.pendingMarker) {
				const marker = this.pendingMarker;
				if (character === marker[0] && marker.length === 1) {
					this.pendingMarker += character;
					return;
				}
				this.pendingMarker = "";
				if (marker.length === 2) {
					this.bold = !this.bold;
					this.syncStyle();
					this.acceptInline(character);
					return;
				}
				if (this.italic && this.italicMarker === marker) {
					this.italic = false;
					this.italicMarker = "";
					this.syncStyle();
				} else if (!/\s/.test(character) && (marker === "*" || !/[\w]/.test(this.lastVisibleChar))) {
					this.italic = true;
					this.italicMarker = marker;
					this.syncStyle();
				} else {
					this.emitText(marker);
				}
				this.acceptInline(character);
				return;
			}
			if (character === "`") {
				this.inlineCode = true;
				this.syncStyle();
				return;
			}
			if (character === "*" || character === "_") {
				this.pendingMarker = character;
				return;
			}
			this.emitText(character);
			if (!/\s/.test(character)) this.lastVisibleChar = character;
		}

		flushInlinePending() {
			if (this.pendingBang) {
				this.emitText("!");
				this.pendingBang = false;
			}
			if (this.linkBuffer !== null) {
				this.emitText(this.linkBuffer);
				this.linkBuffer = null;
			}
			if (this.pendingMarker) {
				if (this.pendingMarker.length === 1 && this.italic && this.italicMarker === this.pendingMarker) {
					this.italic = false;
					this.italicMarker = "";
					this.syncStyle();
				} else if (this.pendingMarker.length === 2) {
					this.bold = !this.bold;
					this.syncStyle();
				} else {
					this.emitText(this.pendingMarker);
				}
				this.pendingMarker = "";
			}
		}

		flushStartProbe() {
			if (!this.startProbe) return;
			if (/^-{3,}$/.test(this.startProbe)) {
				this.emitText("────────────────────────────────────");
				this.startProbe = "";
				this.atLineStart = false;
				return;
			}
			const pending = this.startProbe;
			this.startProbe = "";
			this.atLineStart = false;
			for (const character of pending) this.acceptInline(character);
		}

		parseTableCells(line) {
			const source = line.trim().replace(/^\|/, "");
			const cells = [];
			let cell = "";
			let codeTicks = 0;
			for (let index = 0; index < source.length; index += 1) {
				const character = source[index];
				if (character === "\\" && source[index + 1] === "|") {
					cell += "|";
					index += 1;
					continue;
				}
				if (character === "`") {
					let run = 1;
					while (source[index + run] === "`") run += 1;
					if (codeTicks === 0) codeTicks = run;
					else if (codeTicks === run) codeTicks = 0;
					cell += "`".repeat(run);
					index += run - 1;
					continue;
				}
				if (character === "|" && codeTicks === 0) {
					cells.push(cell.trim());
					cell = "";
					continue;
				}
				cell += character;
			}
			cells.push(cell.trim());
			if (source.endsWith("|") && cells.at(-1) === "") cells.pop();
			return cells;
		}

		isTableSeparator(cells) {
			return cells.length > 1 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
		}

		formatTableCell(value) {
			return safeTerminalText(value)
				.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
				.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
				.replace(/(`+)(.*?)\1/g, "$2")
				.replace(/(\*\*|__)(.*?)\1/g, "$2")
				.replace(/(?<!\w)([*_])([^*_]+)\1(?!\w)/g, "$2")
				.replace(/\s+/g, " ")
				.trim();
		}

		wrapTableCell(value, width) {
			return this.wrapTableText(this.formatTableCell(value), width);
		}

		wrapTableText(text, width) {
			if (!text) return [""];
			const lines = [];
			let line = "";
			let lineWidth = 0;
			for (const word of text.split(/\s+/)) {
				const wordWidth = terminalTextWidth(word);
				if (line && lineWidth + 1 + wordWidth <= width) {
					line += ` ${word}`;
					lineWidth += 1 + wordWidth;
					continue;
				}
				if (line) {
					lines.push(line);
					line = "";
					lineWidth = 0;
				}
				for (const character of graphemes(word)) {
					const characterWidth = terminalCharacterWidth(character);
					if (line && lineWidth + characterWidth > width) {
						lines.push(line);
						line = "";
						lineWidth = 0;
					}
					line += character;
					lineWidth += characterWidth;
				}
			}
			if (line) lines.push(line);
			return lines.length ? lines : [""];
		}

		// Column widths from every buffered cell. When the table fits, each column gets its widest cell. Otherwise each
		// starts at its longest word (so words are not split) and the spare width goes, a step at a time, to the column
		// that removes the most table lines per character: the long text column widens, short-value columns stay narrow.
		initializeTableColumns(header, separator, rows = []) {
			const columnCount = Math.max(header.length, separator.length, ...rows.map((cells) => cells.length));
			const contentWidth = Math.max(8, Math.min(96, (stdout.columns || 80) - 4));
			const availableWidth = Math.max(columnCount, contentWidth - 3 * (columnCount - 1));
			const minimumWidth = Math.max(1, Math.min(4, Math.floor(availableWidth / columnCount)));
			const texts = [header, ...rows].map((cells) => Array.from({ length: columnCount }, (_, index) => this.formatTableCell(cells[index] ?? "")));
			const natural = Array.from({ length: columnCount }, (_, index) => Math.max(1, ...texts.map((row) => terminalTextWidth(row[index]))));
			this.tableAlignments = Array.from({ length: columnCount }, (_, index) => {
				const cell = separator[index] ?? "";
				return cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left";
			});
			if (natural.reduce((sum, width) => sum + width, 0) <= availableWidth) {
				this.tableWidths = natural;
				return;
			}
			// Each word is measured once; line counts then follow wrapTableText() using numbers only.
			const measured = texts.map((row) => row.map((text) => (text ? text.split(/\s+/).map((word) => ({ word, width: terminalTextWidth(word), characters: null })) : [])));
			const countLines = (words, width) => {
				if (words.length === 0) return 1;
				let lines = 0;
				let lineWidth = -1;
				for (const entry of words) {
					if (lineWidth >= 0 && lineWidth + 1 + entry.width <= width) {
						lineWidth += 1 + entry.width;
						continue;
					}
					if (lineWidth >= 0) lines += 1;
					if (entry.width <= width) {
						lineWidth = entry.width;
						continue;
					}
					entry.characters ??= graphemes(entry.word).map((character) => terminalCharacterWidth(character));
					lineWidth = -1;
					for (const characterWidth of entry.characters) {
						if (lineWidth > 0 && lineWidth + characterWidth > width) {
							lines += 1;
							lineWidth = 0;
						}
						lineWidth = Math.max(0, lineWidth) + characterWidth;
					}
				}
				return lines + (lineWidth >= 0 ? 1 : 0);
			};
			// lineCounts[column].get(width)[row]: wrapped lines of each cell at that width, computed on demand.
			const lineCounts = Array.from({ length: columnCount }, () => new Map());
			const linesAt = (column, width) => {
				let counts = lineCounts[column].get(width);
				if (!counts) {
					counts = measured.map((row) => countLines(row[column], width));
					lineCounts[column].set(width, counts);
				}
				return counts;
			};
			const longestWord = Array.from({ length: columnCount }, (_, index) => Math.max(1,
				...texts.flatMap((row) => row[index].split(" ").map((word) => terminalTextWidth(word)))));
			const floors = longestWord.map((width, index) => Math.min(natural[index], Math.max(minimumWidth, width)));
			// Start from the fewest lines per cell that fits: for k = 1, 2, ... each column takes the narrowest width
			// (not below its longest word) at which none of its cells needs more than k lines.
			const narrowestFor = (column, k) => {
				for (let width = floors[column]; width < natural[column]; width += 1) {
					if (Math.max(...linesAt(column, width)) <= k) return width;
				}
				return natural[column];
			};
			let widths = floors;
			const maxLines = Math.max(...floors.map((width, column) => Math.max(...linesAt(column, width))));
			for (let k = 1; k <= maxLines; k += 1) {
				const candidate = floors.map((_, column) => narrowestFor(column, k));
				if (candidate.reduce((sum, width) => sum + width, 0) <= availableWidth) {
					widths = candidate;
					break;
				}
			}
			// Very narrow terminal: even whole words do not fit, so shrink the widest columns and let words break.
			let total = widths.reduce((sum, width) => sum + width, 0);
			while (total > availableWidth) {
				const widest = widths.reduce((best, width, index) => (width > widths[best] ? index : best), 0);
				if (widths[widest] <= minimumWidth) break;
				widths[widest] -= 1;
				total -= 1;
			}
			const tableHeight = (columnWidths) => texts.reduce((sum, _, row) =>
				sum + Math.max(...columnWidths.map((width, column) => linesAt(column, width)[row])), 0);
			let spare = availableWidth - total;
			let height = tableHeight(widths);
			while (spare > 0) {
				let best = null;
				for (let column = 0; column < columnCount; column += 1) {
					const limit = Math.min(natural[column], widths[column] + spare);
					if (limit <= widths[column]) continue;
					// Row heights from the other columns, so each trial width costs one pass over the rows.
					const others = texts.map((_, row) => Math.max(1, ...widths.map((width, index) => (index === column ? 1 : linesAt(index, width)[row]))));
					for (let width = widths[column] + 1; width <= limit; width += 1) {
						const counts = linesAt(column, width);
						let trialHeight = 0;
						for (let row = 0; row < others.length; row += 1) trialHeight += Math.max(others[row], counts[row]);
						if (trialHeight >= height) continue;
						const gain = (height - trialHeight) / (width - widths[column]);
						if (!best || gain > best.gain) best = { column, width, height: trialHeight, gain };
						break;
					}
				}
				if (!best) break;
				spare -= best.width - widths[best.column];
				widths[best.column] = best.width;
				height = best.height;
			}
			this.tableWidths = widths;
		}

		// Draws the buffered table once its widths are known; later rows of a very long table stream with them.
		flushBufferedTable() {
			const table = this.bufferedTable;
			if (!table) return;
			this.bufferedTable = null;
			this.initializeTableColumns(table.header, table.separator, table.rows);
			this.renderTableRow(table.header, true);
			this.emitText("\n");
			this.renderTableSeparator();
			table.rows.forEach((cells) => {
				this.emitText("\n");
				this.renderTableRow(cells);
			});
			if (table.trailingNewline) this.emitText("\n");
		}

		finishTable() {
			this.flushBufferedTable();
			this.tableMode = false;
			this.tableWidths = [];
			this.tableAlignments = [];
		}

		renderTableRow(cells, header = false) {
			const wrappedCells = this.tableWidths.map((width, index) => this.wrapTableCell(cells[index] ?? "", width));
			const lineCount = Math.max(1, ...wrappedCells.map((lines) => lines.length));
			for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
				if (lineIndex > 0) this.emitText("\n");
				if (header) {
					this.bold = true;
					this.heading = true;
					this.syncStyle();
				}
				const rendered = this.tableWidths.map((width, columnIndex) => {
					const cell = wrappedCells[columnIndex][lineIndex] ?? "";
					const padding = Math.max(0, width - terminalTextWidth(cell));
					const alignment = this.tableAlignments[columnIndex];
					const leftPadding = alignment === "right" ? padding : alignment === "center" ? Math.floor(padding / 2) : 0;
					return `${" ".repeat(leftPadding)}${cell}${" ".repeat(padding - leftPadding)}`;
				}).join(" │ ");
				this.emitText(rendered);
				if (header) {
					this.bold = false;
					this.heading = false;
					this.syncStyle();
				}
			}
		}

		renderTableSeparator() {
			this.emitText(this.tableWidths.map((width) => "─".repeat(width)).join("─┼─"));
		}

		flushPendingTableHeader(includeNewline = true) {
			if (!this.pendingTableHeader) return;
			this.emitText(this.pendingTableHeader.raw);
			if (includeNewline) this.emitText("\n");
			this.pendingTableHeader = null;
		}

		finishTableBeforeText() {
			this.finishTable();
			this.flushPendingTableHeader(true);
		}

		consumeTableLine(line, includeNewline) {
			const cells = this.parseTableCells(line);
			if (this.tableMode) {
				if (this.isTableSeparator(cells)) return;
				if (this.bufferedTable) {
					this.bufferedTable.rows.push(cells);
					this.bufferedTable.trailingNewline = includeNewline;
					if (this.bufferedTable.rows.length >= MAX_BUFFERED_TABLE_ROWS) this.flushBufferedTable();
					return;
				}
				this.renderTableRow(cells);
				if (includeNewline) this.emitText("\n");
				return;
			}
			if (this.pendingTableHeader && this.isTableSeparator(cells)) {
				// Rows are buffered until the table ends so column widths can fit their contents.
				this.bufferedTable = { header: this.pendingTableHeader.cells, separator: cells, rows: [], trailingNewline: includeNewline };
				this.pendingTableHeader = null;
				this.tableMode = true;
				return;
			}
			if (this.pendingTableHeader) this.flushPendingTableHeader(true);
			if (this.isTableSeparator(cells)) {
				this.emitText(line);
				if (includeNewline) this.emitText("\n");
				return;
			}
			this.pendingTableHeader = { raw: line, cells };
		}

		newline() {
			if (this.tableLine !== null) {
				this.consumeTableLine(this.tableLine, true);
				this.tableLine = null;
				this.atLineStart = true;
				return;
			}
			this.finishTable();
			this.flushPendingTableHeader(true);
			if (this.openingFence) {
				this.emitText(`  ${t("bubble.code")}${this.fenceInfo.trim() ? ` ${this.fenceInfo.trim()}` : ""}\n`);
				this.openingFence = false;
				this.fenceInfo = "";
				this.atLineStart = true;
				return;
			}
			if (this.closingFence) {
				this.closingFence = false;
				this.emitText("\n");
				this.atLineStart = true;
				return;
			}
			if (this.ignoreLine) {
				this.ignoreLine = false;
				this.emitText("\n");
				this.atLineStart = true;
				return;
			}
			this.flushStartProbe();
			this.flushInlinePending();
			this.heading = false;
			this.quote = false;
			this.syncStyle();
			this.emitText("\n");
			this.atLineStart = true;
		}

		end() {
			if (this.tableLine !== null) {
				this.consumeTableLine(this.tableLine, false);
				this.tableLine = null;
			}
			this.finishTable();
			this.flushPendingTableHeader(false);
			if (this.openingFence) {
				this.emitText(`  ${t("bubble.code")}${this.fenceInfo.trim() ? ` ${this.fenceInfo.trim()}` : ""}`);
				this.openingFence = false;
			}
			this.flushStartProbe();
			this.flushInlinePending();
			this.bold = false;
			this.italic = false;
			this.inlineCode = false;
			this.heading = false;
			this.quote = false;
			this.linkStyle = false;
			this.syncStyle();
		}
	}

	function createAssistantBubbleWriter(label) {
		const columns = stdout.columns || 80;
		const contentWidth = Math.max(8, Math.min(96, columns - 4));
		const background = UI_COLORS.assistantBackground;
		const backgroundStyle = getUseColor() ? `\u001b[48;2;${background.join(";")}m` : "";
		let lineWidth = 0;
		let lineStarted = false;
		let activeStyle = "";
		let pendingText = "";

		const titlePrefix = "╭─";
		const titleText = ` ${truncateTerminalText(label, Math.max(5, contentWidth - 3))} `;
		const titleFill = Math.max(1, contentWidth + 4 - terminalTextWidth(titlePrefix) - terminalTextWidth(titleText) - 1);
		uiPrint(`${uiText(titlePrefix, "cyan")}${uiText(titleText, "magenta", true)}${uiText("─".repeat(titleFill) + "╮", "cyan")}`);

		function startLine() {
			stdout.write(`${uiText("│", "cyan")}${backgroundStyle} `);
			if (activeStyle) stdout.write(activeStyle);
			lineStarted = true;
		}

		function padLine() {
			const padding = Math.max(0, contentWidth - lineWidth) + 1;
			if (getUseColor()) stdout.write(`\u001b[0m${backgroundStyle}${" ".repeat(padding)}`);
			else stdout.write(" ".repeat(padding));
		}

		function finishLine() {
			if (!lineStarted) startLine();
			padLine();
			stdout.write(`${uiText("│", "cyan")}\n`);
			lineWidth = 0;
			lineStarted = false;
		}

		function emitCluster(cluster) {
			const characterWidth = terminalCharacterWidth(cluster);
			if (lineWidth > 0 && lineWidth + characterWidth > contentWidth) finishLine();
			if (!lineStarted) startLine();
			stdout.write(cluster);
			lineWidth += characterWidth;
		}

		function flushPendingText() {
			if (pendingText) emitCluster(pendingText);
			pendingText = "";
		}

		return {
			write(value) {
				const tokens = String(value).match(/\u001b\[[0-9;]*m|[\s\S]/gu) ?? [];
				for (const token of tokens) {
					if (token.startsWith("\u001b[")) {
						flushPendingText();
						if (token === "\u001b[0m") {
							activeStyle = "";
							stdout.write(`${token}${backgroundStyle}`);
						} else {
							activeStyle = token;
							stdout.write(token);
						}
						continue;
					}
					if (token === "\n") {
						flushPendingText();
						finishLine();
						continue;
					}
					const clusters = graphemes(pendingText + token);
					for (const cluster of clusters.slice(0, -1)) emitCluster(cluster);
					pendingText = clusters.at(-1) ?? "";
				}
			},
			close(status = "complete") {
				flushPendingText();
				if (lineStarted) finishLine();
				const footerPrefix = "╰─";
				const footerText = ` ${t(`stream.${status}`)} `;
				const footerFill = Math.max(1, contentWidth + 4 - terminalTextWidth(footerPrefix) - terminalTextWidth(footerText) - 1);
				uiPrint(`${uiText(footerPrefix, "cyan")}${uiText(footerText, "muted")}${uiText("─".repeat(footerFill) + "╯", "cyan")}`);
			},
		};
	}

	function createStreamingOutput(label) {
		let opened = false;
		let wroteOutput = false;
		let renderer;
		let bubbleWriter;
		return {
			write(chunk) {
				if (!opened) {
					print("");
					bubbleWriter = createAssistantBubbleWriter(label);
					renderer = new MarkdownTerminalRenderer((value) => bubbleWriter.write(value));
					opened = true;
				}
				renderer.write(chunk);
				wroteOutput = true;
			},
			close(status = "complete") {
				if (!opened) return;
				renderer.end();
				bubbleWriter.close(status);
				opened = false;
			},
			get opened() {
				return opened;
			},
			get hasOutput() {
				return wroteOutput;
			},
		};
	}

	function createReasoningStreamingOutput() {
		let wroteOutput = false;
		let lastCharacter = "";
		return {
			write(chunk) {
				const text = safeTerminalText(chunk);
				if (!text) return;
				if (!wroteOutput) {
					print("");
					wroteOutput = true;
				}
				stdout.write(uiText(text, "muted"));
				if (text) lastCharacter = text.at(-1);
			},
			close() {
				if (wroteOutput && lastCharacter !== "\n") stdout.write("\n");
				wroteOutput = false;
				lastCharacter = "";
			},
		};
	}
	return { createStreamingOutput, createReasoningStreamingOutput };
}
