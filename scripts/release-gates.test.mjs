import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	COMMANDS,
	childEnvironment,
	preflight,
	runGates,
} from "./release-gates.mjs";

// No subprocess in a temporary repository may inherit another worktree,
// index, object database, hooks or git-config injection from the parent.
const fixtureEnv = {
	PATH: process.env.PATH,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
};

test("review command reclaims only unchanged disposable worktrees, retaining failures and local evidence", () => {
	const temp = mkdtempSync(join(tmpdir(), "review-command-"));
	const root = join(temp, "repo");
	mkdirSync(root);
	const git = (...args) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8", env: fixtureEnv });
	try {
		git("init", "-q");
		mkdirSync(join(root, "scripts"));
		const script = "scripts/review-worktree.sh";
		writeFileSync(
			join(root, script),
			readFileSync(new URL("./review-worktree.sh", import.meta.url)),
		);
		writeFileSync(
			join(root, ".gitignore"),
			"node_modules/\npackages/db/generated/\napps/web/.next/\n*.log\n",
		);
		writeFileSync(join(root, "pnpm-lock.yaml"), "test");
		for (const dir of ["packages/core", "packages/db", "apps/web"]) {
			mkdirSync(join(root, dir), { recursive: true });
			writeFileSync(join(root, dir, "package.json"), "{}");
		}
		git("add", ".");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"commit",
			"-qm",
			"seed",
		);
		for (const dir of [
			"node_modules/.pnpm",
			"packages/db/node_modules/.bin",
			"apps/web/node_modules/.bin",
			"apps/web/node_modules/@bitovp",
		])
			mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, "node_modules/.pnpm/lock.yaml"), "test");
		writeFileSync(
			join(root, "packages/db/node_modules/.bin/prisma"),
			"#!/bin/sh\nmkdir -p generated/client\n",
			{ mode: 0o755 },
		);
		writeFileSync(
			join(root, "apps/web/node_modules/.bin/vitest"),
			"#!/bin/sh\nexit 0\n",
			{ mode: 0o755 },
		);
		symlinkSync(
			"../../../../packages/core",
			join(root, "apps/web/node_modules/@bitovp/core"),
		);
		const run = (command, gitEnv = {}) =>
			spawnSync(
				"bash",
				[script, "--run", "HEAD", "--", "bash", "-c", command],
				{
					cwd: root,
					encoding: "utf8",
					env: { ...fixtureEnv, TMPDIR: temp, ...gitEnv },
				},
			);
		const before = git("worktree", "list", "--porcelain");
		const failed = run("exit 23");
		assert.equal(failed.status, 23, failed.stderr);
		assert.equal(git("worktree", "list", "--porcelain"), before);
		const ok = run(
			"mkdir -p apps/web/.next/types && touch apps/web/.next/types/{routes.d.ts,validator.ts}",
		);
		assert.equal(ok.status, 0, ok.stderr);
		assert.equal(git("worktree", "list", "--porcelain"), before);
		for (const command of [
			"echo keep > evidence.log",
			"echo keep > packages/db/generated/review.log",
			"echo keep > apps/web/node_modules/review.log",
			"mkdir -p apps/web/.next/types && echo keep >apps/web/.next/types/evidence.log",
			"echo keep > local.txt",
			"echo keep >> .gitignore",
			"git switch -c review-edits",
		]) {
			const result = run(command);
			assert.equal(result.status, 1, result.stderr);
			assert.match(result.stderr, /preserved for inspection/);
		}
		assert.equal(
			git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length,
			8,
		);

		const tracked = "packages/core/package.json";
		const retainedTree = (result) => {
			assert.equal(result.status, 1, result.stderr);
			const match = result.stderr.match(
				/Review tree preserved for inspection: (.+)/,
			);
			assert.ok(match, result.stderr);
			return match[1];
		};
		// This is a repository setting, not an injected environment value.
		// "git worktree remove" can honor it even for ordinary untracked files.
		git("config", "--local", "status.showUntrackedFiles", "no");
		const clean = run("true");
		assert.equal(clean.status, 0, clean.stderr);
		for (const name of ["local.txt", "nested/review notes.txt"]) {
			const kept = retainedTree(
				run('mkdir -p nested && printf keep > "$EVIDENCE"', { EVIDENCE: name }),
			);
			assert.equal(git("-C", kept, "status", "--porcelain"), "");
			assert.equal(readFileSync(join(kept, name), "utf8"), "keep");
		}

		const ownerDir = join(root, ".git");
		const ownerIndex = join(ownerDir, "index");
		writeFileSync(join(root, tracked), "owner");
		git("add", "--", tracked);
		const beforeIndex = readFileSync(ownerIndex);
		// Reproduce absolute overrides inside this isolated repository only.
		for (const gitEnv of [
			{ GIT_INDEX_FILE: ownerIndex },
			{
				GIT_DIR: ownerDir,
				GIT_COMMON_DIR: ownerDir,
				GIT_WORK_TREE: root,
				GIT_INDEX_FILE: ownerIndex,
			},
		]) {
			const result = run(
				`printf reviewed > ${tracked} && git add -- ${tracked}`,
				gitEnv,
			);
			assert.deepEqual(readFileSync(ownerIndex), beforeIndex);
			assert.equal(git("show", `:${tracked}`), "owner");
			const retained = retainedTree(result);
			assert.equal(git("-C", retained, "show", `:${tracked}`), "reviewed");
		}
		for (const flag of ["assume-unchanged", "skip-worktree"]) {
			const retained = retainedTree(
				run(
					`git update-index --${flag} -- ${tracked} && printf keep > ${tracked}`,
				),
			);
			assert.equal(readFileSync(join(retained, tracked), "utf8"), "keep");
			assert.equal(readFileSync(join(root, tracked), "utf8"), "owner");
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

test("review Biome guard rejects zero processed files even with exit zero and preserves failures", () => {
	const root = mkdtempSync(join(tmpdir(), "review-biome-test-"));
	const wrapper = new URL("./review-worktree.sh", import.meta.url).pathname;
	const biome = new URL("../node_modules/.bin/biome", import.meta.url).pathname;
	try {
		mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
		symlinkSync(biome, join(root, "node_modules/.bin/biome"));
		symlinkSync(
			new URL("../node_modules/@biomejs", import.meta.url).pathname,
			join(root, "node_modules/@biomejs"),
		);
		// pnpm's executable shim resolves its package through the virtual store.
		symlinkSync(
			new URL("../node_modules/.pnpm", import.meta.url).pathname,
			join(root, "node_modules/.pnpm"),
		);
		writeFileSync(join(root, "good.json"), "{}\n");
		const args = ["--no-errors-on-unmatched", "missing.ts"];
		const vacuous = spawnSync(biome, ["check", ...args], {
			cwd: root,
			encoding: "utf8",
		});
		assert.equal(vacuous.status, 0);
		assert.match(vacuous.stdout, /Checked 0 files/);
		const run = (...paths) =>
			spawnSync("bash", [wrapper, "--check", ...paths], {
				cwd: root,
				encoding: "utf8",
			});
		const rejected = run(...args);
		assert.equal(rejected.status, 1);
		assert.match(rejected.stderr, /processed file population/);
		const passed = run("good.json");
		assert.equal(passed.status, 0, passed.stdout + passed.stderr);
		assert.match(passed.stdout, /Checked 1 file/);
		writeFileSync(join(root, "bad.json"), "{invalid}");
		const bad = run("bad.json");
		assert.notEqual(bad.status, 0);
		assert.match(bad.stdout + bad.stderr, /parse/);
		// A tool failure must retain its own status even if its output says zero.
		rmSync(join(root, "node_modules/.bin/biome"));
		writeFileSync(
			join(root, "node_modules/.bin/biome"),
			'#!/bin/sh\nprintf "Checked 0 files\\n"\nexit 17\n',
			{ mode: 0o755 },
		);
		assert.equal(run().status, 17);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const fixture = () => {
	const root = mkdtempSync(join(tmpdir(), "release-gates-test-"));
	execFileSync("git", ["init", "-q", root], { env: fixtureEnv });
	writeFileSync(join(root, "source.txt"), "original");
	execFileSync("git", ["-C", root, "add", "source.txt"], { env: fixtureEnv });
	execFileSync(
		"git",
		[
			"-C",
			root,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"fixture",
		],
		{ env: fixtureEnv },
	);
	const sha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
		env: fixtureEnv,
		encoding: "utf8",
	}).trim();
	const output = join(
		mkdtempSync(join(tmpdir(), "release-gates-output-")),
		"evidence",
	);
	return { root, sha, output };
};

test("fixed local gates include API freshness and the runner tests, never deploy/paid commands", () => {
	const pkg = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url)),
	);
	assert(COMMANDS.some((c) => c.join(" ") === "pnpm test"));
	assert.deepEqual(
		COMMANDS.find((command) => command[1] === "scripts/dependency-audit.mjs"),
		["node", "scripts/dependency-audit.mjs"],
	);
	assert.equal(
		pkg.scripts.test,
		"turbo run test && pnpm test:api-coverage && pnpm test:release-gates && pnpm test:postgres-runner && pnpm test:editing-preview && pnpm test:feature-verification && pnpm test:change-verification && pnpm test:semantic-controls && pnpm test:mediapackage-relay && pnpm test:s3-watch-folder",
	);
	assert.equal(
		pkg.scripts["test:mediapackage-relay"],
		"node --test tools/mediapackage-relay/relay.test.mjs tools/mediapackage-relay/v1-publish.test.mjs tools/mediapackage-relay/v1-upload.test.mjs tools/mediapackage-relay/v1-runner.test.mjs",
	);
	assert.equal(
		pkg.scripts["test:s3-watch-folder"],
		"node --test tools/s3-watch-folder/index.test.mjs",
	);
	assert.equal(
		pkg.scripts["test:editing-preview"],
		"node --test scripts/editing-preview.test.mjs scripts/editing-fonts.test.mjs",
	);
	// Every gate needs the installed dependencies, and the exact census check
	// runs in the tree that `pnpm test` has already checked.
	const order = COMMANDS.map((c) => c.join(" "));
	assert.equal(order[0], "pnpm install --frozen-lockfile");
	assert.equal(
		order[order.indexOf("pnpm test") + 1],
		"node scripts/api-coverage-current.mjs --check-exact",
	);
	assert.equal(COMMANDS.length, 8);
	assert(!JSON.stringify(COMMANDS).match(/docker|verify run|deploy|gh /));
});
test("the gate runner answers when it is started through a symlink", () => {
	const script = fileURLToPath(new URL("./release-gates.mjs", import.meta.url));
	const directory = mkdtempSync(join(tmpdir(), "release-gates-entry-"));
	try {
		// A symlinked directory used to make the script exit 0 without running.
		symlinkSync(dirname(script), join(directory, "linked"), "dir");
		for (const path of [script, join(directory, "linked/release-gates.mjs")]) {
			const run = (...args) =>
				spawnSync(process.execPath, [path, ...args], {
					cwd: directory,
					encoding: "utf8",
					timeout: 30_000,
				});
			const idle = run();
			assert.equal(idle.status, 0);
			assert.match(idle.stdout, /^Preparation only\. /);
			const refused = run("--run", "--unknown");
			assert.equal(refused.status, 1);
			assert.equal(refused.stdout, "");
			assert.match(refused.stderr, /^RELEASE_GATES_REFUSED: /);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
test("exact committed clean standalone checkout only", () => {
	const f = fixture();
	assert.equal(preflight(f.root, f.sha), f.sha);
	assert.throws(() => preflight(f.root, "a".repeat(40)), /HEAD/);
	writeFileSync(join(f.root, "source.txt"), "dirty");
	assert.throws(() => preflight(f.root, f.sha), /clean/);
});
test("untracked source and external dependency links are rejected", () => {
	const f = fixture();
	writeFileSync(join(f.root, "untracked.ts"), "untracked");
	assert.throws(() => preflight(f.root, f.sha), /clean/);
	const g = fixture();
	writeFileSync(join(g.root, ".git", "info", "exclude"), "node_modules\n");
	symlinkSync(tmpdir(), join(g.root, "node_modules"));
	assert.throws(() => preflight(g.root, g.sha), /linked/);
});
test("linked worktree is refused before any command", () => {
	const f = fixture();
	const linked = join(
		mkdtempSync(join(tmpdir(), "release-gates-linked-")),
		"tree",
	);
	execFileSync(
		"git",
		["-C", f.root, "worktree", "add", "--detach", linked, f.sha],
		{ stdio: "pipe", env: fixtureEnv },
	);
	assert.throws(() => preflight(linked, f.sha), /standalone/);
});
test("failure records each completed gate and stops, without raw output or secrets", () => {
	const f = fixture();
	let calls = 0;
	const result = runGates(f, () => ({
		status: ++calls === 2 ? 7 : 0,
		signal: null,
		stdout: Buffer.from("SECRET_TEST_VALUE"),
		stderr: Buffer.from("private diagnostic"),
	}));
	assert.equal(calls, 2);
	assert.equal(result.state, "FAILED");
	const log = readFileSync(join(f.output, "gates.jsonl"), "utf8");
	assert(!log.includes("SECRET_TEST_VALUE"));
	assert(!log.includes("private diagnostic"));
	const rows = log.trim().split("\n").map(JSON.parse);
	assert.equal(rows.filter((r) => r.event === "finished").length, 2);
	assert.equal(rows.at(-1).exitCode, 7);
	assert.match(rows.at(-1).stdout.sha256, /^[a-f0-9]{64}$/);
});
test("signal, spawn error, source drift and existing output all fail closed", () => {
	for (const outcome of [
		{ status: null, signal: "SIGTERM" },
		{ status: null, error: new Error("SECRET") },
	]) {
		const f = fixture();
		assert.equal(runGates(f, () => outcome).state, "FAILED");
	}
	const f = fixture();
	let calls = 0;
	assert.equal(
		runGates(f, () => {
			calls++;
			writeFileSync(join(f.root, "source.txt"), "changed");
			return { status: 0 };
		}).state,
		"SOURCE_CHANGED",
	);
	assert.equal(calls, 1);
	const g = fixture();
	mkdirSync(g.output);
	assert.throws(
		() => runGates(g, () => assert.fail("must not execute")),
		/exist/,
	);
});
test("output cannot be inside source and complete success remains local-only", () => {
	const f = fixture();
	assert.throws(
		() => runGates({ ...f, output: join(f.root, "logs") }),
		/outside/,
	);
	const result = runGates(f, () => ({ status: 0, signal: null }));
	assert.equal(result.state, "LOCAL_GATES_PASSED");
	assert.equal(result.gates.length, COMMANDS.length);
	assert.equal(
		JSON.parse(readFileSync(join(f.output, "result.json"))).sha,
		f.sha,
	);
});
test("child environment excludes application secrets and unsafe Node injection", () => {
	const env = childEnvironment({
		PATH: "/safe",
		MASTER_KEY: "secret",
		NODE_OPTIONS: "--require evil",
		VERIFY_PASSWORD: "secret",
		TURBO_FORCE: "false",
	});
	assert.deepEqual(env, {
		PATH: "/safe",
		CI: "1",
		TURBO_FORCE: "true",
		TURBO_CONCURRENCY: "1",
	});
});
test("child environment preserves the existing HOME without Compose or cloud overrides", () => {
	const env = childEnvironment({
		PATH: "/safe",
		HOME: "/fixture-home",
		COMPOSE_FILE: "/unsafe.yml",
		COMPOSE_PROFILES: "unwanted",
		DOCKER_HOST: "unsafe",
		AWS_ACCESS_KEY_ID: "secret",
		AWS_SECRET_ACCESS_KEY: "secret",
		GOOGLE_APPLICATION_CREDENTIALS: "/unsafe.json",
	});
	assert.deepEqual(env, {
		PATH: "/safe",
		HOME: "/fixture-home",
		CI: "1",
		TURBO_FORCE: "true",
		TURBO_CONCURRENCY: "1",
	});
});
test("local release tasks have one package budget even when the caller requests more", () => {
	for (const requested of [undefined, "10", "100%"]) {
		const env = childEnvironment({
			PATH: "/safe",
			TURBO_CONCURRENCY: requested,
		});
		assert.equal(env.TURBO_CONCURRENCY, "1");
		assert.equal(env.CI, "1");
		assert.equal(env.TURBO_FORCE, "true");
	}
});
test("nightly preflight initializes diagnostics before refusal and pins build revision", () => {
	const source = readFileSync(
		new URL("../docker/verify-nightly.sh", import.meta.url),
		"utf8",
	);
	assert(
		source.indexOf("notify()") <
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell parameter expansion
			source.indexOf('if [ -z "${VERIFY_PASSWORD:-}" ]'),
	);
	assert(
		source.indexOf('GIT_COMMIT="$(git rev-parse HEAD)"') <
			source.indexOf("docker compose up"),
	);
	assert(source.includes("export GIT_COMMIT"));
	assert(source.includes("git status --porcelain"));
});

test("both Compose deployments drain Node directly and isolate File QC staging", async () => {
	const { parse } = await import("yaml");
	const dockerfile = readFileSync(
		new URL("../Dockerfile", import.meta.url),
		"utf8",
	);
	assert.match(dockerfile, /^ENV FILE_QC_WORKDIR=\/file-qc-scratch$/m);
	for (const file of ["docker-compose.yml", "docker-compose.customer.yml"]) {
		const config = parse(
			readFileSync(new URL(`../${file}`, import.meta.url), "utf8"),
			{ merge: true },
		);
		const { worker, web } = config.services;
		assert.equal(worker.init, true);
		assert.deepEqual(worker.command, [
			"node",
			"--import",
			"tsx",
			"src/index.ts",
		]);
		assert.equal(worker.working_dir, "/app/apps/worker");
		assert.match(worker.stop_grace_period, /^\d+s$/);
		assert.ok(Number.parseInt(worker.stop_grace_period, 10) >= 75);
		assert.equal(worker.environment.BITOVP_WORKER_HEALTH, "true");
		assert.match(worker.healthcheck.test.at(-1), /127\.0\.0\.1:3101\/health/);
		assert.match(web.healthcheck.test.at(-1), /127\.0\.0\.1:3100\/api\/health/);
		assert.ok(Object.hasOwn(config.volumes, "file-qc-scratch"));
		assert.ok(!Object.hasOwn(worker.environment, "FILE_QC_WORKDIR"));
		assert.ok(worker.volumes.includes("file-qc-scratch:/file-qc-scratch"));
		assert.ok(!web.volumes.some((v) => v.includes("file-qc-scratch")));
	}
});
