const MIN_ROWS = 12;
const REFRESH_MS = 500;
// Readline and the panels erase to the end of the screen, which takes the bar with it.
const ERASES_BELOW = /\u001b\[[02]?J/;

// Keeps one line at the bottom of the terminal: the rest of the screen becomes the scroll region, so the conversation
// scrolls above it. getText(width) returns the styled line; getDraftCursor() returns the sequence that puts the cursor back
// while a draft uses the terminal's only saved position, null when that is not possible, or undefined without a draft.
export function createStatusBar({ stdout, getText, getDraftCursor }) {
	const write = stdout.write;
	let shown = false;
	let started = false;
	let lastText = "";
	let drawPending = false;
	let timer;

	const emit = (value) => write.call(stdout, value);
	const fits = () => (stdout.rows || 0) >= MIN_ROWS;

	function draw() {
		const draftCursor = getDraftCursor();
		if (!shown || draftCursor === null) return;
		lastText = getText(Math.max(1, (stdout.columns || 80) - 1));
		const line = `\u001b[${stdout.rows};1H\u001b[0m\u001b[2K${lastText}\u001b[0m`;
		emit(draftCursor === undefined ? `\u001b7${line}\u001b8` : `${line}${draftCursor}`);
	}

	function drawSoon() {
		if (drawPending) return;
		drawPending = true;
		setImmediate(() => {
			drawPending = false;
			draw();
		});
	}

	// Also after a resize. Setting the region moves the cursor, so it is saved around it; index and reverse index first take
	// the cursor off the last row.
	function setRegion() {
		const draftCursor = getDraftCursor();
		shown = fits();
		const region = shown ? `\u001b[1;${stdout.rows - 1}r` : "\u001b[r";
		if (draftCursor === undefined) emit(`\u001b7\u001b[r\u001b8\u001bD\u001bM\u001b7${region}\u001b8`);
		else emit(`${region}${draftCursor ?? `\u001b[${stdout.rows - 1};1H`}`);
		draw();
	}

	return {
		get shown() {
			return shown;
		},
		start() {
			started = true;
			stdout.write = (chunk, ...rest) => {
				const result = write.call(stdout, chunk, ...rest);
				if (shown && ERASES_BELOW.test(String(chunk))) drawSoon();
				return result;
			};
			stdout.on("resize", setRegion);
			setRegion();
			// Only a changed line is written, so an idle terminal stays untouched.
			timer = setInterval(() => {
				if (shown && getText(Math.max(1, (stdout.columns || 80) - 1)) !== lastText) draw();
			}, REFRESH_MS);
			timer.unref?.();
		},
		stop() {
			if (!started) return;
			started = false;
			clearInterval(timer);
			stdout.removeListener("resize", setRegion);
			stdout.write = write;
			if (shown) emit(`\u001b7\u001b[r\u001b[${stdout.rows};1H\u001b[0m\u001b[2K\u001b8`);
			shown = false;
		},
	};
}

// Joins the parts that fit, in order of importance. Each one is { text, styled }.
export function joinStatusParts(parts, width, measure, separator) {
	let used = 0;
	const kept = [];
	for (const part of parts) {
		const needed = measure(part.text) + (kept.length > 0 ? measure(separator.text) : 0);
		if (used + needed > width) break;
		used += needed;
		kept.push(part.styled);
	}
	return kept.join(separator.styled);
}
