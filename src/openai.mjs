import { createRepetitionDetector, findTextToolCalls } from "./model-output.mjs";

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_ARGUMENT_CHARS = 1024 * 1024;
// Characters of exact repetition that end a response. Tool arguments get more room: a file may hold repeated data.
const REPEATED_TEXT_CHARS = 4000;
const REPEATED_ARGUMENT_CHARS = 16_000;
const RETRYABLE_NETWORK_ERRORS = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 30_000;

// Honors Retry-After (seconds or HTTP date); otherwise exponential backoff with a little jitter.
export function retryDelayMs(retryAfter, attempt, baseDelayMs = 1000, now = Date.now()) {
	if (retryAfter) {
		const seconds = Number(retryAfter);
		const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now;
		if (Number.isFinite(requested)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, requested));
	}
	return Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt + Math.random() * baseDelayMs * 0.25);
}

// llama.cpp serves /props at the server root, next to /v1.
export function propsEndpoint(endpoint) {
	const url = new URL(endpoint);
	url.pathname = url.pathname.replace(/(?:\/v1)?\/chat\/completions\/?$/, "/props");
	url.search = "";
	return url.toString();
}

// Recognizes "prompt too long" errors (llama.cpp exceed_context_size_error, OpenAI context_length_exceeded)
// and extracts the endpoint's context size and the rejected prompt size when present.
export function parseContextLimitError(status, bodyText) {
	if (![400, 413, 422].includes(status)) return null;
	let details = {};
	try {
		const body = JSON.parse(bodyText);
		details = body?.error && typeof body.error === "object" ? body.error : body ?? {};
	} catch {
		// Plain-text errors are matched by message below.
	}
	const message = String(details.message ?? bodyText);
	const recognized = details.type === "exceed_context_size_error" || details.code === "context_length_exceeded"
		|| (/context (?:size|length|window)/i.test(message) && /exceed|maximum|too (?:long|large)/i.test(message));
	if (!recognized) return null;
	const firstInteger = (...values) => values.map(Number).find((value) => Number.isSafeInteger(value) && value > 0);
	return {
		contextSize: firstInteger(details.n_ctx, message.match(/maximum context length is (\d+)/i)?.[1], message.match(/context size \((\d+) tokens\)/i)?.[1]),
		promptTokens: firstInteger(details.n_prompt_tokens, message.match(/request \((\d+) tokens\)/i)?.[1], message.match(/resulted in (\d+) tokens/i)?.[1]),
	};
}

export function modelsEndpoint(endpoint) {
	const url = new URL(endpoint);
	url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, "/models");
	return url.toString();
}

// Best-effort repair of tool arguments from small models: code fences, text around the object, single quotes,
// unquoted keys, Python literals, raw newlines inside strings, trailing commas, and unclosed brackets.
// Returns a plain object, or null when the text cannot be turned into one. An unclosed string also returns null: the
// call was cut off, and closing it would run write_file or run_terminal with truncated text.
export function repairToolArguments(text) {
	const parseObject = (candidate) => {
		try {
			const value = JSON.parse(candidate);
			return value && typeof value === "object" && !Array.isArray(value) ? value : null;
		} catch {
			return null;
		}
	};
	if (typeof text !== "string") return null;
	let source = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
	if (!source) return {};
	const direct = parseObject(source);
	if (direct) return direct;
	const start = source.indexOf("{");
	if (start < 0) return null;
	source = source.slice(start);
	const literals = { True: "true", False: "false", None: "null" };
	const escapes = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
	const closers = [];
	let output = "";
	let quote = "";
	for (let index = 0; index < source.length; index += 1) {
		const character = source[index];
		if (quote) {
			if (character === "\\") {
				const next = source[index + 1] ?? "";
				output += quote === "'" && next === "'" ? "'" : `\\${next}`;
				index += 1;
			} else if (character === quote) {
				output += '"';
				quote = "";
			} else if (character === '"') {
				output += '\\"';
			} else {
				output += escapes[character] ?? character;
			}
			continue;
		}
		if (character === '"' || character === "'") {
			quote = character;
			output += '"';
		} else if (character === "{" || character === "[") {
			closers.push(character === "{" ? "}" : "]");
			output += character;
		} else if (character === "}" || character === "]") {
			output = output.replace(/,\s*$/, "");
			closers.pop();
			output += character;
			// The object is complete; whatever follows is text around it.
			if (closers.length === 0) break;
		} else if (/[A-Za-z_$]/.test(character)) {
			const word = source.slice(index).match(/^[A-Za-z_$][\w$]*/)[0];
			index += word.length - 1;
			const isKey = /^\s*:/.test(source.slice(index + 1)) && !["true", "false", "null"].includes(word);
			output += isKey ? JSON.stringify(word) : literals[word] ?? word;
		} else {
			output += character;
		}
	}
	if (quote) return null;
	output = output.replace(/,\s*$/, "");
	while (closers.length > 0) output += closers.pop();
	return parseObject(output);
}

// Extra request fields (sampling, cache_prompt, chat_template_kwargs) are optional: when an endpoint rejects one by
// name with HTTP 400/422, it is dropped for the rest of the process and the request is sent again.
function rejectedFieldName(status, bodyText, fields) {
	if (![400, 422].includes(status)) return null;
	return fields.find((name) => new RegExp(`\\b${name}\\b`).test(bodyText)) ?? null;
}

export function createOpenAiClient({
	endpoint, apiKey, model, tools, timeoutMs = DEFAULT_TIMEOUT_MS, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
	fetchImplementation = fetch, maxStatusRetries = 3, retryBaseDelayMs = 1000, requestFields = {},
}) {
	if (!endpoint || !model || !Array.isArray(tools)) throw new Error("OpenAI client configuration is incomplete.");
	let currentModel = model;
	// Ask for token usage in the stream; endpoints that reject stream_options are retried once without it.
	let requestStreamUsage = true;
	const extraFields = new Map(Object.entries(requestFields).filter(([, value]) => value !== undefined));
	const rejectedFields = new Set();
	const authorizationHeaders = () => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
	return {
		get model() {
			return currentModel;
		},
		setModel(name) {
			if (typeof name !== "string" || !name.trim()) throw new Error("A model identifier is required.");
			currentModel = name.trim();
		},
		// Sets (or, with undefined, removes) an extra top-level request field.
		setRequestField(name, value) {
			if (value === undefined) extraFields.delete(name);
			else extraFields.set(name, value);
		},
		requestField(name) {
			return extraFields.get(name);
		},
		isRequestFieldRejected(name) {
			return rejectedFields.has(name);
		},
		// llama.cpp /props: per-request context (n_ctx, already divided across slots), the --alias name, and whether
		// image input is enabled (modalities.vision, null when not reported); null elsewhere.
		async serverProps({ signal } = {}) {
			const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
			try {
				const response = await fetchImplementation(propsEndpoint(endpoint), { headers: authorizationHeaders(), redirect: "error", signal: requestSignal });
				if (!response.ok) return null;
				const body = await response.json();
				const size = Number(body?.default_generation_settings?.n_ctx ?? body?.n_ctx);
				const contextSize = Number.isSafeInteger(size) && size > 0 ? size : null;
				const modelAlias = typeof body?.model_alias === "string" && body.model_alias.trim() ? body.model_alias.trim() : null;
				const vision = typeof body?.modalities?.vision === "boolean" ? body.modalities.vision : null;
				const totalSlots = Number.isSafeInteger(body?.total_slots) && body.total_slots > 0 ? body.total_slots : null;
				return contextSize || modelAlias || vision !== null ? { contextSize, modelAlias, vision, totalSlots } : null;
			} catch {
				return null;
			}
		},
		async listModels({ signal } = {}) {
			const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
			const response = await fetchImplementation(modelsEndpoint(endpoint), { headers: authorizationHeaders(), redirect: "error", signal: requestSignal });
			if (!response.ok) throw new Error(`Endpoint returned HTTP ${response.status} for the model list.`);
			const body = await response.json();
			const entries = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
			return [...new Set(entries.map((entry) => entry?.id ?? entry?.name ?? entry?.model).filter((id) => typeof id === "string" && id))];
		},
		complete: async (requestMessages, options = {}) => {
			const headers = { "Content-Type": "application/json", ...authorizationHeaders() };
			const requestBody = { model: currentModel, messages: requestMessages, stream: true };
			if (options.withTools) {
				requestBody.tools = options.availableTools ?? tools;
				requestBody.tool_choice = options.toolChoice ?? "auto";
			}
			if (options.maxTokens) requestBody.max_tokens = options.maxTokens;
			// Fields for this request only; they win over the session's extra fields.
			for (const [name, value] of Object.entries(options.requestFields ?? {})) requestBody[name] = value;
			const signals = [];
			if (options.signal) signals.push(options.signal);
			if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
			const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
			let response;
			let statusRetries = 0;
			// Each pass sends the request once; it repeats only for the stream_options fallback or a retryable HTTP status.
			for (;;) {
				if (requestStreamUsage) requestBody.stream_options = { include_usage: true };
				else delete requestBody.stream_options;
				for (const name of rejectedFields) delete requestBody[name];
				for (const [name, value] of extraFields) {
					if (!rejectedFields.has(name) && !Object.hasOwn(requestBody, name)) requestBody[name] = value;
				}
				for (let attempt = 0; attempt < 2; attempt += 1) {
					try {
						response = await fetchImplementation(endpoint, {
							method: "POST",
							headers,
							body: JSON.stringify(requestBody),
							redirect: "error",
							signal,
						});
						break;
					} catch (error) {
						if (options.signal?.aborted) throw error;
						const code = error?.cause?.code;
						if (attempt === 0 && RETRYABLE_NETWORK_ERRORS.has(code)) {
							await waitForRetryDelay(options.signal);
							continue;
						}
						const cause = code ? ` (${code})` : error?.cause?.message ? ` (${error.cause.message})` : "";
						throw new Error(`Could not connect to the OpenAI-compatible endpoint: ${error.message}${cause}`);
					}
				}
				if (response.ok) break;
				const bodyText = await readResponsePrefix(response, 8 * 1024, options.signal);
				if (requestStreamUsage && [400, 422].includes(response.status) && /stream_options|include_usage/i.test(bodyText)) {
					requestStreamUsage = false;
					continue;
				}
				const rejectedField = rejectedFieldName(response.status, bodyText, [...new Set([...extraFields.keys(), ...Object.keys(options.requestFields ?? {})])].filter((name) => !rejectedFields.has(name)));
				if (rejectedField) {
					rejectedFields.add(rejectedField);
					options.onRejectedField?.(rejectedField);
					continue;
				}
				if (RETRYABLE_STATUSES.has(response.status) && statusRetries < maxStatusRetries) {
					const delayMs = retryDelayMs(response.headers.get("retry-after"), statusRetries, retryBaseDelayMs);
					statusRetries += 1;
					options.onRetry?.({ status: response.status, attempt: statusRetries, maxAttempts: maxStatusRetries, delayMs });
					await waitForRetryDelay(options.signal, delayMs);
					continue;
				}
				const contextLimit = parseContextLimitError(response.status, bodyText);
				throw Object.assign(new Error(`Endpoint returned HTTP ${response.status}: ${bodyText}`), {
					status: response.status,
					...(contextLimit ? { contextLimitExceeded: true, ...contextLimit } : {}),
				});
			}
			const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
			if (contentType.includes("text/event-stream")) {
				const completion = await readStreamingResponse(response, options.onTextDelta, maxResponseBytes, options.onReasoningDelta, options.signal, options.onProgress);
				return options.withTools && requestBody.tool_choice !== "none" ? withTextToolCalls(completion, requestBody.tools) : completion;
			}
			const bodyText = await readResponsePrefix(response, 2 * 1024, options.signal);
			throw new Error(`The endpoint did not return a streaming response (Content-Type: ${contentType || "unknown"}). Response: ${bodyText}`);
		},
	};
}

// Turns tool calls that the model wrote as text into real ones, which then go through the same checks and approvals as
// any other. payload.recoveredToolCalls says how many; payload.malformedToolCall that there was one that cannot be used.
function withTextToolCalls(completion, tools) {
	const { message, payload } = completion;
	if (message.interrupted || message.tool_calls?.length) return completion;
	const found = findTextToolCalls(message.content?.trim() ? message.content : payload.reasoning, tools);
	if (!found) return completion;
	if (found.malformed) return { message, payload: { ...payload, malformedToolCall: true } };
	return {
		message: { ...message, content: (message.content?.trim() && found.text) || null, tool_calls: found.calls },
		payload: { ...payload, recoveredToolCalls: found.calls.length },
	};
}

function waitForRetryDelay(signal, delayMs = 250) {
	if (!signal) return new Promise((resolve) => setTimeout(resolve, delayMs));
	if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", abort);
			resolve();
		}, delayMs);
		const abort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
		};
		signal.addEventListener("abort", abort, { once: true });
	});
}

async function readResponsePrefix(response, maxBytes, signal) {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks = [];
	let totalBytes = 0;
	let truncated = false;
	try {
		while (totalBytes < maxBytes) {
			const { value, done } = await reader.read();
			if (done) break;
			const keep = value.subarray(0, maxBytes - totalBytes);
			chunks.push(Buffer.from(keep));
			totalBytes += keep.byteLength;
			if (keep.byteLength < value.byteLength) {
				truncated = true;
				break;
			}
		}
		if (totalBytes >= maxBytes) truncated = true;
	} finally {
		if (truncated) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
	return `${Buffer.concat(chunks, totalBytes).toString("utf8")}${truncated ? " [response excerpt truncated]" : ""}`;
}

// onProgress receives { type: "prompt", processed, total } (llama.cpp return_progress), { type: "reasoning", chars },
// { type: "tool", name, argumentChars }, or { type: "event" } for any other event, so the UI can show what is happening.
export async function readStreamingResponse(response, onTextDelta, maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES, onReasoningDelta, signal, onProgress) {
	if (!response.body) throw new Error("Endpoint opened a streaming response without a readable body.");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const toolCalls = new Map();
	let buffer = "";
	let content = "";
	let usage;
	let timings;
	let reasoning = "";
	let finishReason;
	let finished = false;
	let bytesRead = 0;
	let bodyDone = false;
	let interrupted = false;
	const textRepeats = createRepetitionDetector(REPEATED_TEXT_CHARS);
	const reasoningRepeats = createRepetitionDetector(REPEATED_TEXT_CHARS);
	const argumentRepeats = createRepetitionDetector(REPEATED_ARGUMENT_CHARS);
	// Without this, a model caught in a loop goes on until the output limit, or for ever when there is none.
	function stopIfRepeated(repeated) {
		if (repeated) throw Object.assign(new Error("The model repeated the same text without end; the response was stopped and discarded."), { repeatedOutput: true });
	}

	function consumeFrame(frame) {
		const data = frame.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n")
			.trim();
		if (!data || data === "[DONE]") {
			if (data === "[DONE]") finished = true;
			return;
		}
		let event;
		try {
			event = JSON.parse(data);
		} catch {
			throw new Error("Endpoint sent an invalid streaming event.");
		}
		if (event?.error) {
			const detail = typeof event.error === "string" ? event.error : JSON.stringify(event.error);
			throw new Error(`Endpoint streaming error: ${detail.slice(0, 1000)}`);
		}
		if (event?.usage) usage = event.usage;
		if (event?.timings) timings = event.timings;
		const promptProgress = event?.prompt_progress;
		if (promptProgress && Number.isFinite(promptProgress.total) && Number.isFinite(promptProgress.processed)) {
			onProgress?.({ type: "prompt", processed: promptProgress.processed, total: promptProgress.total });
		}
		const choice = event?.choices?.[0];
		if (!choice) return;
		if (choice.finish_reason) finishReason = choice.finish_reason;
		const delta = choice.delta ?? {};
		const reasoningDelta = typeof delta.reasoning_summary === "string" && delta.reasoning_summary
			? delta.reasoning_summary
			: typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
		if (reasoningDelta) {
			if (reasoning.length < maxResponseBytes) reasoning += reasoningDelta;
			onReasoningDelta?.(reasoningDelta);
			onProgress?.({ type: "reasoning", chars: reasoningDelta.length });
			stopIfRepeated(reasoningRepeats(reasoningDelta));
		}
		if (typeof delta.content === "string" && delta.content) {
			content += delta.content;
			onTextDelta?.(delta.content);
			stopIfRepeated(textRepeats(delta.content));
		} else if (Array.isArray(delta.content)) {
			for (const part of delta.content) {
				if (typeof part?.text === "string" && part.text) {
					content += part.text;
					onTextDelta?.(part.text);
					stopIfRepeated(textRepeats(part.text));
				}
			}
		}
		for (const deltaCall of delta.tool_calls ?? []) {
			const index = Number.isInteger(deltaCall.index) ? deltaCall.index : toolCalls.size;
			const call = toolCalls.get(index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
			if (deltaCall.id) call.id = deltaCall.id;
			if (deltaCall.type) call.type = deltaCall.type;
			if (deltaCall.function?.name) call.function.name += deltaCall.function.name;
			if (deltaCall.function?.arguments) {
				call.function.arguments += deltaCall.function.arguments;
				if (call.function.arguments.length > MAX_TOOL_ARGUMENT_CHARS) throw new Error("Endpoint returned tool arguments larger than the 1 MiB limit.");
				stopIfRepeated(argumentRepeats(deltaCall.function.arguments));
			}
			toolCalls.set(index, call);
			onProgress?.({ type: "tool", name: call.function.name, argumentChars: call.function.arguments.length });
		}
		if (!reasoningDelta && !delta.tool_calls?.length) onProgress?.({ type: "event" });
	}

	try {
		while (!finished) {
			const { value, done } = await reader.read();
			if (done) {
				bodyDone = true;
				break;
			}
			bytesRead += value.byteLength;
			if (bytesRead > maxResponseBytes) throw new Error(`Endpoint streaming response exceeds the ${maxResponseBytes} byte limit.`);
			buffer += decoder.decode(value, { stream: true });
			let boundary;
			while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
				const frame = buffer.slice(0, boundary.index);
				buffer = buffer.slice(boundary.index + boundary[0].length);
				consumeFrame(frame);
				if (finished) break;
			}
		}
		buffer += decoder.decode();
		if (buffer.trim()) consumeFrame(buffer);
		if (!finished && !finishReason) throw new Error("Endpoint stream ended before a complete response was received.");
	} catch (error) {
		if (signal?.aborted) interrupted = true;
		else throw error;
	} finally {
		if (!bodyDone) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	if (interrupted) {
		return {
			payload: { usage, timings, reasoning, finish_reason: "aborted" },
			message: { role: "assistant", content: content || null, interrupted: true },
		};
	}

	const message = { role: "assistant", content: content || null };
	if (toolCalls.size > 0) message.tool_calls = [...toolCalls.entries()]
		.sort(([left], [right]) => left - right)
		.map(([, call]) => call);
	if (finishReason === "length") {
		// runAgentTurn() reads these fields to tell the model what was lost and ask for shorter output.
		throw Object.assign(new Error("Endpoint stopped at its output token limit; the partial response was discarded."), {
			outputLimitExceeded: true,
			partialText: content,
			promptTokens: Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : undefined,
			completionTokens: Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : undefined,
			discardedToolNames: (message.tool_calls ?? []).map((call) => call.function.name).filter(Boolean),
		});
	}
	if (finishReason === "content_filter") throw new Error("Endpoint stopped the response because of its content filter.");
	for (const [index, call] of (message.tool_calls ?? []).entries()) {
		if (!call.function.name) throw new Error("Endpoint returned an incomplete tool call.");
		if (!call.id) call.id = `call_${index}_${Date.now().toString(36)}`;
		// Repairable arguments are rewritten as valid JSON; unrepairable ones are left for the agent loop,
		// which reports the problem to the model instead of ending the turn.
		let valid = false;
		try {
			const args = JSON.parse(call.function.arguments);
			valid = Boolean(args) && typeof args === "object" && !Array.isArray(args);
		} catch {
			// Repaired below.
		}
		if (valid) continue;
		const repaired = repairToolArguments(call.function.arguments);
		if (repaired) call.function.arguments = JSON.stringify(repaired);
	}
	// payload.reasoning keeps the reasoning text out of the message, so it is never sent back to the endpoint.
	return { payload: { usage, timings, reasoning, finish_reason: finishReason }, message };
}
