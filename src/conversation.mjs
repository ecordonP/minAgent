import { compactionBudgets } from "./config.mjs";
import { estimateMessageTokens, estimateTextTokens, pruneOldToolResults, withUserAnchor } from "./context.mjs";

// Past this share of the context window, long tool results from earlier turns become one-line notes.
const PRUNE_CONTEXT_RATIO = 0.5;

// Conversation state and token accounting: the message list (system prompt first), the compacted summary, the
// context window with its compaction budgets, and the endpoint's latest prompt_tokens used to calibrate estimates.
// toolTokens() returns the estimated size of the tool schemas currently sent; maxOutputTokens() the configured output
// limit per response, if any.
export function createConversation({ contextWindow = 0, toolTokens = () => 0, maxOutputTokens = () => undefined } = {}) {
	const messages = [{ role: "system", content: "" }];
	let compactedSummary = "";
	let currentTurnMessage;
	const budget = { contextWindow: 0, compactionReserveTokens: 0, compactionKeepRecentTokens: 0 };
	// Endpoint-reported prompt_tokens for the first `messageCount` messages with a system prompt of `systemTokens`.
	let calibration = null;

	function applyContextWindow(size) {
		budget.contextWindow = size;
		Object.assign(budget, compactionBudgets(size, maxOutputTokens()));
	}
	applyContextWindow(contextWindow);

	function resetCalibration() {
		calibration = null;
	}

	// Estimated tokens of the next request: the latest endpoint count adjusted for the system prompt's change and the
	// messages added since, or a full estimate when there is no usable count.
	function estimateTokens() {
		const currentSystemTokens = estimateTextTokens(messages[0].content);
		if (calibration && calibration.messageCount <= messages.length) {
			const trailingTokens = messages.slice(calibration.messageCount).reduce((sum, message) => sum + estimateMessageTokens(message), 0);
			return Math.max(0, calibration.promptTokens + currentSystemTokens - calibration.systemTokens + trailingTokens);
		}
		return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) + toolTokens();
	}

	return {
		messages,
		budget,
		get compactedSummary() {
			return compactedSummary;
		},
		get lastPromptTokens() {
			return calibration?.promptTokens;
		},
		setSystemPrompt(content) {
			messages[0].content = content;
		},
		applyContextWindow,
		resetCalibration,
		// Records the endpoint's prompt_tokens for a request that sent messageCount messages with systemTokens of system prompt.
		recordPromptTokens(promptTokens, messageCount, systemTokens) {
			calibration = Number.isFinite(promptTokens) && promptTokens > 0 ? { promptTokens, messageCount, systemTokens } : null;
		},
		estimateTokens,
		usage() {
			const used = estimateTokens();
			return { used, percent: budget.contextWindow > 0 ? (used / budget.contextWindow) * 100 : 0 };
		},
		fixedTokens() {
			return estimateTextTokens(messages[0].content) + toolTokens();
		},
		breakdown(systemSections) {
			const systemTokens = estimateTextTokens(messages[0].content);
			const toolSchemaTokens = toolTokens();
			const conversationTokens = messages.slice(1).reduce((sum, message) => sum + estimateMessageTokens(message), 0);
			return {
				systemParts: systemSections.map(({ name, content }) => ({ name, tokens: estimateTextTokens(content) })),
				systemTokens,
				toolTokens: toolSchemaTokens,
				conversationTokens,
				totalTokens: systemTokens + toolSchemaTokens + conversationTokens,
				lastReportedPromptTokens: calibration?.promptTokens,
			};
		},
		// Adds the user message that starts a turn; tool results before it may later be pruned.
		startTurn(message) {
			messages.push(message);
			currentTurnMessage = message;
		},
		// Past half of the context window, replaces long tool results from earlier turns with one-line notes.
		// Returns { pruned, removedChars } when something was pruned, otherwise null.
		pruneIfNeeded() {
			if (estimateTokens() <= budget.contextWindow * PRUNE_CONTEXT_RATIO) return null;
			const keepFromIndex = currentTurnMessage ? messages.lastIndexOf(currentTurnMessage) : -1;
			if (keepFromIndex <= 1) return null;
			const result = pruneOldToolResults(messages, keepFromIndex);
			if (result.pruned === 0) return null;
			resetCalibration();
			return result;
		},
		// Keeps the system prompt and replaces the rest (compaction, /resume, /new). With continuingTurn (automatic
		// compaction inside a turn), a cut-off turn message is quoted in the user note withUserAnchor() may add, and
		// that note becomes the turn message for pruning.
		replace(recentMessages, summary, { continuingTurn = false } = {}) {
			const turnMessage = continuingTurn && !recentMessages.includes(currentTurnMessage) ? currentTurnMessage : undefined;
			const kept = withUserAnchor(recentMessages, turnMessage);
			if (continuingTurn && kept !== recentMessages) currentTurnMessage = kept[0];
			compactedSummary = summary;
			messages.splice(1, messages.length - 1, ...kept);
			resetCalibration();
		},
	};
}
