import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hardEvaluationTasks } from "../src/evaluation-hard-tasks.mjs";

const PARSE_DURATION = [
	"export function parseDuration(text) {",
	"\tconst trimmed = text.trim();",
	"\tif (/^-?\\d+(\\.\\d+)?$/.test(trimmed)) return Math.round(Number(trimmed));",
	"\tconst negative = trimmed.startsWith('-');",
	"\tconst body = negative ? trimmed.slice(1) : trimmed;",
	"\tif (!/^\\d+(\\.\\d+)?(ms|[dhms])(\\s*\\d+(\\.\\d+)?(ms|[dhms]))*$/.test(body)) throw new SyntaxError('Invalid duration');",
	"\tconst parts = [...body.matchAll(/(\\d+(?:\\.\\d+)?)(ms|[dhms])/g)];",
	"\tconst order = Object.keys(UNITS);",
	"\tlet total = 0;",
	"\tparts.forEach(([, amount, unit], index) => {",
	"\t\tif (index > 0 && order.indexOf(unit) <= order.indexOf(parts[index - 1][2])) throw new RangeError('Units out of order');",
	"\t\tif (amount.includes('.') && index < parts.length - 1) throw new RangeError('Only the last part may have decimals');",
	"\t\ttotal += Number(amount) * UNITS[unit];",
	"\t});",
	"\treturn Math.round(negative ? -total : total);",
	"}",
	"",
].join("\n");

// For each task: replacements that solve it, and one that looks right but must not pass.
const solutions = {
	"root-cause": {
		right: { "src/csv.mjs": [['split("\\n")', "split(/\\r?\\n/)"]] },
		wrong: { "src/discounts.mjs": [["RATES[customer.tier]", 'RATES[(customer.tier ?? customer["tier\\r"]).trim()]']] },
	},
	"api-migration": {
		right: {
			"src/store.mjs": [["createStore(name, ttl) {", "createStore({ name, ttlSeconds }) {\n\tif (typeof ttlSeconds !== 'number' || !(ttlSeconds > 0)) throw new TypeError('ttlSeconds');\n\tconst ttl = ttlSeconds * 1000;"]],
			"src/sessions.mjs": [['"sessions", 30 * 60 * 1000', '{ name: "sessions", ttlSeconds: 30 * 60 }']],
			"src/cache.mjs": [["TTL = 2500", "TTL = 2.5"], ['"cache:" + area, TTL', '{ name: "cache:" + area, ttlSeconds: TTL }']],
			"src/jobs/cleanup.mjs": [['"jobs", 86_400_000', '{ name: "jobs", ttlSeconds: 86_400 }']],
			"src/plugins/metrics.mjs": [['"metrics", options.ttl', '{ name: "metrics", ttlSeconds: options.ttlSeconds }']],
			"src/app.mjs": [["ttl: 90_000", "ttlSeconds: 90"]],
		},
		// The unit changes in the plugin but not in the caller that passes it milliseconds.
		wrong: { "src/app.mjs": [["ttlSeconds: 90", "ttlSeconds: 90_000"]] },
		wrongAfterRight: true,
	},
	"repeated-blocks": {
		right: { "src/handlers.mjs": [["handler073(request) {\n\tif (!request.user) {\n\t\treturn { status: 401", "handler073(request) {\n\tif (!request.user) {\n\t\treturn { status: 403"], ["handler142(request) {\n\tif (!request.user) {\n\t\treturn { status: 401, retries: 3 };\n\t}\n\treturn { status: 200, retries: 3 }", "handler142(request) {\n\tif (!request.user) {\n\t\treturn { status: 401, retries: 5 };\n\t}\n\treturn { status: 200, retries: 5 }"]] },
		wrong: { "src/handlers.mjs": [["status: 401", "status: 403"]] },
	},
	"feature-from-spec": {
		right: {
			"src/duration.mjs": [["export function formatDuration", PARSE_DURATION + "\nexport function formatDuration"]],
			"src/cli.mjs": [["import { formatDuration }", "import { formatDuration, parseDuration }"], ["options.wait = Number(argv[(index += 1)]);", "{\n\t\t\ttry {\n\t\t\t\toptions.wait = parseDuration(argv[(index += 1)] ?? '');\n\t\t\t} catch (error) {\n\t\t\t\tthrow new Error('--wait: ' + error.message);\n\t\t\t}\n\t\t}"]],
		},
		wrong: { "src/duration.mjs": [["index < parts.length - 1", "false"]] },
		wrongAfterRight: true,
	},
	"layered-failures": {
		right: {
			"src/queue.mjs": [["{ currentTime }", "{ now as currentTime }"], ["jobs.sort(byPriority)", "jobs.splice(0).sort(byPriority)"], ["value: job.run()", "value: await job.run()"]],
			"src/order.mjs": [["left.priority - right.priority || right.addedAt - left.addedAt", "right.priority - left.priority || left.addedAt - right.addedAt"]],
		},
		// Enough for the visible test, but equal priorities still run in reverse.
		wrong: { "src/order.mjs": [["left.addedAt - right.addedAt", "right.addedAt - left.addedAt"]] },
		wrongAfterRight: true,
	},
	"settings-trace": { right: {}, rightAnswer: "The environment wins over the region.\n\n**68,250**", wrong: {}, wrongAnswer: "Region files have the last word.\n60750" },
	"wide-review": {
		right: {}, rightAnswer: "UNSAFE: service02, service14, service18, service22, service34, service38",
		wrong: {}, wrongAnswer: "UNSAFE: service02, service22",
	},
	"bug-report": {
		right: {
			"src/pagination.mjs": [["Math.floor", "Math.ceil"]],
			"src/web/links.mjs": [["Math.floor", "Math.ceil"]],
			"tests/web.test.mjs": [["test(", 'test("a partial last page is shown", () => {\n\tassert.equal(listPage(Array.from({ length: 41 }), 3).items.length, 1);\n});\n\ntest(']],
		},
		wrong: { "src/pagination.mjs": [["Math.floor", "Math.ceil"]], "src/web/links.mjs": [["Math.floor", "Math.ceil"]] },
	},
};

async function passes(t, task, changes, answer = "Done.") {
	const root = await mkdtemp(join(tmpdir(), "minagent-hard-task-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const files = { ...task.files };
	for (const [path, replacements] of changes.flatMap((change) => Object.entries(change))) {
		for (const [before, after] of replacements) {
			assert.ok(files[path].includes(before), path + " contains " + before);
			files[path] = files[path].replace(before, () => after);
		}
	}
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), content);
	}
	return task.check(root, answer);
}

test("every hard task has a solution to check it with", () => {
	assert.deepEqual(hardEvaluationTasks.map((task) => task.name).sort(), Object.keys(solutions).sort());
});

for (const task of hardEvaluationTasks) {
	test("hard task " + task.name + " accepts a solution and rejects the original and a near miss", async (t) => {
		const { right, rightAnswer, wrong, wrongAnswer, wrongAfterRight } = solutions[task.name];
		assert.deepEqual(await Promise.all([
			passes(t, task, [right], rightAnswer),
			passes(t, task, []),
			passes(t, task, wrongAfterRight ? [right, wrong] : [wrong], wrongAnswer),
		]), [true, false, false]);
	});
}
