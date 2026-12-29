// Finds the part of a shell command that refers to a place outside directory, or null when there is none. YOLO mode
// asks before running such commands. It reads only the command text and prefers asking when in doubt (any "..", "~", or
// environment variable counts). It is not a sandbox: a program or script the command starts can still go anywhere.
export function outsideReference(command, directory, platform = process.platform) {
	const windows = platform === "win32";
	// Quotes, and ^ in cmd.exe, can split a path without changing it.
	const text = command.replace(windows ? /["'^]/g : /["'\\]/g, "");
	const comparable = (value) => (windows ? value.replaceAll("\\", "/").toLowerCase() : value);
	const root = comparable(directory).replace(/\/+$/, "");
	const isInside = (index) => {
		const rest = comparable(text.slice(index));
		return rest.startsWith(root) && /^(?:$|[/\s&|;,)<>])/.test(rest.slice(root.length));
	};
	const always = [
		/(?:^|[\s=:;,&|()<>\\/])\.\.(?=$|[\s;,&|()<>\\/])/g, // .. as a path segment
		/\b(?:cd|chdir|pushd|dir)\.\./gi, // cmd.exe accepts cd..
		/(?:^|[\s=:;,&|()<>])~(?=$|[\s\w\\/])/g,
		/\$(?:\{|env:)?[A-Za-z_]\w*/gi,
		/file:/gi,
		...(windows ? [/%[A-Za-z_][^%\s]*%/g, /![A-Za-z_]\w*!/g] : []),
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
