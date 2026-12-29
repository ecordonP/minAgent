import { t } from "./i18n.mjs";

const UNICODE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ASCII_FRAMES = ["-", "\\", "|", "/"];

export function formatElapsed(milliseconds) {
	const seconds = Math.floor(milliseconds / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

// Describes what the endpoint is doing from the stream events seen so far.
export function describeActivity(state) {
	if (state.toolName) {
		const size = state.toolArgumentChars >= 1024 ? `${(state.toolArgumentChars / 1024).toFixed(1)} KB` : t("activity.chars", { count: state.toolArgumentChars });
		return t("activity.preparing", { tool: state.toolName, size });
	}
	if (state.reasoningChars > 0) return t("activity.thinking", { tokens: Math.ceil(state.reasoningChars / 3).toLocaleString("en-US") });
	if (state.promptTotal > 0) {
		if (state.promptProcessed >= state.promptTotal) return t("activity.promptDone");
		const percent = Math.floor((state.promptProcessed / state.promptTotal) * 100);
		return t("activity.processing", { done: state.promptProcessed.toLocaleString("en-US"), total: state.promptTotal.toLocaleString("en-US"), percent });
	}
	if (state.receiving) return t("activity.generating");
	return t("activity.waiting");
}

// One self-updating status line (spinner, activity, elapsed time, key hints) shown while a request has no visible
// output. clear() removes it before anything else is printed; the next tick redraws it until stop().
export function createActivityIndicator({ stdout, label, hints = () => [], style = (text) => text, now = () => Date.now(), intervalMs = 120 }) {
	const enabled = Boolean(stdout.isTTY);
	const frames = process.platform === "win32" && !process.env.WT_SESSION && !process.env.TERM_PROGRAM ? ASCII_FRAMES : UNICODE_FRAMES;
	const startedAt = now();
	const state = { receiving: false, promptProcessed: 0, promptTotal: 0, reasoningChars: 0, toolName: "", toolArgumentChars: 0 };
	let frame = 0;
	let visible = false;
	let stopped = !enabled;
	let timer;

	function render() {
		if (stopped) return;
		const parts = [`${frames[frame % frames.length]} ${label}: ${describeActivity(state)}`, formatElapsed(now() - startedAt), ...hints()];
		frame += 1;
		const width = Math.max(10, (stdout.columns || 80) - 1);
		let text = parts.join(" · ");
		if ([...text].length > width) text = `${[...text].slice(0, width - 1).join("")}…`;
		stdout.write(`\r\u001b[2K${style(text)}`);
		visible = true;
	}

	function clear() {
		if (!visible) return;
		stdout.write("\r\u001b[2K");
		visible = false;
	}

	if (enabled) {
		render();
		timer = setInterval(render, intervalMs);
		timer.unref?.();
	}

	return {
		state,
		// Records a progress event from the stream; the next tick shows it.
		update(event) {
			if (event.type === "prompt") {
				state.promptProcessed = event.processed;
				state.promptTotal = event.total;
			} else if (event.type === "reasoning") {
				state.reasoningChars += event.chars;
			} else if (event.type === "tool") {
				state.toolName = event.name || state.toolName || t("activity.toolCall");
				state.toolArgumentChars = event.argumentChars;
			}
			state.receiving = true;
		},
		clear,
		stop() {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
			clear();
		},
		get active() {
			return !stopped;
		},
	};
}
