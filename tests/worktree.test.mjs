import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree } from "../src/worktree.mjs";

// A repository with a committed, an edited, an untracked, and an ignored file, and MinAgent started in its sub folder.
async function createRepository(t, { autocrlf = "false" } = {}) {
	const root = await mkdtemp(join(tmpdir(), "minagent-worktree-test-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
	const repository = join(root, "repository with spaces");
	const git = (...args) => execFileSync("git", args, { cwd: repository, stdio: ["ignore", "pipe", "ignore"] }).toString();
	const eol = autocrlf === "true" ? "\r\n" : "\n";
	await mkdir(join(repository, "sub"), { recursive: true });
	git("init", "-q");
	for (const [name, value] of [["core.autocrlf", autocrlf], ["user.name", "t"], ["user.email", "t@localhost"], ["diff.noprefix", "true"]]) git("config", name, value);
	await writeFile(join(repository, ".gitignore"), "ignored/\n");
	await writeFile(join(repository, "sub", "committed.txt"), ["one", "two", "three", ""].join(eol));
	await writeFile(join(repository, "gone.txt"), "x");
	git("add", "-A");
	git("commit", "-q", "-m", "first");
	await writeFile(join(repository, "sub", "committed.txt"), ["one", "two edited", "three", ""].join(eol));
	await writeFile(join(repository, "sub", "untracked.txt"), "new");
	await mkdir(join(repository, "ignored"));
	await writeFile(join(repository, "ignored", "secret.txt"), "secret");
	const projectDirectory = join(repository, "sub");
	const open = () => createWorktree({ projectDirectory, baseDirectory: join(root, "worktrees") });
	return { repository, projectDirectory, git, eol, open };
}

for (const autocrlf of ["false", "true"]) {
	test(`a worktree starts from uncommitted files and applies its changes (autocrlf=${autocrlf})`, async (t) => {
		const { repository, projectDirectory, git, eol, open } = await createRepository(t, { autocrlf });
		const statusBefore = git("status", "--porcelain");
		const worktree = await open();
		const inCopy = (name) => join(worktree.rootDirectory, name);
		assert.equal(await readFile(inCopy("committed.txt"), "utf8"), ["one", "two edited", "three", ""].join(eol));
		assert.equal(await readFile(inCopy("untracked.txt"), "utf8"), "new");
		await assert.rejects(access(join(worktree.path, "ignored")), { code: "ENOENT" });
		assert.deepEqual((await worktree.changes()).files, []);

		const binary = Buffer.from([0, 255, 10, 13, 0]);
		await writeFile(inCopy("committed.txt"), ["one", "two edited", "THREE", ""].join(eol));
		await writeFile(inCopy("binary.bin"), binary);
		await writeFile(inCopy("ñandú.txt"), "ñ");
		await rm(join(worktree.path, "gone.txt"));
		await mkdir(join(worktree.path, "ignored"));
		await writeFile(join(worktree.path, "ignored", "log.txt"), "x");
		const changes = await worktree.changes();
		assert.deepEqual(changes.files.sort(), ["gone.txt", "sub/binary.bin", "sub/committed.txt", "sub/ñandú.txt"]);
		assert.deepEqual(changes.ignored, ["ignored/"]);
		assert.match(changes.text, /^\+THREE/m);
		assert.equal(git("status", "--porcelain"), statusBefore, "the project is untouched until apply");

		const stagedBefore = git("diff", "--cached");
		await worktree.apply();
		assert.equal(await readFile(join(projectDirectory, "committed.txt"), "utf8"), ["one", "two edited", "THREE", ""].join(eol));
		assert.deepEqual(await readFile(join(projectDirectory, "binary.bin")), binary);
		assert.equal(await readFile(join(projectDirectory, "ñandú.txt"), "utf8"), "ñ");
		await assert.rejects(access(join(repository, "gone.txt")), { code: "ENOENT" });
		assert.equal(git("diff", "--cached"), stagedBefore, "nothing is staged");

		assert.deepEqual((await worktree.changes()).files, [], "applied changes are not offered again");
		await writeFile(inCopy("untracked.txt"), "second");
		await worktree.apply();
		assert.equal(await readFile(join(projectDirectory, "untracked.txt"), "utf8"), "second");
		await worktree.remove();
		assert.equal(git("worktree", "list").trim().split("\n").length, 1);
	});
}

test("a conflicting apply changes nothing, and discard restores the copy", async (t) => {
	const { projectDirectory, git, open } = await createRepository(t);
	const worktree = await open();
	// Changes that the model committed inside the copy count too.
	await writeFile(join(worktree.rootDirectory, "committed.txt"), "from the model\n");
	execFileSync("git", ["commit", "-qam", "model"], { cwd: worktree.path, stdio: "ignore" });
	await writeFile(join(worktree.rootDirectory, "other.txt"), "other");
	await writeFile(join(projectDirectory, "committed.txt"), "changed by the user meanwhile\n");
	const statusBefore = git("status", "--porcelain");
	await assert.rejects(worktree.apply(), /none was applied/);
	assert.equal(await readFile(join(projectDirectory, "committed.txt"), "utf8"), "changed by the user meanwhile\n");
	assert.equal(git("status", "--porcelain"), statusBefore);
	assert.deepEqual((await worktree.changes()).files, ["sub/committed.txt", "sub/other.txt"]);
	await worktree.discard();
	assert.deepEqual((await worktree.changes()).files, []);
	assert.equal(await readFile(join(worktree.rootDirectory, "committed.txt"), "utf8"), "one\ntwo edited\nthree\n");
	await worktree.remove();
});
