// Checks a call against its schema before it runs. Returns an error text for the model, or null.
// Values that only have the wrong JSON type, such as "20" for 20, are converted in args: small models write them often.
// Empty arguments usually mean the endpoint could not parse the model's tool call (very long content or markup
// inside the arguments), so that case gets its own advice.
export function invalidArgumentsError(tools, name, args) {
	const schema = tools.find((tool) => tool?.function?.name === name)?.function?.parameters;
	const missing = (schema?.required ?? []).filter((key) => args[key] === undefined);
	if (missing.length > 0) {
		const list = missing.join(", ");
		if (Object.keys(args).length === 0) {
			return `${name} was called with no arguments, so the required ${list} ${missing.length === 1 ? "was" : "were"} missing and nothing was run. The tool call was probably cut off or malformed, which long content or markup in the arguments can cause. Call ${name} again with every argument; for a long change, split it into smaller edits, or use write_file for a full rewrite.`;
		}
		return `${name} is missing the required argument${missing.length === 1 ? "" : "s"} ${list}; nothing was run. Received: ${Object.keys(args).join(", ")}. Call it again with every required argument.`;
	}
	// MCP servers check their own arguments, in JSON Schema dialects that are not covered here.
	if (!schema || name.startsWith("mcp_")) return null;
	const problems = [];
	checkValue(args, { ...schema, type: "object" }, "", problems);
	return problems.length > 0 ? `${name} was not run: ${problems.slice(0, 5).join("; ")}. Call it again with valid arguments.` : null;
}

function typeOf(value) {
	if (value === null) return "null";
	return Array.isArray(value) ? "array" : typeof value;
}

function converted(value, type) {
	if (typeof value !== "string" || type === "string") return value;
	try {
		const parsed = JSON.parse(value.trim().replace(/^(?:true|false)$/i, (word) => word.toLowerCase()));
		return typeOf(parsed) === (type === "integer" ? "number" : type) ? parsed : value;
	} catch {
		return value;
	}
}

// Returns the value to use. Covers the JSON Schema keywords that the built-in tools have.
function checkValue(original, schema, label, problems) {
	const value = converted(original, schema.type);
	if (schema.type === "integer" ? !Number.isInteger(value) : schema.type && typeOf(value) !== schema.type) {
		problems.push(`${label} must be ${/^[aio]/.test(schema.type) ? "an" : "a"} ${schema.type}, not ${typeOf(value) === "number" ? value : typeOf(value)}`);
		return value;
	}
	if (schema.enum && !schema.enum.includes(value)) problems.push(`${label} must be one of ${schema.enum.join(", ")}`);
	if (value < schema.minimum) problems.push(`${label} must be at least ${schema.minimum}`);
	if (value > schema.maximum) problems.push(`${label} must be at most ${schema.maximum}`);
	if (schema.type === "array") {
		if (value.length < schema.minItems) problems.push(`${label} needs at least ${schema.minItems} item${schema.minItems === 1 ? "" : "s"}`);
		if (value.length > schema.maxItems) problems.push(`${label} has ${value.length} items; the limit is ${schema.maxItems}`);
		if (schema.items) value.forEach((item, index) => { value[index] = checkValue(item, schema.items, `${label}[${index}]`, problems); });
	}
	if (schema.type === "object" && schema.properties) {
		const at = (key) => (label ? `${label}.${key}` : key);
		for (const key of schema.required ?? []) if (value[key] === undefined) problems.push(`${at(key)} is missing`);
		for (const key of Object.keys(value)) {
			if (!Object.hasOwn(schema.properties, key)) problems.push(`${at(key)} is not an argument (available: ${Object.keys(schema.properties).join(", ")})`);
			// Some models send every optional argument, with null for the unused ones.
			else if (value[key] === null && !schema.required?.includes(key)) delete value[key];
			else value[key] = checkValue(value[key], schema.properties[key], at(key), problems);
		}
	}
	return value;
}
