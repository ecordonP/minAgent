# Runs in the sandbox's shared network (sandbox.mjs shareNetwork()) and holds it open: python3 -I -c <this file>
# It prints "ready <pid>" and then exchanges frames with port-relay.mjs: type (1 byte), connection (4), length (4), data.
# L sets the ports to listen on and R answers it; O opens a connection, D is data, E the end of one direction, C closes.
# Nothing here decides what may be reached: port-relay.mjs connects only to the ports that the user opened.
import asyncio, itertools, os, shutil, struct, subprocess, sys, tempfile, threading

MAX_BUFFERED = 64 * 1024 * 1024
MYSQL_PORT = 3306
# For PHP and the mysql client, localhost means this socket and not the port. sandbox-runner.py finds it through the
# working directory of this process and shows it to the commands in /run/mysqld.
MYSQL_SOCKET = "mysqld.sock"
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
	address = writer.get_extra_info("sockname")
	send(b"O", number, struct.pack(">H", address[1] if isinstance(address, tuple) else MYSQL_PORT))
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


def stop_listening():
	while servers:
		servers.pop().close()
	if os.path.exists(MYSQL_SOCKET):
		os.unlink(MYSQL_SOCKET)


async def listen(ports):
	stop_listening()
	for writer in list(writers.values()):
		writer.transport.abort()
	try:
		for port in ports:
			servers.append(await asyncio.start_server(accept, "127.0.0.1", port))
		if MYSQL_PORT in ports:
			servers.append(await asyncio.start_unix_server(accept, MYSQL_SOCKET))
		send(b"R", 0)
	except OSError as error:
		stop_listening()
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
	shutil.rmtree(os.getcwd(), ignore_errors=True)
	os._exit(0)


async def main():
	subprocess.run(["ip", "link", "set", "lo", "up"], check=True)
	os.chdir(tempfile.mkdtemp(prefix="minagent-network-", dir="/var/tmp"))
	# Recent MySQL clients demand TLS, which local servers such as XAMPP's lack; these connections stay on this computer.
	with open("my.cnf", "w") as file:
		file.write("[client]\nskip-ssl\n")
	os.write(1, f"ready {os.getpid()}\n".encode())
	threading.Thread(target=read_frames, args=(asyncio.get_running_loop(),), daemon=True).start()
	await asyncio.Event().wait()


asyncio.run(main())
