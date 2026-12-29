import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnvironment } from "./config.mjs";

const MAX_GIT_OUTPUT_BYTES = 256 * 1024 * 1024;

// Runs git without a shell and resolves stdout as a Buffer.
function git(cwd, args, env = {}) {
	// GIT_DIR and similar variables would point git at another repository.
	const inherited = Object.fromEntries(Object.entries(childEnvironment()).filter(([name]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY)$/i.test(name)));
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd, env: { ...inherited, ...env }, encoding: "buffer", maxBuffer: MAX_GIT_OUTPUT_BYTES, windowsHide: true }, (error, stdout, stderr) => {
			if (!error) resolve(stdout);
			else reject(new Error(error.code === "ENOENT" ? "Git is not installed or not in PATH." : `git ${args[0]} failed: ${stderr.toString("utf8").trim() || error.message}`));
		});
	});
}

const gitText = async (...args) => (await git(...args)).toString("utf8").replace(/\r?\n$/, "");

// Records every file git does not ignore, committed or not, as an unreferenced commit; the real index, branches, and
// files are not touched.
async function snapshot(directory) {
	const temporary = await mkdtemp(join(tmpdir(), "minagent-index-"));
	try {
		const env = { GIT_INDEX_FILE: join(temporary, "index") };
		// Starting from the real index lets git skip unchanged files.
		await copyFile(await gitText(directory, ["rev-parse", "--path-format=absolute", "--git-path", "index"]), env.GIT_INDEX_FILE).catch((error) => {
			if (error?.code !== "ENOENT") throw error;
		});
		await git(directory, ["add", "-A"], env);
		const tree = await gitText(directory, ["write-tree"], env);
		const identity = { GIT_AUTHOR_NAME: "MinAgent", GIT_AUTHOR_EMAIL: "minagent@localhost", GIT_COMMITTER_NAME: "MinAgent", GIT_COMMITTER_EMAIL: "minagent@localhost" };
		return await gitText(directory, ["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", "HEAD", "-m", "MinAgent worktree snapshot"], identity);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

// Creates a Git worktree under baseDirectory with the current state of the repository that contains projectDirectory,
// including uncommitted and untracked files but not ignored ones. rootDirectory is the matching folder inside it.
export async function createWorktree({ projectDirectory, baseDirectory }) {
	let repository;
	try {
		repository = await gitText(projectDirectory, ["rev-parse", "--show-toplevel"]);
		await git(projectDirectory, ["rev-parse", "--verify", "HEAD^{commit}"]);
	} catch (error) {
		throw new Error(`--worktree needs a Git repository with at least one commit. ${error.message}`);
	}
	const prefix = await gitText(projectDirectory, ["rev-parse", "--show-prefix"]);
	await mkdir(baseDirectory, { recursive: true });
	const path = join(await realpath(baseDirectory), randomBytes(4).toString("hex"));
	const patchPath = `${path}.patch`;
	// The state that later changes are compared with; apply() moves it forward.
	let base = await snapshot(repository);
	await git(repository, ["worktree", "add", "--detach", path, base]);
	const rootDirectory = join(path, prefix);
	// The folder has no files yet when everything in it is ignored.
	await mkdir(rootDirectory, { recursive: true });

	// Options that make the patch independent of the user's diff settings.
	const diff = (options, target) => git(path, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", ...options, base, target]);

	async function writePatch(target) {
		await writeFile(patchPath, await diff(["--binary", "--full-index"], target));
		return patchPath;
	}

	return {
		path,
		rootDirectory,
		// { files, stat, text, ignored }: changes since the start or the last apply(), and files git ignores, which
		// are never part of the patch.
		async changes() {
			const target = await snapshot(path);
			const [names, stat, text, ignored] = await Promise.all([
				diff(["--name-only", "-z"], target),
				diff(["--stat"], target),
				diff([], target),
				git(path, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]),
			]);
			const list = (buffer) => buffer.toString("utf8").split("\0").filter(Boolean);
			return { files: list(names), stat: stat.toString("utf8").trimEnd(), text: text.toString("utf8").trimEnd(), ignored: list(ignored) };
		},
		// Applies the changes to the project's files, all or none, without staging or committing them.
		async apply() {
			const target = await snapshot(path);
			await writePatch(target);
			try {
				await git(repository, ["apply", "--whitespace=nowarn", patchPath]);
			} catch (error) {
				throw new Error(`The changes do not fit the current files of the project, so none was applied; they are still in the worktree and in ${patchPath}. ${error.message}`);
			}
			base = target;
			await rm(patchPath, { force: true });
		},
		// Puts the worktree back to its state at the start or the last apply(); ignored files stay.
		async discard() {
			await git(path, ["reset", "--hard", base]);
			await git(path, ["clean", "-fd"]);
		},
		savePatch: async () => writePatch(await snapshot(path)),
		async remove() {
			await git(repository, ["worktree", "remove", "--force", path]);
			await rm(patchPath, { force: true });
		},
	};
}
