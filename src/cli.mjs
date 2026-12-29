import { parseArgs } from "node:util";

export const USAGE = `Usage: minagent [--plan]
       minagent -p "request" [--plan] [--stdin] [--json]

  -p, --print   Run one request without the interactive terminal and print the answer to stdout; progress goes to
                stderr. Anything that would ask for approval is refused.
  --stdin       Add the text piped to stdin to the request (or use it as the request).
  --json        Print a JSON object instead of the answer text.
  --plan        Start in plan mode.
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
			help: { type: "boolean", short: "h", default: false },
		},
	});
	const request = positionals.join(" ").trim();
	if (!values.print && !values.help) {
		if (request || values.stdin || values.json) throw new Error("A request, --stdin, and --json need -p.");
	}
	if (values.print && !request && !values.stdin) throw new Error("-p needs a request, or --stdin to read it from standard input.");
	return { ...values, request };
}

export async function readAll(stream) {
	const chunks = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}
