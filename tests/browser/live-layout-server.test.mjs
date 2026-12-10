import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
	return { cwd, declaration, build };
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
