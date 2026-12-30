# Runs one shell command with bubblewrap: python3 -I -c <this file> <workspace> <on|network|pid> <command>
# With a pid, the command joins the network of that process (sandbox.mjs shareNetwork()).
# (sandbox.mjs starts it, through wsl.exe on Windows). The command sees the system read-only and the workspace through
# an overlay; when it ends, its changes are copied to the real workspace, except those to .git, whose configuration and
# hooks would run outside the sandbox. Mounting the workspace writable would not protect .git: on Windows drives .GIT
# or GIT~1 reach it past a read-only mount. A stopped run copies nothing.
import os, re, shutil, signal, stat, struct, subprocess, sys, tempfile

workspace, mode, command = sys.argv[1:4]
user, group = os.getuid(), os.getgid()
failures = []
git_changed = False


class Stopped(Exception):
	pass


def stop(*_):
	raise Stopped()


# Refuses AF_VSOCK sockets, which reach the Windows host from any network namespace, io_uring, which could create
# them past this filter, and system calls of other architectures.
def seccomp_filter():
	arch, socket_call = {"x86_64": (0xC000003E, 41), "aarch64": (0xC00000B7, 198)}[os.uname().machine]
	load, equal, at_least, result = 0x20, 0x15, 0x35, 0x06
	allow, refuse = 0x7FFF0000, 0x00050001
	program = [
		(load, 0, 0, 4), (equal, 0, 7, arch),
		(load, 0, 0, 0), (at_least, 5, 0, 0x40000000), (equal, 4, 0, 425), (equal, 0, 2, socket_call),
		(load, 0, 0, 16), (equal, 1, 0, 40),
		(result, 0, 0, allow), (result, 0, 0, refuse),
	]
	return b"".join(struct.pack("<HBBI", *instruction) for instruction in program)


def bwrap_arguments(upper, work, filter_fd):
	arguments = ["bwrap", "--unshare-user", "--unshare-all", "--disable-userns", "--die-with-parent", "--new-session", "--seccomp", str(filter_fd), "--clearenv"]
	if mode != "on":
		arguments.append("--share-net")
	if mode.isdigit():
		arguments = ["nsenter", "-t", mode, "-U", "-n", "--preserve-credentials"] + arguments
	arguments += ["--uid", str(user), "--gid", str(group)]
	for name, value in (("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"), ("HOME", "/tmp"), ("LANG", "C.UTF-8")):
		arguments += ["--setenv", name, value]
	arguments += ["--ro-bind", "/usr", "/usr"]
	for name in ("bin", "sbin", "lib", "lib64"):
		if os.path.islink("/" + name):
			arguments += ["--symlink", os.readlink("/" + name), "/" + name]
		else:
			arguments += ["--ro-bind-try", "/" + name, "/" + name]
	for name in ("alternatives", "ssl", "passwd", "group", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "nsswitch.conf", "hosts", "resolv.conf", "localtime", "java", "php", "R", "python3", "nodejs", "npmrc"):
		arguments += ["--ro-bind-try", "/etc/" + name, "/etc/" + name]
	arguments += ["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
	if mode.isdigit():
		network_directory = os.readlink(f"/proc/{mode}/cwd")
		if os.path.exists(os.path.join(network_directory, "mysqld.sock")):
			arguments += ["--ro-bind", network_directory, "/run/mysqld", "--symlink", "/run", "/var/run", "--ro-bind", os.path.join(network_directory, "my.cnf"), "/etc/mysql/my.cnf"]
	arguments += ["--overlay-src", workspace, "--overlay", upper, work, workspace, "--chdir", workspace]
	return arguments + ["/bin/bash", "-c", command]


def lstat(path):
	try:
		return os.lstat(path)
	except FileNotFoundError:
		return None


def is_git(name, target, target_stat):
	plain = name.lower().rstrip(" .")
	if plain == ".git" or re.fullmatch(r"git~\d+", plain):
		return True
	git_stat = lstat(os.path.join(os.path.dirname(target), ".git"))
	return bool(target_stat and git_stat and os.path.samestat(target_stat, git_stat))


def contains_git(directory):
	return any(name.lower() == ".git" for _, names, files in os.walk(directory) for name in names + files)


def remove(target, target_stat):
	if stat.S_ISDIR(target_stat.st_mode):
		if contains_git(target):
			raise OSError("it contains a Git repository, which is not deleted")
		shutil.rmtree(target)
	else:
		os.unlink(target)


def is_opaque(path):
	try:
		return os.getxattr(path, "user.overlay.opaque", follow_symlinks=False) in (b"y", b"Y")
	except OSError:
		return False


def copy_file(source, target, source_stat, target_stat):
	temporary = os.path.join(os.path.dirname(target), ".minagent-" + os.urandom(6).hex())
	try:
		shutil.copyfile(source, temporary)
		if source_stat.st_mode & 0o111:
			os.chmod(temporary, 0o755)
		os.utime(temporary, ns=(source_stat.st_atime_ns, source_stat.st_mtime_ns))
		# A new name replaces the file, so a hard link to a file outside is cut instead of written through.
		os.replace(temporary, target)
	finally:
		if os.path.lexists(temporary):
			os.unlink(temporary)


def copy_changes(source_directory, target_directory):
	global git_changed
	for entry in sorted(os.scandir(source_directory), key=lambda item: item.name):
		target = os.path.join(target_directory, entry.name)
		try:
			source_stat, target_stat = entry.stat(follow_symlinks=False), lstat(target)
			if is_git(entry.name, target, target_stat):
				# git status rewrites the index; that alone is no change worth a note.
				if not entry.is_dir(follow_symlinks=False) or any(name != "index" for _, _, files in os.walk(entry.path) for name in files):
					git_changed = True
				continue
			if target_stat and stat.S_ISLNK(target_stat.st_mode):
				raise OSError("links are not changed")
			if stat.S_ISCHR(source_stat.st_mode) and source_stat.st_rdev == 0:
				if target_stat:
					remove(target, target_stat)
			elif stat.S_ISDIR(source_stat.st_mode):
				if target_stat and (not stat.S_ISDIR(target_stat.st_mode) or is_opaque(entry.path)):
					remove(target, target_stat)
					target_stat = None
				if not target_stat:
					os.mkdir(target)
				copy_changes(entry.path, target)
			elif stat.S_ISREG(source_stat.st_mode):
				if target_stat and stat.S_ISDIR(target_stat.st_mode):
					remove(target, target_stat)
				copy_file(entry.path, target, source_stat, target_stat)
			else:
				raise OSError("links and special files are not copied")
		except OSError as error:
			failures.append(f"{os.path.relpath(target, workspace)}: {error.strerror or error}")


def main():
	global workspace
	for name in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
		signal.signal(name, stop)
	if re.match(r"[A-Za-z]:", workspace):
		workspace = subprocess.run(["wslpath", "-a", workspace], check=True, capture_output=True, text=True).stdout.rstrip("\n")
	workspace = os.path.realpath(workspace)
	run_directory = tempfile.mkdtemp(prefix="minagent-sandbox-", dir="/var/tmp")
	try:
		upper, work = os.path.join(run_directory, "upper"), os.path.join(run_directory, "work")
		os.mkdir(upper)
		os.mkdir(work)
		filter_fd, write_fd = os.pipe()
		os.write(write_fd, seccomp_filter())
		os.close(write_fd)
		exit_code = subprocess.run(bwrap_arguments(upper, work, filter_fd), stdin=subprocess.DEVNULL, pass_fds=(filter_fd,)).returncode
		copy_changes(upper, workspace)
	finally:
		for name in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
			signal.signal(name, signal.SIG_IGN)
		# The overlay leaves a folder without permissions.
		subprocess.run(["chmod", "-R", "u+rwX", run_directory], stderr=subprocess.DEVNULL)
		shutil.rmtree(run_directory, ignore_errors=True)
	if git_changed:
		print("[sandbox] Changes inside .git were not kept: the sandbox cannot commit or configure Git.", file=sys.stderr)
	for failure in failures[:20]:
		print(f"[sandbox] Not copied to the workspace: {failure}", file=sys.stderr)
	if len(failures) > 20:
		print(f"[sandbox] ... and {len(failures) - 20} more.", file=sys.stderr)
	return exit_code or (1 if failures else 0)


try:
	sys.exit(main())
except Stopped:
	sys.exit(130)
