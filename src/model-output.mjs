// Repairs and checks for text that models produce when they go wrong: tool calls written as plain text, and output
// that repeats without end.
import { randomBytes } from "node:crypto";

const MAX_CANDIDATES = 50;
const CALL_START = /<tool_call>|<function=/g;
const NAME = "[A-Za-z_][\\w.-]*";

// A parameter written as text, converted to the type in the tool's schema. Throws when it does not fit.
function typedValue(text, schema) {
	const value = text.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
	const types = [schema?.type ?? "string"].flat();
	if (types.includes("string")) return value;
	return JSON.parse(types.includes("boolean") ? value.trim().toLowerCase() : value);
}

function parameters(body, pattern, properties) {
	const args = {};
	let position = 0;
	for (const match of body.matchAll(pattern)) {
		if (body.slice(position, match.index).trim()) return null;
		args[match[1].trim()] = typedValue(match[2], properties[match[1].trim()]);
		position = match.index + match[0].length;
	}
	return body.slice(position).trim() ? null : args;
}

// One call without its <tool_call> tags, in the formats of Hermes and Qwen (JSON), Qwen Coder (<function=...>), and GLM
// and Ling (<arg_key>). Returns { name, args } or null.
function parseCall(body, tools) {
	const schemaFor = (name) => tools.find((tool) => tool?.function?.name === name)?.function.parameters ?? null;
	let name;
	let args;
	try {
		const text = body.trim();
		let match;
		if (text.startsWith("{")) {
			const call = JSON.parse(text);
			name = call.name;
			args = call.arguments ?? call.parameters ?? {};
			if (typeof args === "string") args = JSON.parse(args);
		} else if ((match = text.match(new RegExp(`^<function=(${NAME})>([\\s\\S]*)</function>$`)))) {
			name = match[1];
			args = parameters(match[2], /<parameter=([^>\n]+)>([\s\S]*?)<\/parameter>(?=\s*(?:<parameter=|$))/g, schemaFor(name)?.properties ?? {});
		} else if ((match = text.match(new RegExp(`^(${NAME})\\s*((?:<arg_key>[\\s\\S]*)?)$`)))) {
			name = match[1];
			args = parameters(match[2], /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>(?=\s*(?:<arg_key>|$))/g, schemaFor(name)?.properties ?? {});
		}
	} catch {
		return null;
	}
	const schema = schemaFor(name);
	if (!schema || !args || typeof args !== "object" || Array.isArray(args)) return null;
	if (Object.keys(args).some((key) => !Object.hasOwn(schema.properties ?? {}, key))) return null;
	if ((schema.required ?? []).some((key) => args[key] === undefined)) return null;
	return { name, args };
}

// Every call in text, which must hold nothing else; null otherwise. A closing tag may also be part of an argument, so
// each one is tried until the call before it is complete.
function parseCalls(text, tools) {
	const calls = [];
	let rest = text.trim();
	while (rest) {
		const tagged = rest.startsWith("<tool_call>");
		// Some servers remove the opening tag and leave the rest.
		if (!tagged && !rest.startsWith("<function=")) return null;
		const closing = tagged ? "</tool_call>" : "</function>";
		let end = rest.indexOf(closing);
		let call = null;
		for (let attempt = 0; end >= 0 && attempt < MAX_CANDIDATES; attempt += 1) {
			call = parseCall(tagged ? rest.slice("<tool_call>".length, end) : rest.slice(0, end + closing.length), tools);
			if (call) break;
			end = rest.indexOf(closing, end + 1);
		}
		if (!call) return null;
		calls.push(call);
		rest = rest.slice(end + closing.length).trimStart();
		if (!tagged && rest.startsWith("</tool_call>")) rest = rest.slice("</tool_call>".length).trimStart();
	}
	return calls.length > 0 ? calls : null;
}

// Finds tool calls that the model wrote as text. Only complete calls to an offered tool at the very end of the text and
// outside a code block count, so an explanation of the format is not run.
// Returns { text, calls } with the text before them, { malformed: true } when the text ends in a call that cannot be
// used, or null.
export function findTextToolCalls(text, tools) {
	if (typeof text !== "string" || !/<tool_call>|<function=/.test(text)) return null;
	const outsideCode = (index) => (text.slice(0, index).match(/^\s*```/gm)?.length ?? 0) % 2 === 0 && text[index - 1] !== "`";
	const starts = [...text.matchAll(CALL_START)].map((match) => match.index).filter(outsideCode).slice(0, MAX_CANDIDATES);
	for (const start of starts) {
		const calls = parseCalls(text.slice(start), tools);
		if (!calls) continue;
		return {
			text: text.slice(0, start).trim(),
			calls: calls.map(({ name, args }) => ({ id: `call_text_${randomBytes(4).toString("hex")}`, type: "function", function: { name, arguments: JSON.stringify(args) } })),
		};
	}
	const lastStart = starts.filter((index) => new RegExp(`^(?:<tool_call>\\s*(?:$|\\{|<function=|${NAME}\\s*<arg_key>)|<function=${NAME}>)`).test(text.slice(index))).at(-1);
	// A closing tag at the end is enough, because the start of the call may be garbled: "<tool_call>< < read_file>".
	if (starts.length > 0 && /<\/(?:tool_call|function)>\s*$/.test(text)) return { malformed: true };
	return lastStart !== undefined && !/<\/(?:tool_call|function)>/.test(text.slice(lastStart)) ? { malformed: true } : null;
}

// Length of the shortest block whose repetition makes up the whole text (Knuth-Morris-Pratt failure function).
function repeatedBlockLength(text) {
	const borders = new Uint32Array(text.length);
	for (let index = 1, length = 0; index < text.length; index += 1) {
		while (length > 0 && text[index] !== text[length]) length = borders[length - 1];
		if (text[index] === text[length]) length += 1;
		borders[index] = length;
	}
	return text.length - borders.at(-1);
}

const MIN_REPETITIONS = 8;

// Returns add(chunk), which becomes true once the last windowChars characters are one block (a character, a line, or a
// paragraph) repeated at least MIN_REPETITIONS times.
// shortcut: only exact repetition counts; numbered or slightly varied loops still end at the output limit.
export function createRepetitionDetector(windowChars) {
	let tail = "";
	let unchecked = 0;
	return (chunk) => {
		tail += chunk;
		unchecked += chunk.length;
		if (tail.length < windowChars || unchecked < windowChars / 8) return false;
		tail = tail.slice(-windowChars);
		unchecked = 0;
		return repeatedBlockLength(tail) <= windowChars / MIN_REPETITIONS;
	};
}
