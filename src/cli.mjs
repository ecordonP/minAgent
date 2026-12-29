import { parseArgs } from "node:util";

export const USAGE = `Usage: minagent [--plan | --yolo] [--worktree]
       minagent -p "request" [--plan | --yolo] [--worktree] [--persistent] [--stdin] [--json]

  -p, --print   Run one request without the interactive terminal and print the answer to stdout; progress goes to
                stderr. Anything that would ask for approval is refused.
  --stdin       Add the text piped to stdin to the request (or use it as the request).
  --json        Print a JSON object instead of the answer text.
  --plan        Start in plan mode.
  --yolo        Start in YOLO mode: file changes and commands in the working directory do not ask.
  --worktree    Work on a copy of the Git repository; review the changes with /worktree before applying them.
                With -p, the copy and a patch are kept and nothing is applied.
  --persistent  With -p, treat the request as a goal and keep working until it is met.
  -h, --help    Show this help.

Exit codes with -p: 0 answered, 1 failed, 2 wrong arguments, 130 stopped with Ctrl+C.`;

// Parses the command line. Throws an Error with a readable message for wrong arguments.
export function parseCommandLine(argv) {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			print: { type: "boolean", short: "p", default: false },
			stdin: { type: "boolean", default: false },
			json: { type: "boolean", default: false },
			plan: { type: "boolean", default: false },
			yolo: { type: "boolean", default: false },
			worktree: { type: "boolean", default: false },
			persistent: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	const request = positionals.join(" ").trim();
	if (!values.print && !values.help) {
		if (request || values.stdin || values.json || values.persistent) throw new Error("A request, --stdin, --json, and --persistent need -p.");
	}
	if (values.plan && (values.yolo || values.persistent)) throw new Error("--plan cannot be combined with --yolo or --persistent.");
	if (values.print && !request && !values.stdin) throw new Error("-p needs a request, or --stdin to read it from standard input.");
	return { ...values, request };
}

export async function readAll(stream) {
	const chunks = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}
