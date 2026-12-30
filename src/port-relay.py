# Runs in the sandbox's shared network (sandbox.mjs shareNetwork()) and holds it open: python3 -I -c <this file>
# It prints "ready <pid>" and then exchanges frames with port-relay.mjs: type (1 byte), connection (4), length (4), data.
# L sets the ports to listen on and R answers it; O opens a connection, D is data, E the end of one direction, C closes.
# Nothing here decides what may be reached: port-relay.mjs connects only to the ports that the user opened.
import asyncio, itertools, os, struct, subprocess, sys, threading

MAX_BUFFERED = 64 * 1024 * 1024
writers = {}
servers = []
numbers = itertools.count(1)


def send(kind, number, data=b""):
	frame = memoryview(kind + struct.pack(">II", number, len(data)) + data)
	while frame:
		frame = frame[os.write(1, frame):]


async def accept(reader, writer):
	number = next(numbers)
	writers[number] = writer
	send(b"O", number, struct.pack(">H", writer.get_extra_info("sockname")[1]))
	try:
		while data := await reader.read(65536):
			send(b"D", number, data)
		send(b"E", number)
		await writer.wait_closed()
	except OSError:
		pass
	finally:
		writers.pop(number, None)
		writer.close()
		send(b"C", number)


async def listen(ports):
	while servers:
		servers.pop().close()
	for writer in list(writers.values()):
		writer.transport.abort()
	try:
		for port in ports:
			servers.append(await asyncio.start_server(accept, "127.0.0.1", port))
		send(b"R", 0)
	except OSError as error:
		while servers:
			servers.pop().close()
		send(b"R", 0, str(error).encode())


def handle(kind, number, data):
	if kind == b"L":
		handle.task = asyncio.ensure_future(listen(struct.unpack(f">{len(data) // 2}H", data)))
		return
	writer = writers.get(number)
	if not writer or writer.is_closing():
		return
	if kind == b"D":
		writer.write(data)
		if writer.transport.get_write_buffer_size() > MAX_BUFFERED:
			writer.transport.abort()
	elif kind == b"E":
		writer.write_eof()
	elif kind == b"C":
		writer.close()


def read_frames(loop):
	while len(header := sys.stdin.buffer.read(9)) == 9:
		number, length = struct.unpack(">II", header[1:])
		loop.call_soon_threadsafe(handle, header[:1], number, sys.stdin.buffer.read(length))
	# MinAgent ended.
	os._exit(0)


async def main():
	subprocess.run(["ip", "link", "set", "lo", "up"], check=True)
	os.write(1, f"ready {os.getpid()}\n".encode())
	threading.Thread(target=read_frames, args=(asyncio.get_running_loop(),), daemon=True).start()
	await asyncio.Event().wait()


asyncio.run(main())
