import { t } from "./i18n.mjs";
import { imageContentPart } from "./image.mjs";
import { createRepeatGuard } from "./repeat-guard.mjs";

export const MAX_TOOL_ROUNDS = 50;
export const MAX_TOOL_CALLS_PER_RESPONSE = 16;
export const MAX_VERIFY_RETRIES = 2;
export const MAX_OUTPUT_LIMIT_RETRIES = 2;

// The note sent after a response was discarded at the endpoint's output limit (openai.mjs outputLimitExceeded).
export function outputLimitNote(error) {
	const size = Number.isFinite(error?.completionTokens) ? ` (${error.completionTokens} tokens)` : "";
	const tools = error?.discardedToolNames?.length ? `, including its ${[...new Set(error.discardedToolNames)].join(", ")} call` : "";
	return `[MinAgent note: Your previous response hit the endpoint's output token limit${size} and was discarded${tools}; nothing from it was run or kept. Keep each response shorter: write a large file in parts (write_file with the first part, then add the rest with edit_file), make one change per call, and keep reasoning brief.]`;
}
const REPEATED_OUTPUT_NOTE = "[MinAgent note: Your previous response repeated the same text without end, so it was stopped and discarded; nothing from it was run or kept. Continue the task with a short, different response.]";
const MALFORMED_CALL_NOTE = "[MinAgent note: Your previous response ended with a tool call written as text, and it was incomplete or did not match an available tool, so nothing was run. If you meant to use a tool, call it again with every argument. If it was only an example for the user, put it in a code block.]";
const REPEATED_CALLS_NOTE = "[MinAgent note: you kept repeating tool calls that give the same result, so tools are disabled for this reply. Without calling tools, briefly summarize what you changed, what is still unfinished, what blocks you, and what the user should ask to continue.]";
const CANCELED_TOOL_TEXT = "Tool call canceled before execution because the response was stopped.";

export function assistantText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((item) => item?.type === "text").map((item) => item.text ?? "").join("\n");
}

// Checks a call against its schema's required arguments. Returns an error text for the model, or null.
// Empty arguments usually mean the endpoint could not parse the model's tool call (very long content or markup
// inside the arguments), so that case gets its own advice.
export function missingArgumentsError(tools, name, args) {
	const required = tools.find((tool) => tool?.function?.name === name)?.function?.parameters?.required ?? [];
	const missing = required.filter((key) => args[key] === undefined);
	if (missing.length === 0) return null;
	const list = missing.join(", ");
	if (Object.keys(args).length === 0) {
		return `${name} was called with no arguments, so the required ${list} ${missing.length === 1 ? "was" : "were"} missing and nothing was run. The tool call was probably cut off or malformed, which long content or markup in the arguments can cause. Call ${name} again with every argument; for a long change, split it into smaller edits, or use write_file for a full rewrite.`;
	}
	return `${name} is missing the required argument${missing.length === 1 ? "" : "s"} ${list}; nothing was run. Received: ${Object.keys(args).join(", ")}. Call it again with every required argument.`;
}

// Unparseable arguments become a tool error for the model. The recorded call is reset to "{}" so the history
// stays valid JSON for endpoints that parse earlier tool calls when rendering the prompt.
function parseCallArguments(call) {
	const rawArguments = call?.function?.arguments ?? "{}";
	let args;
	let parseError;
	try {
		args = typeof rawArguments === "string" ? JSON.parse(rawArguments) : rawArguments;
	} catch (error) {
		parseError = error;
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		if (call?.function) call.function.arguments = "{}";
		const excerpt = String(rawArguments).slice(0, 200);
		const reason = parseError ? `invalid JSON (${parseError.message})` : "not a JSON object";
		throw new Error(`Tool arguments were ${reason}; the call was not run. Received: ${excerpt}${String(rawArguments).length > 200 ? "…" : ""}. Send the call again with one valid JSON object.`);
	}
	return args;
}

function isDenial(result) {
	return typeof result === "string" && /^(?:Permission denied by the user|MCP call denied by the user)/i.test(result);
}

// Runs one user turn: model request, tool calls, and follow-up requests until the model answers without tools.
// It mutates `messages` and reports progress through callbacks so the terminal UI stays in minagent.mjs.
// requestCompletion(signal, { toolChoice }) must resolve to { payload, message, streamed } where streamed says whether text was
// already shown; toolChoice "none" is used for the summary after the round limit.
// verify(signal), when given, runs after each final answer and resolves to null (nothing to check), { ok: true }, or
// { ok: false, report }; a failure is sent back to the model as a note, at most maxVerifyRetries times per turn.
export async function runAgentTurn({
	messages,
	signal,
	requestCompletion,
	executeTool,
	beforeRound = async () => {},
	onToolStart = () => {},
	onToolResult = () => {},
	onFinalText = () => {},
	warn = () => {},
	maxToolRounds = MAX_TOOL_ROUNDS,
	maxToolCallsPerResponse = MAX_TOOL_CALLS_PER_RESPONSE,
	verify,
	maxVerifyRetries = MAX_VERIFY_RETRIES,
	roundLimitNote,
}) {
	let emptyResponseRetries = 0;
	let outputLimitRetries = 0;
	let verifyRetries = 0;
	let repeatedOutputRetries = 0;
	let malformedCallRetries = 0;
	const repeatGuard = createRepeatGuard();
	// The oldest tool result the guard knows; when compaction removes it, the model may need those results again.
	let oldestResult = null;
	// Some chat templates reject two user messages in a row, so a note right after the request joins it.
	function addNote(note) {
		const last = messages.at(-1);
		if (last?.role === "user" && typeof last.content === "string") last.content = `${last.content}\n\n${note}`;
		else messages.push({ role: "user", content: note });
	}
	// True when a failed verification was sent back to the model and the loop should continue.
	async function verificationFailed() {
		if (!verify || signal?.aborted) return false;
		const outcome = await verify(signal);
		if (!outcome || outcome.ok || signal?.aborted) return false;
		if (verifyRetries >= maxVerifyRetries) {
			warn(maxVerifyRetries > 0 ? t("turn.verifyStillFails", { count: maxVerifyRetries }) : t("turn.verifyFailedNoRetry"));
			return false;
		}
		verifyRetries += 1;
		messages.push({ role: "user", content: `[MinAgent note: ${outcome.report}]` });
		return true;
	}
	for (let round = 0; round < maxToolRounds; round += 1) {
		if (signal?.aborted) return "";
		await beforeRound(signal, { round });
		if (signal?.aborted) {
			warn(t("turn.stopped"));
			return "";
		}
		let completion;
		try {
			completion = await requestCompletion(signal);
		} catch (error) {
			if (error?.repeatedOutput && !signal?.aborted && repeatedOutputRetries === 0) {
				repeatedOutputRetries += 1;
				warn(t("turn.repeatedOutput"));
				addNote(REPEATED_OUTPUT_NOTE);
				continue;
			}
			// A response cut off at the endpoint's output limit is discarded; the model is told why and asked for
			// shorter output, at most MAX_OUTPUT_LIMIT_RETRIES times per turn.
			if (!error?.outputLimitExceeded || signal?.aborted || outputLimitRetries >= MAX_OUTPUT_LIMIT_RETRIES) throw error;
			outputLimitRetries += 1;
			warn(t("turn.outputLimitRetry"));
			addNote(outputLimitNote(error));
			continue;
		}
		const { message, streamed, payload } = completion;
		if (signal?.aborted || message.interrupted) {
			const partialText = assistantText(message.content ?? "").trim();
			if (partialText) messages.push({ role: "assistant", content: message.content });
			warn(t("turn.stopped"));
			return partialText;
		}
		if (payload?.malformedToolCall && malformedCallRetries === 0) {
			malformedCallRetries += 1;
			warn(t("turn.malformedCall"));
			addNote(MALFORMED_CALL_NOTE);
			continue;
		}
		if (payload?.recoveredToolCalls) warn(t("turn.recoveredCalls", { count: payload.recoveredToolCalls }));
		if (oldestResult && !messages.includes(oldestResult)) {
			repeatGuard.reset();
			oldestResult = null;
		}
		const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
		if (calls.length > maxToolCallsPerResponse) {
			throw new Error(`Endpoint requested ${calls.length} tools in one response; the limit is ${maxToolCallsPerResponse}. No tools from this response were run.`);
		}
		if (calls.length === 0) {
			const finalText = assistantText(message.content ?? message.refusal ?? "");
			// Some thinking models (Qwen3 on llama.cpp) never close their reasoning block, so the whole answer
			// arrives as reasoning and the final text is empty; that reasoning is then the answer.
			const reasoningAnswer = finalText.trim() ? "" : String(payload?.reasoning ?? "").trim();
			if (reasoningAnswer) {
				warn(t("turn.reasoningAnswer"));
				onFinalText(reasoningAnswer);
				messages.push({ role: "assistant", content: reasoningAnswer });
				if (await verificationFailed()) continue;
				return reasoningAnswer;
			}
			if (!finalText.trim()) {
				emptyResponseRetries += 1;
				if (emptyResponseRetries < 2) {
					warn(t("turn.emptyRetry"));
					continue;
				}
				throw new Error("The endpoint returned an empty assistant response twice. Check that the selected model supports Chat Completions and tool-call follow-up messages.");
			}
			if (!streamed) onFinalText(finalText);
			messages.push({ role: "assistant", content: message.content ?? finalText });
			if (await verificationFailed()) continue;
			return finalText;
		}

		emptyResponseRetries = 0;
		messages.push({ role: "assistant", content: message.content ?? null, tool_calls: calls });
		const pendingImages = [];
		let deniedToolCalls = 0;
		for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
			if (signal?.aborted) {
				for (const skippedCall of calls.slice(callIndex)) {
					messages.push({ role: "tool", tool_call_id: skippedCall.id, content: CANCELED_TOOL_TEXT });
				}
				break;
			}
			const call = calls[callIndex];
			const name = call?.function?.name;
			const callId = call?.id || `call-${round}-${messages.length}`;
			let result;
			let args = {};
			let refused = false;
			try {
				args = parseCallArguments(call);
				onToolStart(name, args);
				const repeated = repeatGuard.check(name, args, round);
				if (repeated) {
					result = `Error: ${repeated}`;
					refused = true;
				} else result = await executeTool(name, args);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				const uncertainChange = error?.mayHaveChanged ? " The file may have changed despite this error; inspect it before relying on its contents." : "";
				result = `Error: ${detail}${uncertainChange}`;
			}
			if (!refused && !signal?.aborted) result = repeatGuard.record(name, args, result, round);
			onToolResult(name, args, result);
			if (isDenial(result)) deniedToolCalls += 1;
			if (result && typeof result === "object" && "toolText" in result) {
				messages.push({ role: "tool", tool_call_id: callId, content: result.toolText });
				if (result.image) pendingImages.push(result.image);
				if (Array.isArray(result.images)) pendingImages.push(...result.images);
			} else {
				messages.push({ role: "tool", tool_call_id: callId, content: String(result) });
			}
			oldestResult ??= messages.at(-1);
		}
		if (signal?.aborted) {
			warn(t("turn.stopped"));
			return "";
		}
		if (deniedToolCalls === calls.length) {
			warn(t("turn.allDenied"));
			return "";
		}
		if (pendingImages.length > 0) {
			messages.push({
				role: "user",
				content: [
					{ type: "text", text: "Attached image(s) from tool result:" },
					...pendingImages.map(imageContentPart),
				],
			});
		}
		if (repeatGuard.exhausted) {
			return summarizeWithoutTools({
				messages, signal, requestCompletion, beforeRound, onFinalText, warn, maxToolRounds, note: roundLimitNote ?? REPEATED_CALLS_NOTE,
				warning: t("turn.repeatedCalls"), limitError: new Error("Stopped because the model kept repeating the same tool calls without any progress."),
			});
		}
	}
	return summarizeWithoutTools({
		messages, signal, requestCompletion, beforeRound, onFinalText, warn, maxToolRounds,
		note: roundLimitNote ?? `[MinAgent note: the ${maxToolRounds}-round tool limit for this turn was reached and tools are disabled for this reply. Without calling tools, briefly summarize what you changed, what is still unfinished, and what the user should ask to continue.]`,
		warning: t("turn.roundLimit", { count: maxToolRounds }), limitError: new Error(`Stopped after ${maxToolRounds} consecutive tool rounds.`),
	});
}

// Instead of ending the turn with a bare error, ask once for a tool-free status summary.
async function summarizeWithoutTools({ messages, signal, requestCompletion, beforeRound, onFinalText, warn, maxToolRounds, note, warning, limitError }) {
	if (signal?.aborted) return "";
	warn(warning);
	await beforeRound(signal, { round: maxToolRounds });
	if (signal?.aborted) return "";
	messages.push({
		role: "user",
		content: note,
	});
	let completion;
	try {
		completion = await requestCompletion(signal, { toolChoice: "none" });
	} catch {
		if (signal?.aborted) return "";
		messages.pop();
		throw limitError;
	}
	const { message, payload } = completion;
	const contentText = assistantText(message.content ?? "").trim();
	// As in the main loop, an answer left only in the reasoning is used as the summary.
	const text = contentText || String(payload?.reasoning ?? "").trim();
	const streamed = contentText ? completion.streamed : false;
	if (signal?.aborted || message.interrupted) {
		if (text) messages.push({ role: "assistant", content: text });
		return text;
	}
	if (!text) {
		messages.pop();
		throw limitError;
	}
	if (!streamed) onFinalText(text);
	// Any tool calls in this reply are ignored because tools were disabled.
	messages.push({ role: "assistant", content: text });
	return text;
}
