// Session task list the model keeps with update_todos, so multi-step work survives many rounds and compaction.

export const MAX_TODOS = 20;
export const MAX_TODO_LENGTH = 200;
const STATUSES = ["pending", "in_progress", "completed"];
const MARKERS = { pending: "[ ]", in_progress: "[>]", completed: "[x]" };

export const UPDATE_TODOS_TOOL = {
	type: "function",
	function: {
		name: "update_todos",
		description: "Track multi-step work as a task list the user can see. Send the complete list each time: mark one item in_progress while you work on it and completed as soon as it is done. Skip it for simple one-step requests; an empty list clears it.",
		parameters: {
			type: "object",
			properties: {
				todos: {
					type: "array",
					maxItems: MAX_TODOS,
					items: {
						type: "object",
						properties: {
							content: { type: "string", description: "Short imperative step, e.g. \"Add the /verify command\"" },
							status: { type: "string", enum: STATUSES },
						},
						required: ["content", "status"],
					},
				},
			},
			required: ["todos"],
		},
	},
};

// Throws a message for the model when the list is not valid; nothing is replaced then.
function normalizeTodos(todos) {
	if (!Array.isArray(todos)) throw new Error("todos must be an array of { content, status } objects.");
	if (todos.length > MAX_TODOS) throw new Error(`todos has ${todos.length} items; the limit is ${MAX_TODOS}. Merge or drop steps.`);
	return todos.map((todo, index) => {
		const content = typeof todo?.content === "string" ? todo.content.replace(/\s+/g, " ").trim() : "";
		if (!content) throw new Error(`todos[${index}].content must be a non-empty string.`);
		if (!STATUSES.includes(todo.status)) throw new Error(`todos[${index}].status must be one of ${STATUSES.join(", ")}.`);
		return { content: content.slice(0, MAX_TODO_LENGTH), status: todo.status };
	});
}

export function formatTodos(items) {
	return items.map((item) => `${MARKERS[item.status]} ${item.content}`);
}

export function createTodoList() {
	let items = [];
	const summary = () => `${items.filter((item) => item.status === "completed").length}/${items.length} completed`;
	return {
		get items() {
			return items.map((item) => ({ ...item }));
		},
		// Replaces the list with the model's complete list and returns the tool result text.
		replace(todos) {
			items = normalizeTodos(todos);
			if (items.length === 0) return "Task list cleared.";
			const note = items.filter((item) => item.status === "in_progress").length > 1 ? "\nNote: keep only one item in_progress at a time." : "";
			return `Task list updated (${summary()}):\n${formatTodos(items).join("\n")}${note}`;
		},
		// Restores a saved list; invalid saved data is dropped instead of failing /resume.
		restore(saved) {
			try {
				items = normalizeTodos(Array.isArray(saved) ? saved.slice(0, MAX_TODOS) : []);
			} catch {
				items = [];
			}
		},
		clear() {
			items = [];
		},
		summary,
		// System prompt text, or "" when there is no list or every item is done.
		promptText() {
			if (items.length === 0 || items.every((item) => item.status === "completed")) return "";
			return `Current task list (${summary()}); keep it up to date with update_todos:\n${formatTodos(items).join("\n")}`;
		},
	};
}
