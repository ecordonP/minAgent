import { measureSubmittedInputRows, resetPromptRows } from "./readline-adapter.mjs";
import { terminalTextWidth } from "./terminal-text.mjs";

const RESERVED_ROWS = 6;
const REDRAWN_LINE = "\r\u001b[2K";

// The output as readline must see it: it keeps writing while everything else is held back.
export function createReadlineOutput(stdout) {
	const write = stdout.write;
	return new Proxy(stdout, {
		get(target, key) {
			if (key === "write") return write.bind(target);
			const value = target[key];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

// Lets the user write the next message while the model works. The draft is an ordinary readline line below the output;
// the rest of the output waits until the draft is sent or discarded, then continues exactly where it was.
export function createTypeAhead({ stdout, terminal, onSubmit }) {
	const write = stdout.write;
	let active = false;
	let held = [];
	let promptWidth = 0;
	let rows = 1;
	let waiting = [];

	function showPrompt(prompt) {
		promptWidth = terminalTextWidth(prompt);
		terminal.setPrompt(prompt);
	}

	function begin(prompt) {
		active = true;
		rows = 1;
		// Make room below without changing the column (index, reverse index), save the position, and go one row down.
		write.call(stdout, `${"\u001bD".repeat(RESERVED_ROWS)}${"\u001bM".repeat(RESERVED_ROWS)}\u001b7\u001bD\r\u001b[0m`);
		stdout.write = (chunk, encoding, callback) => {
			// Only the last state of the activity line matters.
			if (String(chunk).startsWith(REDRAWN_LINE) && String(held.at(-1) ?? "").startsWith(REDRAWN_LINE)) held.pop();
			held.push(chunk);
			(typeof encoding === "function" ? encoding : callback)?.();
			return true;
		};
		showPrompt(prompt);
		resetPromptRows(terminal);
	}

	function end() {
		active = false;
		stdout.write = write;
		terminal.line = "";
		terminal.cursor = 0;
		terminal.prevRows = 0;
		// shortcut: a draft taller than the reserved rows may have scrolled the screen, so the output continues on a new line below it.
		write.call(stdout, rows <= RESERVED_ROWS ? "\u001b8\u001b[0m\u001b[J\u001b8" : "\r\n\u001b[J");
		for (const chunk of held.splice(0)) write.call(stdout, chunk);
		for (const resolve of waiting.splice(0)) resolve();
	}

	terminal.on("line", (input) => {
		if (!active) return;
		end();
		if (input.trim()) onSubmit(input);
	});

	return {
		get active() {
			return active;
		},
		begin,
		// Puts the cursor back in the draft after something was drawn elsewhere: undefined without a draft, null if its position
		// is not known.
		get cursorSequence() {
			if (!active) return undefined;
			if (rows > RESERVED_ROWS) return null;
			const position = terminal.getCursorPos();
			return `\u001b8\u001b[0m\u001b[${1 + position.rows}B\r${position.cols > 0 ? `\u001b[${position.cols}C` : ""}`;
		},
		// Called after each key, to know how many rows the draft has taken.
		track() {
			if (active) rows = Math.max(rows, measureSubmittedInputRows(terminal, terminal.line, promptWidth, stdout.columns || 80));
		},
		discard() {
			if (active) end();
		},
		// Ends the draft and returns it, to continue it at the main prompt.
		take() {
			if (!active) return null;
			const draft = { line: terminal.line, cursor: terminal.cursor };
			end();
			return draft;
		},
		// Resolves when no draft is open, so what is being typed never answers a question that appears meanwhile.
		async settled(prompt) {
			if (!active) return;
			showPrompt(prompt);
			terminal.prompt(true);
			await new Promise((resolve) => waiting.push(resolve));
		},
	};
}
