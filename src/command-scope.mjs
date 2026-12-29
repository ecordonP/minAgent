// Finds the part of a shell command that refers to a place outside directory, or null when there is none. YOLO mode
// asks before running such commands. It reads only the command text and prefers asking when in doubt (any "..", "~", or
// environment variable counts). It is not a sandbox: a program or script the command starts can still go anywhere.
export function outsideReference(command, directory, platform = process.platform) {
	const windows = platform === "win32";
	// Code passed to an interpreter (node -e "...") is not shell syntax: there, // is a comment and { a: 1 } no drive.
	// Only quotes that the shell takes literally count: for cmd.exe \" ends the text, and sh expands inside "...".
	const inlineCode = /\b(?:node|deno|bun|python3?|py|ruby|perl)(?:\.exe)?(?:\s+-[\w-]+(?:=[^\s"'&|<>]*)?)*?\s+(?:-e|-p|-pe|-c|--eval|--print|eval)\s+/.source;
	const codePattern = new RegExp(inlineCode + (windows ? '"([^"]*)"' : "'([^']*)'"), "gi");
	const codes = [];
	const shellText = command.replace(codePattern, (_match, code) => {
		codes.push(code);
		return " ";
	});
	for (const code of codes) {
		const reference = outsideReferenceInCode(code, directory, windows);
		if (reference) return reference;
	}
	// cmd.exe replaces %NAME% inside quotes too.
	const variable = windows && command.match(/%[A-Za-z_][^%\s]*%/);
	if (variable) return variable[0];
	// Quotes, and ^ in cmd.exe, can split a path without changing it.
	const text = shellText.replace(windows ? /["'^]/g : /["'\\]/g, "");
	const isInside = (index) => startsInside(text.slice(index), directory, windows);
	const always = [
		/(?:^|[\s=:;,&|()<>\\/])\.\.(?=$|[\s;,&|()<>\\/])/g, // .. as a path segment
		/\b(?:cd|chdir|pushd|dir)\.\./gi, // cmd.exe accepts cd..
		/(?:^|[\s=:;,&|()<>])~(?=$|[\s\w\\/])/g,
		/\$(?:\{|env:)?[A-Za-z_]\w*/gi,
		/file:/gi,
		...(windows ? [/![A-Za-z_]\w*!/g] : []),
	];
	const absolute = windows
		? [/(?<![A-Za-z0-9])[A-Za-z]:[\\/]/g, /(?<=^|[\s=&|()<>])[A-Za-z]:(?![\\/])/g, /(?<=^|[\s=&|()<>]|\bcd)\\/g, /(?<=^|[\s=&|()<>])\/(?:\/|[^\s/]+\/)/g]
		: [/(?<=^|[\s=:;,&|()<>])\/(?!dev\/null(?:$|[\s;&|)]))/g];
	const found = [
		...always.flatMap((pattern) => [...text.matchAll(pattern)]),
		...absolute.flatMap((pattern) => [...text.matchAll(pattern)]).filter((match) => !isInside(match.index)),
	].sort((left, right) => left.index - right.index)[0];
	return found ? text.slice(found.index).trim().split(/[\s&|;]/)[0].slice(0, 200) || found[0].trim() : null;
}

function startsInside(value, directory, windows) {
	const comparable = (path) => (windows ? path.replaceAll("\\", "/").toLowerCase() : path);
	const root = comparable(directory).replace(/\/+$/, "");
	const rest = comparable(value);
	return rest.startsWith(root) && /^(?:$|[/\s&|;,)<>"'`])/.test(rest.slice(root.length));
}

// Paths and lookups in code that lead outside: "..", drives, network and system folders, the home, and the environment.
function outsideReferenceInCode(code, directory, windows) {
	const text = code.replaceAll("\\\\", "\\");
	const patterns = [
		/(?<=^|[\s"'`(\\/])\.\.(?=$|["'`\\/])/g,
		/(?<![A-Za-z0-9])[A-Za-z]:[\\/]/g,
		/(?<=["'`])[\\/]{2}\w/g,
		/(?<=["'`])\/(?:etc|home|root|usr|var|tmp|opt|mnt|proc|sys|dev|srv|media|run|boot|Users|Windows|[a-z])(?=["'`/])/g,
		/(?<=["'`])~(?=["'`\\/])/g,
		/file:/gi,
		/\b(?:homedir|expanduser|environ|getenv)\b|\bprocess\.env\b|\bENV\b/g,
	];
	const found = patterns.flatMap((pattern) => [...text.matchAll(pattern)])
		.filter((match) => !startsInside(text.slice(match.index), directory, windows))
		.sort((left, right) => left.index - right.index)[0];
	return found ? text.slice(found.index).split(/[\s"'`),;]/)[0].slice(0, 200) || found[0] : null;
}
