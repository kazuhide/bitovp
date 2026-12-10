import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { acquireLiveBuild } from "./live-layout-server.mjs";

const original = 'import "./.next/types/routes.d.ts";\n';
const generated = 'import "./.next/dev/types/routes.d.ts";\n';

function makeSource(t) {
	const root = mkdtempSync(join(tmpdir(), "live-layout-source-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	execFileSync("git", ["init", "--quiet", root]);
	const cwd = join(root, "apps/web");
	const declaration = join(cwd, "next-env.d.ts");
	const build = join(cwd, ".next");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(declaration, original);
	return { root, cwd, declaration, build };
}

test("a concurrent process cannot claim or clean the owner's Next output", (t) => {
	const { cwd, declaration, build } = makeSource(t);
	const release = acquireLiveBuild(cwd);
	mkdirSync(build);
	const marker = join(build, "marker");
	writeFileSync(marker, "first build");
	writeFileSync(declaration, generated);

	const helperUrl = new URL("./live-layout-server.mjs", import.meta.url);
	const contender = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`const { acquireLiveBuild } = await import(${JSON.stringify(helperUrl.href)}); acquireLiveBuild(process.cwd())();`,
		],
		{ cwd, encoding: "utf8" },
	);
	assert.equal(contender.status, 1);
	assert.match(
		contender.stderr,
		/another live layout invocation owns this source/i,
	);
	assert.equal(readFileSync(marker, "utf8"), "first build");
	assert.equal(readFileSync(declaration, "utf8"), generated);

	release();
	assert.equal(existsSync(build), false);
	assert.equal(readFileSync(declaration, "utf8"), original);

	const releaseAgain = acquireLiveBuild(cwd);
	mkdirSync(build);
	writeFileSync(marker, "second build");
	const edited = `${generated}// Local declaration change\n`;
	writeFileSync(declaration, edited);
	release();
	assert.equal(readFileSync(marker, "utf8"), "second build");
	releaseAgain();
	assert.equal(existsSync(build), false);
	assert.equal(readFileSync(declaration, "utf8"), edited);
});

test("a rejected source leaves its existing Next output and releases the claim", (t) => {
	const { cwd, declaration, build } = makeSource(t);
	mkdirSync(build);
	const marker = join(build, "marker");
	writeFileSync(marker, "existing build");
	assert.throws(() => acquireLiveBuild(cwd), /previous Next build/);
	assert.equal(readFileSync(marker, "utf8"), "existing build");
	assert.equal(readFileSync(declaration, "utf8"), original);

	rmSync(build, { recursive: true });
	acquireLiveBuild(cwd)();
	assert.equal(readFileSync(declaration, "utf8"), original);
});

test("the typography CLI can rerun after a signal during Next startup", async (t) => {
	const { root, cwd, declaration, build } = makeSource(t);
	const next = join(cwd, "node_modules/next");
	mkdirSync(join(next, "dist/bin"), { recursive: true });
	writeFileSync(join(next, "package.json"), "{}");
	writeFileSync(
		join(next, "dist/bin/next"),
		`
const { mkdirSync, writeFileSync } = require("node:fs");
const keepStarting = setInterval(() => {}, 1000);
process.on("SIGTERM", () => {
  writeFileSync(".next/terminating", "received SIGTERM");
  setTimeout(() => clearInterval(keepStarting), 300);
});
mkdirSync(".next");
writeFileSync("next-env.d.ts", ${JSON.stringify(generated)});
writeFileSync(".next/started", "waiting");
`,
	);

	const runner = fileURLToPath(
		new URL("./run-live-monitoring-typography.mjs", import.meta.url),
	);
	for (const repeatSignal of [true, false]) {
		const child = spawn(process.execPath, [runner, "--source", root], {
			env: {
				...process.env,
				BITOVP_PILOT_DATABASE_URL: "postgresql://127.0.0.1:1/disposable",
				TMPDIR: root,
			},
			stdio: ["ignore", "ignore", "pipe"],
		});
		let errorLog = "";
		child.stderr.setEncoding("utf8").on("data", (chunk) => {
			errorLog += chunk;
		});
		const exit = once(child, "close");
		const waitFor = async (name) => {
			const file = join(build, name);
			const deadline = Date.now() + 5000;
			while (
				!existsSync(file) &&
				child.exitCode === null &&
				child.signalCode === null &&
				Date.now() < deadline
			) {
				await delay(10);
			}
			assert.ok(existsSync(file), `Next never reached ${name}\n${errorLog}`);
		};
		try {
			await waitFor("started");
			assert.equal(child.kill("SIGTERM"), true);
			if (repeatSignal) {
				await waitFor("terminating");
				assert.equal(child.kill("SIGTERM"), true);
			}
			assert.deepEqual(await exit, [143, null], errorLog);
			assert.equal(existsSync(build), false);
			assert.equal(readFileSync(declaration, "utf8"), original);
			assert.deepEqual(readdirSync(join(cwd, "public")), []);
		} finally {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await exit;
		}
	}
});
