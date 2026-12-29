import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Harder evaluation tasks: several files, causes far from the symptom, and chained changes. Each check runs code that
// the model never sees, so a change that only satisfies the visible tests does not pass.

const lines = (...parts) => parts.join("\n") + "\n";
const read = (root, path) => readFile(join(root, path), "utf8");
const unchanged = async (root, files, prefix) => {
	for (const [path, content] of Object.entries(files)) {
		if (path.startsWith(prefix) && (await read(root, path).catch(() => null)) !== content) return false;
	}
	return true;
};

export function runNode(root, args) {
	// node --test inside another node --test run reports to its parent instead of failing.
	const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
	return new Promise((resolve) => execFile(process.execPath, args, { cwd: root, timeout: 30_000, windowsHide: true, env }, (error) => resolve(!error)));
}

async function hiddenCheck(root, ...source) {
	await writeFile(join(root, "hidden-check.mjs"), lines('import assert from "node:assert/strict";', ...source));
	return runNode(root, ["hidden-check.mjs"]);
}

const billing = {
	"data/customers.csv": "id,name,tier\r\n1,Ana,gold\r\n2,Luis,silver\r\n3,Eva,none\r\n",
	"data/orders.csv": "customer,amount\n1,100\n2,200\n3,50\n1,300\n",
	"src/csv.mjs": lines(
		"// Rows of a simple CSV file (no quoted fields) as objects keyed by the header.",
		"export function parseCsv(text) {",
		'\tconst [header, ...rows] = text.trim().split("\\n").map((line) => line.split(","));',
		"\treturn rows.map((row) => Object.fromEntries(header.map((name, index) => [name, row[index]])));",
		"}",
	),
	"src/discounts.mjs": lines(
		"const RATES = { gold: 0.1, silver: 0.05, none: 0 };",
		"",
		"export function discountFor(customer) {",
		"\treturn RATES[customer.tier] ?? 0;",
		"}",
	),
	"src/billing.mjs": lines(
		'import { discountFor } from "./discounts.mjs";',
		"",
		"export function amountDue(customer, orders) {",
		"\tconst total = orders.filter((order) => order.customer === customer.id).reduce((sum, order) => sum + Number(order.amount), 0);",
		"\treturn Math.round(total * (1 - discountFor(customer)));",
		"}",
	),
	"src/report.mjs": lines(
		'import { readFileSync } from "node:fs";',
		'import { amountDue } from "./billing.mjs";',
		'import { parseCsv } from "./csv.mjs";',
		"",
		'const load = (name) => parseCsv(readFileSync(new URL("../data/" + name, import.meta.url), "utf8"));',
		"",
		"export function billingReport() {",
		'\tconst orders = load("orders.csv");',
		'\treturn Object.fromEntries(load("customers.csv").map((customer) => [customer.name, amountDue(customer, orders)]));',
		"}",
	),
	"tests/report.test.mjs": lines(
		'import test from "node:test";',
		'import assert from "node:assert/strict";',
		'import { billingReport } from "../src/report.mjs";',
		"",
		'test("each customer pays the total minus the discount of their tier", () => {',
		"\tassert.deepEqual(billingReport(), { Ana: 360, Luis: 190, Eva: 50 });",
		"});",
	),
};

const stores = {
	"src/store.mjs": lines(
		"// A named store whose entries expire ttl milliseconds after they are written.",
		"export function createStore(name, ttl) {",
		"\tconst entries = new Map();",
		"\treturn {",
		"\t\tname,",
		"\t\texpiresAt: (now) => now + ttl,",
		"\t\tset(key, value, now = Date.now()) {",
		"\t\t\tentries.set(key, { value, expires: now + ttl });",
		"\t\t},",
		"\t\tget(key, now = Date.now()) {",
		"\t\t\tconst entry = entries.get(key);",
		"\t\t\treturn entry && entry.expires > now ? entry.value : undefined;",
		"\t\t},",
		"\t};",
		"}",
	),
	"src/index.mjs": lines('export { createStore } from "./store.mjs";', 'export { sessions } from "./sessions.mjs";', 'export { metrics } from "./app.mjs";'),
	"src/sessions.mjs": lines('import { createStore } from "./store.mjs";', "", 'export const sessions = createStore("sessions", 30 * 60 * 1000);'),
	"src/cache.mjs": lines('import { createStore } from "./index.mjs";', "", "const TTL = 2500;", "", "export function openCache(area) {", '\treturn createStore("cache:" + area, TTL);', "}"),
	"src/jobs/cleanup.mjs": lines('import { createStore as open } from "../store.mjs";', "", 'export const finishedJobs = open("jobs", 86_400_000);'),
	"src/plugins/metrics.mjs": lines('import * as storage from "../store.mjs";', "", "export function startMetrics(options) {", '\treturn storage.createStore("metrics", options.ttl);', "}"),
	"src/app.mjs": lines('import { startMetrics } from "./plugins/metrics.mjs";', "", "export const metrics = startMetrics({ ttl: 90_000 });"),
	"vendor/legacy-store.mjs": lines("// Third-party code.", "export function createStore(name, ttl) {", "\treturn { name, ttl };", "}"),
};

const handler = (index, denied = 401, retries = 3) => lines(
	"export function handler" + String(index).padStart(3, "0") + "(request) {",
	"\tif (!request.user) {",
	"\t\treturn { status: " + denied + ", retries: " + retries + " };",
	"\t}",
	"\treturn { status: 200, retries: " + retries + " };",
	"}",
);
const handlers = (change = () => []) => Array.from({ length: 150 }, (_, index) => handler(index + 1, ...change(index + 1))).join("\n");

const durations = {
	"docs/duration.md": lines(
		"# Durations",
		"",
		"parseDuration(text) in src/duration.mjs turns a text into whole milliseconds.",
		"",
		"- The units are d, h, m, s, and ms, in lowercase: 2d, 90s, 1h30m.",
		"- Spaces are allowed around the text and between parts (1h 30m), but not between a number and its unit.",
		"- A number without a unit is milliseconds, and then it must be the only part: 1500.",
		"- Each unit appears at most once, from the largest to the smallest. Otherwise it throws a RangeError.",
		"- Only the last part may have decimals: 1.5h and 1h2.5m are valid; 1.5h30m throws a RangeError.",
		"- A leading minus sign applies to the whole duration: -1h30m is -5400000.",
		"- The result is rounded to the nearest millisecond.",
		"- Any other text, including an empty one, throws a SyntaxError.",
		"",
		"The --wait option in src/cli.mjs accepts these durations. If the value is not valid, parseOptions throws an Error whose message starts with --wait: followed by the reason.",
	),
	"src/duration.mjs": lines(
		"const UNITS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1 };",
		"",
		"export function formatDuration(milliseconds) {",
		"\tfor (const [unit, size] of Object.entries(UNITS)) {",
		"\t\tif (milliseconds >= size) return Math.round((milliseconds / size) * 10) / 10 + unit;",
		"\t}",
		'\treturn "0ms";',
		"}",
	),
	"src/cli.mjs": lines(
		'import { formatDuration } from "./duration.mjs";',
		"",
		"export function parseOptions(argv) {",
		"\tconst options = { wait: 0, verbose: false };",
		"\tfor (let index = 0; index < argv.length; index += 1) {",
		'\t\tif (argv[index] === "--verbose") options.verbose = true;',
		'\t\telse if (argv[index] === "--wait") options.wait = Number(argv[(index += 1)]);',
		'\t\telse throw new Error("Unknown option: " + argv[index]);',
		"\t}",
		"\treturn options;",
		"}",
		"",
		'export const describe = (options) => "Waiting " + formatDuration(options.wait);',
	),
};

const queue = {
	"README.md": lines("# Job queue", "", "drain() runs the waiting jobs one at a time, highest priority first and, with equal priority, in the order they were added. It resolves to { name, value } or { name, error } for each job. A job runs only once."),
	"src/clock.mjs": lines("export function now() {", "\treturn Date.now();", "}"),
	"src/order.mjs": lines("export function byPriority(left, right) {", "\treturn left.priority - right.priority || right.addedAt - left.addedAt;", "}"),
	"src/queue.mjs": lines(
		'import { currentTime } from "./clock.mjs";',
		'import { byPriority } from "./order.mjs";',
		"",
		"export function createQueue({ clock = currentTime } = {}) {",
		"\tconst jobs = [];",
		"\treturn {",
		"\t\tadd(name, run, priority = 0) {",
		"\t\t\tjobs.push({ name, run, priority, addedAt: clock() });",
		"\t\t},",
		"\t\tasync drain() {",
		"\t\t\tconst results = [];",
		"\t\t\tfor (const job of jobs.sort(byPriority)) {",
		"\t\t\t\ttry {",
		"\t\t\t\t\tresults.push({ name: job.name, value: job.run() });",
		"\t\t\t\t} catch (error) {",
		"\t\t\t\t\tresults.push({ name: job.name, error: error.message });",
		"\t\t\t\t}",
		"\t\t\t}",
		"\t\t\treturn results;",
		"\t\t},",
		"\t};",
		"}",
	),
	"tests/queue.test.mjs": lines(
		'import test from "node:test";',
		'import assert from "node:assert/strict";',
		'import { createQueue } from "../src/queue.mjs";',
		"",
		'test("the queue runs its jobs", async () => {',
		"\tlet time = 0;",
		"\tconst queue = createQueue({ clock: () => (time += 1) });",
		'\tqueue.add("low", async () => 1);',
		'\tassert.deepEqual(await queue.drain(), [{ name: "low", value: 1 }]);',
		'\tassert.deepEqual(await queue.drain(), [], "finished jobs do not run again");',
		'\tqueue.add("low", async () => 1);',
		'\tqueue.add("high", async () => 2, 5);',
		'\tassert.deepEqual((await queue.drain()).map((job) => job.name), ["high", "low"]);',
		"});",
	),
};

const settings = {
	"README.md": lines("# Uploads", "", "Settings come from config/. Region files have the last word. (Written for version 1.)"),
	"config/defaults.json": lines('{ "upload": { "timeoutSeconds": 30, "largeFileMB": 100, "largeFactor": 2, "graceMs": 500 } }'),
	"config/environments/production.json": lines('{ "upload": { "timeoutSeconds": 45, "largeFileMB": 50 } }'),
	"config/environments/staging.json": lines('{ "upload": { "timeoutSeconds": 20, "graceMs": 100 } }'),
	"config/regions/eu.json": lines('{ "upload": { "timeoutSeconds": 60, "largeFileMB": 200, "largeFactor": 1.5, "graceMs": 750 } }'),
	"config/regions/us.json": lines('{ "upload": { "largeFactor": 3 } }'),
	"src/settings.mjs": lines(
		'import { readFileSync } from "node:fs";',
		"",
		'const load = (path) => JSON.parse(readFileSync(new URL("../config/" + path + ".json", import.meta.url), "utf8"));',
		"",
		"export function loadSettings({ environment, region }) {",
		'\tconst layers = [load("defaults"), load("regions/" + region), load("environments/" + environment)];',
		"\treturn { upload: Object.assign({}, ...layers.map((layer) => layer.upload)) };",
		"}",
	),
	"src/upload.mjs": lines(
		'import { loadSettings } from "./settings.mjs";',
		"",
		"export function uploadTimeoutMs({ sizeMB, environment, region }) {",
		"\tconst { upload } = loadSettings({ environment, region });",
		"\tconst factor = sizeMB > upload.largeFileMB ? upload.largeFactor : 1;",
		"\treturn upload.timeoutSeconds * 1000 * factor + upload.graceMs;",
		"}",
	),
};

const pages = {
	"src/pagination.mjs": lines(
		"export const PAGE_SIZE = 20;",
		"",
		"export function pageCount(total) {",
		"\treturn Math.max(1, Math.floor(total / PAGE_SIZE));",
		"}",
	),
	"src/api.mjs": lines(
		'import { PAGE_SIZE } from "./pagination.mjs";',
		"",
		"export function apiPage(items, cursor = 0) {",
		"\tconst next = cursor + PAGE_SIZE;",
		"\treturn { items: items.slice(cursor, next), next: next < items.length ? next : null };",
		"}",
	),
	"src/web/list.mjs": lines(
		'import { PAGE_SIZE, pageCount } from "../pagination.mjs";',
		"",
		"// The items of a page; a page past the end shows the last one.",
		"export function listPage(items, page) {",
		"\tconst current = Math.min(Math.max(1, page), pageCount(items.length));",
		"\treturn { page: current, items: items.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE) };",
		"}",
	),
	"src/web/links.mjs": lines(
		'import { PAGE_SIZE } from "../pagination.mjs";',
		"",
		"export function pagerLinks(total, page) {",
		"\tconst last = Math.floor(total / PAGE_SIZE) || 1;",
		'\treturn { next: page < last ? "?page=" + (page + 1) : null, last: "?page=" + last };',
		"}",
	),
	"tests/web.test.mjs": lines(
		'import test from "node:test";',
		'import assert from "node:assert/strict";',
		'import { pagerLinks } from "../src/web/links.mjs";',
		'import { listPage } from "../src/web/list.mjs";',
		"",
		'test("the list is split into pages of 20", () => {',
		"\tconst items = Array.from({ length: 40 }, (_, index) => index + 1);",
		"\tassert.deepEqual(listPage(items, 2), { page: 2, items: items.slice(20) });",
		'\tassert.deepEqual(pagerLinks(40, 1), { next: "?page=2", last: "?page=2" });',
		"});",
	),
};

// 40 services of about 90 lines. Every fourth one only reads; the others write after a real permission check, after
// logging that looks like one, after no check, or before the check.
const PERMISSION_KINDS = ["direct", "helper", "logged", "direct", "late", "helper", "missing", "direct", "helper", "direct"];
const services = {
	"src/lib/access.mjs": lines(
		'import { audit } from "./audit.mjs";',
		"",
		"export function requirePermission(user, action) {",
		'\tif (!user?.permissions?.includes(action)) throw new Error("Forbidden");',
		"}",
		"",
		"export function openSession(user, action) {",
		"\trequirePermission(user, action);",
		"\treturn { user, startedAt: Date.now() };",
		"}",
		"",
		"export function verifyAccess(user, action) {",
		"\taudit(user, action);",
		"\treturn { user, startedAt: Date.now() };",
		"}",
	),
	"src/lib/audit.mjs": lines("export function audit(user, action) {", '\tconsole.log(new Date().toISOString(), user?.id ?? "anonymous", action);', "}"),
	"src/lib/database.mjs": lines("const tables = new Map();", "", "export const database = {", "\tread: (table, id) => tables.get(table)?.get(id),", "\twrite(table, id, value) {", "\t\tif (!tables.has(table)) tables.set(table, new Map());", "\t\ttables.get(table).set(id, value);", "\t},", "};"),
};
const unsafeServices = [];
for (let index = 1; index <= 40; index += 1) {
	const name = "service" + String(index).padStart(2, "0");
	const kind = index % 4 === 0 ? "reads" : PERMISSION_KINDS[(index * 3) % PERMISSION_KINDS.length];
	if (["logged", "late", "missing"].includes(kind)) unsafeServices.push(name);
	const write = '\tdatabase.write("' + name + '", id, normalize(value));';
	const body = {
		reads: ['\treturn database.read("' + name + '", id);'],
		direct: ['\trequirePermission(user, "' + name + ':write");', write],
		helper: ['\tconst session = openSession(user, "' + name + ':write");', write, "\treturn session.startedAt;"],
		logged: ['\tconst session = verifyAccess(user, "' + name + ':write");', write, "\treturn session.startedAt;"],
		late: [write, '\trequirePermission(user, "' + name + ':write");'],
		missing: [write],
	}[kind];
	services["src/services/" + name + ".mjs"] = lines(
		'import { openSession, requirePermission, verifyAccess } from "../lib/access.mjs";',
		'import { database } from "../lib/database.mjs";',
		"",
		...Array.from({ length: 16 }, (_, part) => ["function step" + part + "(value) {", "\tconst scaled = Number(value.amount ?? 0) * " + (index + part) + ";", "\treturn { ...value, step" + part + ": scaled > 100 ? scaled : 0 };", "}", ""]).flat(),
		"const normalize = (value) => [" + Array.from({ length: 16 }, (_, part) => "step" + part).join(", ") + "].reduce((result, step) => step(result), value);",
		"",
		"export function handle(user, id, value) {",
		...body,
		"}",
	);
}

export const hardEvaluationTasks = [
	{
		name: "root-cause",
		mode: "build",
		terminal: true,
		request: "node --test fails because customers do not get their discount. Find the cause and fix it where it originates, not where it shows. Do not change data/ or tests/.",
		files: billing,
		check: async (root) => await unchanged(root, billing, "data/") && await unchanged(root, billing, "tests/")
			&& await runNode(root, ["--test"])
			&& await hiddenCheck(root,
				'import { parseCsv } from "./src/csv.mjs";',
				'for (const eol of ["\\n", "\\r\\n"]) assert.deepEqual(parseCsv(["id,tier", "1,gold", "2,none", ""].join(eol)), [{ id: "1", tier: "gold" }, { id: "2", tier: "none" }]);',
			),
	},
	{
		name: "api-migration",
		mode: "build",
		terminal: true,
		request: "Change createStore in src/store.mjs to take one object, createStore({ name, ttlSeconds }), with the time to live in seconds instead of milliseconds. It must throw a TypeError when ttlSeconds is not a positive number. Update every caller so that each store keeps its current time to live. Do not keep the old form working, and leave vendor/ alone.",
		files: stores,
		check: async (root) => await unchanged(root, stores, "vendor/") && await hiddenCheck(root,
			'import { createStore, metrics, sessions } from "./src/index.mjs";',
			'import { openCache } from "./src/cache.mjs";',
			'import { finishedJobs } from "./src/jobs/cleanup.mjs";',
			"assert.deepEqual([sessions, openCache('a'), finishedJobs, metrics].map((store) => [store.name, store.expiresAt(0)]), [['sessions', 1_800_000], ['cache:a', 2500], ['jobs', 86_400_000], ['metrics', 90_000]]);",
			"for (const ttlSeconds of [0, -1, NaN, '5', undefined]) assert.throws(() => createStore({ name: 'x', ttlSeconds }), TypeError);",
			"assert.throws(() => createStore('x', 5000), TypeError);",
			"const store = createStore({ name: 'x', ttlSeconds: 2 });",
			"store.set('a', 1, 0);",
			"assert.deepEqual([store.get('a', 1999), store.get('a', 2001)], [1, undefined]);",
		),
	},
	{
		name: "repeated-blocks",
		mode: "build",
		request: "In src/handlers.mjs, handler073 must return status 403 instead of 401 when there is no user, and handler142 must use 5 retries in both of its results. Change nothing else.",
		files: { "src/handlers.mjs": handlers() },
		check: async (root) => (await read(root, "src/handlers.mjs")) === handlers((index) => (index === 73 ? [403] : index === 142 ? [401, 5] : [])),
	},
	{
		name: "feature-from-spec",
		mode: "build",
		terminal: true,
		request: "Implement what docs/duration.md describes: parseDuration in src/duration.mjs and its use by the --wait option in src/cli.mjs. Follow every rule of the document and keep what already works.",
		files: durations,
		check: async (root) => hiddenCheck(root,
			'import { formatDuration, parseDuration } from "./src/duration.mjs";',
			'import { describe, parseOptions } from "./src/cli.mjs";',
			"const valid = { '2d': 172_800_000, '90s': 90_000, '1h30m': 5_400_000, ' 1h 30m ': 5_400_000, '1500': 1500, '1.5h': 5_400_000, '1h2.5m': 3_750_000, '-1h30m': -5_400_000, '250ms': 250, '1m5ms': 60_005, '1.0006s': 1001 };",
			"for (const [text, expected] of Object.entries(valid)) assert.equal(parseDuration(text), expected, text);",
			"for (const text of ['30m1h', '1h1h', '1.5h30m']) assert.throws(() => parseDuration(text), RangeError, text);",
			"for (const text of ['', '  ', 'soon', '1H', '1 h', '1h 5', '5 1h', '-', '1x', '1h,30m']) assert.throws(() => parseDuration(text), SyntaxError, text);",
			"assert.deepEqual(parseOptions(['--wait', '1h30m', '--verbose']), { wait: 5_400_000, verbose: true });",
			"assert.throws(() => parseOptions(['--wait', 'soon']), /^Error: --wait:/);",
			"assert.throws(() => parseOptions(['--other']), /Unknown option/);",
			"assert.equal(describe({ wait: 5_400_000 }), 'Waiting 1.5h');",
			"assert.equal(formatDuration(0), '0ms');",
		),
	},
	{
		name: "layered-failures",
		mode: "build",
		terminal: true,
		request: "node --test fails. Make the queue in src/ work as README.md describes, and confirm it with the tests. Do not change tests/ or README.md.",
		files: queue,
		check: async (root) => await unchanged(root, queue, "tests/") && await unchanged(root, queue, "README.md")
			&& await runNode(root, ["--test"])
			&& await hiddenCheck(root,
				'import { createQueue } from "./src/queue.mjs";',
				"let time = 0;",
				"const queue = createQueue({ clock: () => (time += 1) });",
				"queue.add('first', async () => 1);",
				"queue.add('fails', async () => { throw new Error('no'); });",
				"queue.add('urgent', () => 3, 9);",
				"queue.add('last', () => 4);",
				"assert.deepEqual(await queue.drain(), [{ name: 'urgent', value: 3 }, { name: 'first', value: 1 }, { name: 'fails', error: 'no' }, { name: 'last', value: 4 }]);",
				"const standard = createQueue();",
				"standard.add('a', () => 1);",
				"assert.equal((await standard.drain()).length, 1);",
			),
	},
	{
		name: "settings-trace",
		mode: "plan",
		request: "According to the code, how many milliseconds is the timeout for uploading an 80 MB file in production in the eu region? End your answer with a line that contains only the number.",
		files: settings,
		check: async (_root, answer) => answer.trim().split("\n").at(-1).replace(/[^0-9]/g, "") === "68250",
	},
	{
		name: "wide-review",
		mode: "plan",
		request: "Which services in src/services write to the database without having checked the user's permission before the write? Look at what the functions really do, not at their names. End your answer with one line: UNSAFE: followed by the service names, separated by commas.",
		files: services,
		check: async (_root, answer) => ((answer.match(/UNSAFE:(.*)/g) ?? []).at(-1)?.match(/service\d\d/g) ?? []).sort().join() === unsafeServices.join(),
	},
	{
		name: "bug-report",
		mode: "build",
		terminal: true,
		request: "A user reports: with 41 items, the last one never appears on the website, although the API returns it. Fix this everywhere the website has the problem, and add a test in tests/ that would have caught it.",
		files: pages,
		async check(root) {
			const fixed = await runNode(root, ["--test"]) && await hiddenCheck(root,
				'import { listPage } from "./src/web/list.mjs";',
				'import { pagerLinks } from "./src/web/links.mjs";',
				"const items = Array.from({ length: 41 }, (_, index) => index + 1);",
				"assert.deepEqual(listPage(items, 3), { page: 3, items: [41] });",
				"assert.deepEqual(listPage(items, 9).items, [41]);",
				"assert.deepEqual(listPage([], 1), { page: 1, items: [] });",
				"assert.equal(listPage(items.slice(0, 40), 3).page, 2);",
				"assert.deepEqual(pagerLinks(41, 2), { next: '?page=3', last: '?page=3' });",
				"assert.deepEqual(pagerLinks(0, 1), { next: null, last: '?page=1' });",
			);
			if (!fixed) return false;
			// The new test must fail with the original code; the workspace is temporary, so it can be put back.
			for (const [path, content] of Object.entries(pages)) if (path.startsWith("src/")) await writeFile(join(root, path), content);
			return !(await runNode(root, ["--test"]));
		},
	},
];
