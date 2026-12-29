const MAX_LCS_CELLS = 250_000;

function splitLines(text) {
	if (text === "") return [];
	const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

// Returns equal/remove/add operations for the changed middle of two line arrays.
function diffMiddle(before, after) {
	if (before.length * after.length > MAX_LCS_CELLS) {
		return [...before.map((text) => ({ kind: "remove", text })), ...after.map((text) => ({ kind: "add", text }))];
	}
	const lengths = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
	for (let left = before.length - 1; left >= 0; left -= 1) {
		for (let right = after.length - 1; right >= 0; right -= 1) {
			lengths[left][right] = before[left] === after[right]
				? lengths[left + 1][right + 1] + 1
				: Math.max(lengths[left + 1][right], lengths[left][right + 1]);
		}
	}
	const operations = [];
	let left = 0;
	let right = 0;
	while (left < before.length || right < after.length) {
		if (left < before.length && right < after.length && before[left] === after[right]) {
			operations.push({ kind: "equal", text: before[left] });
			left += 1;
			right += 1;
		// On ties removals come first, matching conventional unified diffs.
		} else if (right < after.length && (left === before.length || lengths[left][right + 1] > lengths[left + 1][right])) {
			operations.push({ kind: "add", text: after[right] });
			right += 1;
		} else {
			operations.push({ kind: "remove", text: before[left] });
			left += 1;
		}
	}
	return operations;
}

// Builds a compact unified-style line diff for terminal display.
export function formatLineDiff(beforeText, afterText, { context = 2, maxLines = 60 } = {}) {
	const before = splitLines(beforeText);
	const after = splitLines(afterText);
	let prefix = 0;
	while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
	let suffix = 0;
	while (suffix < before.length - prefix && suffix < after.length - prefix
		&& before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
	const operations = [
		...before.slice(0, prefix).map((text) => ({ kind: "equal", text })),
		...diffMiddle(before.slice(prefix, before.length - suffix), after.slice(prefix, after.length - suffix)),
		...before.slice(before.length - suffix).map((text) => ({ kind: "equal", text })),
	];
	let oldLine = 1;
	let newLine = 1;
	for (const operation of operations) {
		operation.oldLine = oldLine;
		operation.newLine = newLine;
		if (operation.kind !== "add") oldLine += 1;
		if (operation.kind !== "remove") newLine += 1;
	}
	const changed = operations.map((operation, index) => (operation.kind === "equal" ? -1 : index)).filter((index) => index >= 0);
	const added = operations.filter((operation) => operation.kind === "add").length;
	const removed = operations.filter((operation) => operation.kind === "remove").length;
	if (changed.length === 0) return { added, removed, lines: [] };

	const visible = new Set();
	for (const index of changed) {
		for (let offset = Math.max(0, index - context); offset <= Math.min(operations.length - 1, index + context); offset += 1) visible.add(offset);
	}
	const lines = [];
	let previous = -2;
	for (const index of [...visible].sort((left, right) => left - right)) {
		const operation = operations[index];
		if (index !== previous + 1) lines.push({ kind: "hunk", text: `@@ -${operation.oldLine} +${operation.newLine} @@` });
		const marker = operation.kind === "add" ? "+" : operation.kind === "remove" ? "-" : " ";
		lines.push({ kind: operation.kind, text: `${marker} ${operation.text}` });
		previous = index;
	}
	if (lines.length > maxLines) {
		const omitted = lines.length - maxLines;
		lines.length = maxLines;
		lines.push({ kind: "note", text: `… ${omitted} more diff line${omitted === 1 ? "" : "s"}` });
	}
	return { added, removed, lines };
}
