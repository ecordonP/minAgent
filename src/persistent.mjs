export const PERSISTENT_MAX_TURNS = 50;
// Turns in a row without a single tool call before the run counts as stalled.
const MAX_IDLE_TURNS = 3;
const MAX_GOAL_CHARS = 4000;

const ENDINGS = "When the goal is met and you have checked it, end your answer with a line that says only GOAL COMPLETED. If you cannot continue without the user, end with a line GOAL BLOCKED: and the reason.";

// Added to the user message that states the goal.
export const GOAL_INSTRUCTIONS = `[MinAgent note: Persistent mode is on: work toward this goal over as many answers as it needs; nobody replies in between. Choose each next step yourself, check results with tools, and learn from failed attempts. ${ENDINGS}]`;

// Reads the closing line of an answer: { status: "completed" | "blocked", reason } or null.
export function goalClaim(answer) {
	const lastLine = String(answer).trim().split("\n").at(-1).replace(/[*_`#>]/g, "").trim();
	const match = lastLine.match(/^GOAL (COMPLETED|BLOCKED)\b[\s:.]*(.*)$/i);
	return match ? { status: match[1].toLowerCase(), reason: match[2].trim() } : null;
}

// Keeps a goal going: after each answer the model is asked to continue until it says the goal is met or blocked.
// Completion counts only when it is claimed twice in a row, the second time after a requested check, and the
// verification command does not fail.
// runTurn(note) runs one model turn (note is null for the first) and resolves { answer, toolCalls, verificationFailed }.
// Resolves { status, reason, turns, answer }; status is completed, blocked, stopped, paused, stalled, or limit.
export async function runPersistentGoal({ goal, runTurn, signal, maxTurns = PERSISTENT_MAX_TURNS, onTurn = () => {} }) {
	const quotedGoal = goal.length > MAX_GOAL_CHARS ? `${goal.slice(0, MAX_GOAL_CHARS).toWellFormed()}…` : goal;
	// The goal is repeated because compaction may have removed the message that stated it.
	const note = (text) => `[MinAgent note: ${text} ${ENDINGS}]\n\nGoal: ${quotedGoal}`;
	let nextNote = null;
	let claimed = false;
	let idleTurns = 0;
	let answer = "";
	for (let turn = 1; turn <= maxTurns; turn += 1) {
		await onTurn({ turn, maxTurns });
		const result = await runTurn(nextNote);
		if (signal?.aborted) return { status: "stopped", reason: "", turns: turn, answer };
		// An empty answer means that the user denied every tool call.
		if (!result.answer) return { status: "paused", reason: "", turns: turn, answer };
		answer = result.answer;
		const claim = goalClaim(answer);
		if (claim?.status === "blocked") return { ...claim, turns: turn, answer };
		if (claim && !result.verificationFailed) {
			if (claimed) return { ...claim, turns: turn, answer };
			claimed = true;
			nextNote = note("Before finishing, check with tools that every part of the goal is really met, and fix what is not.");
		} else {
			claimed = false;
			nextNote = note(result.verificationFailed
				? "The verification command still fails, so the goal is not met. Find the cause and fix it."
				: "The goal is not finished yet. Continue with the next step.");
		}
		idleTurns = result.toolCalls === 0 ? idleTurns + 1 : 0;
		if (idleTurns >= MAX_IDLE_TURNS) return { status: "stalled", reason: "", turns: turn, answer };
	}
	return { status: "limit", reason: "", turns: maxTurns, answer };
}
