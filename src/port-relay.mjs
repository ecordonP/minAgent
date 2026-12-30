import { connect } from "node:net";

const HEADER_BYTES = 9;
const MAX_BUFFERED = 64 * 1024 * 1024;
const MAX_LOCAL_PORTS = 10;
// Apache, Apache with TLS, and MySQL, as XAMPP installs them.
const DEFAULT_LOCAL_PORTS = [80, 443, 3306];

export const OPEN_LOCAL_SERVERS_TOOL = {
	type: "function",
	function: {
		name: "open_local_servers",
		description: "Ask the user to let your commands reach servers running on their computer, such as Apache, PHP, and MySQL from XAMPP. They are unreachable from the sandbox until the user accepts; then they answer on 127.0.0.1. Call it as soon as a task needs such a server, instead of looking for another way or asking for WSL or Windows changes.",
		parameters: {
			type: "object",
			properties: {
				ports: { type: "array", items: { type: "integer" }, maxItems: MAX_LOCAL_PORTS, description: `Ports to open. Default: ${DEFAULT_LOCAL_PORTS.join(", ")} (Apache and MySQL)` },
			},
		},
	},
};

// The ports argument of open_local_servers.
export function requestedLocalPorts(value) {
	if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) return DEFAULT_LOCAL_PORTS;
	const ports = Array.isArray(value) ? parseLocalPorts(value.join(" ")) : null;
	if (!ports?.length) throw new Error(`ports must be up to ${MAX_LOCAL_PORTS} port numbers.`);
	return ports;
}

// IPv4 first, as MySQL accounts often allow only that; some development servers listen only on IPv6.
const connectLocal = (port) => connect({
	port, host: "localhost", autoSelectFamily: true, allowHalfOpen: true,
	lookup: (_host, _options, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]),
});

// "on", "off", or port numbers. Returns null when the text is none of them.
export function parseLocalPorts(text) {
	const value = text.trim().toLowerCase();
	if (value === "on") return DEFAULT_LOCAL_PORTS;
	if (value === "off") return [];
	const ports = [...new Set(value.split(/[\s,]+/).map((part) => (/^\d{1,5}$/.test(part) ? Number(part) : 0)))];
	return ports.length <= MAX_LOCAL_PORTS && ports.every((port) => port >= 1 && port <= 65535) ? ports : null;
}

// Whether a server on this computer accepts connections on port.
export function localPortAnswers(port) {
	return new Promise((resolve) => {
		const socket = connectLocal(port);
		const finish = (answers) => {
			socket.destroy();
			resolve(answers);
		};
		socket.setTimeout(2000, () => finish(false));
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

// Carries connections from the sandbox to servers on this computer, over the input and output of port-relay.py. It
// needs no route between both, which WSL blocks or not depending on its network mode and the firewall. Only the ports
// given to open() are connected, whatever the other side asks for.
export function createPortRelay(output) {
	const sockets = new Map();
	let ports = [];
	let received = Buffer.alloc(0);
	let answer = null;
	output.setMaxListeners(0);

	function send(type, number, data = Buffer.alloc(0)) {
		const header = Buffer.alloc(HEADER_BYTES);
		header.write(type, "latin1");
		header.writeUInt32BE(number, 1);
		header.writeUInt32BE(data.length, 5);
		return output.writable && output.write(Buffer.concat([header, data]));
	}

	function openConnection(number, port) {
		if (!ports.includes(port)) {
			send("C", number);
			return;
		}
		const socket = connectLocal(port);
		sockets.set(number, socket);
		socket.on("data", (chunk) => {
			if (send("D", number, chunk)) return;
			socket.pause();
			output.once("drain", () => socket.resume());
		});
		socket.on("end", () => send("E", number));
		socket.on("error", () => {});
		socket.on("close", () => {
			if (sockets.delete(number)) send("C", number);
		});
	}

	function handle(type, number, data) {
		if (type === "R") answer?.(data.toString());
		else if (type === "O") openConnection(number, data.readUInt16BE());
		const socket = sockets.get(number);
		if (type === "D" && socket) {
			socket.write(data);
			if (socket.writableLength > MAX_BUFFERED) socket.destroy();
		} else if (type === "E") socket?.end();
		else if (type === "C" && sockets.delete(number)) socket.destroy();
	}

	return {
		get ports() {
			return ports;
		},
		receive(chunk) {
			received = Buffer.concat([received, chunk]);
			while (received.length >= HEADER_BYTES) {
				const end = HEADER_BYTES + received.readUInt32BE(5);
				if (received.length < end) return;
				const [type, number, data] = [received.toString("latin1", 0, 1), received.readUInt32BE(1), received.subarray(HEADER_BYTES, end)];
				received = received.subarray(end);
				handle(type, number, data);
			}
		},
		// Replaces the open ports and cuts the connections to the earlier ones.
		async open(nextPorts) {
			ports = [];
			for (const socket of sockets.values()) socket.destroy();
			const data = Buffer.alloc(nextPorts.length * 2);
			nextPorts.forEach((port, index) => data.writeUInt16BE(port, index * 2));
			const error = await new Promise((resolve) => {
				answer = resolve;
				send("L", 0, data);
			});
			if (error) throw new Error(`Could not open the ports in the sandbox: ${error}`);
			ports = nextPorts;
		},
		close() {
			ports = [];
			answer?.("the sandbox network ended");
			for (const socket of sockets.values()) socket.destroy();
		},
	};
}
