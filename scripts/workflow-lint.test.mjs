import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { lintWorkflows, workflowFiles } from "./workflow-lint.mjs";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "workflow-lint-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const directory = join(root, ".github/workflows");
	mkdirSync(directory, { recursive: true });
	return { root, directory };
}

test("all workflow extensions are checked in source archives without Git metadata", (t) => {
	const { root, directory } = fixture(t);
	for (const file of ["first.yml", "new-workflow.yaml", "notes.md"])
		writeFileSync(join(directory, file), "fixture");
	const calls = [];
	const execute = (binary, args, options) => {
		assert.equal(options.cwd, root);
		assert.equal(options.timeout, 30_000);
		calls.push([binary, ...args]);
		return { status: 0 };
	};
	assert.equal(lintWorkflows(root, execute, "linux"), 2);
	assert.deepEqual(calls, [
		["shellcheck", "--version"],
		[
			"actionlint",
			"-shellcheck",
			"shellcheck",
			"-pyflakes=",
			join(directory, "first.yml"),
			join(directory, "new-workflow.yaml"),
		],
	]);
});

test("an empty or symlinked workflow inventory never looks successful", (t) => {
	const { root, directory } = fixture(t);
	assert.throws(() => workflowFiles(root), /NO_WORKFLOWS/);
	writeFileSync(join(root, "external.yml"), "fixture");
	symlinkSync(join(root, "external.yml"), join(directory, "linked.yml"));
	assert.throws(() => workflowFiles(root), /REGULAR_FILE/);
});

test("failed, signalled, unavailable and timed-out linters cannot pass", (t) => {
	const { root, directory } = fixture(t);
	writeFileSync(join(directory, "test.yml"), "fixture");
	for (const result of [
		{ status: 1 },
		{ status: 0, signal: "SIGTERM" },
		{ status: null, error: new Error("ENOENT") },
		{ status: null, error: new Error("ETIMEDOUT") },
	])
		assert.throws(
			() => lintWorkflows(root, () => result),
			/WORKFLOW_LINT_FAILED/,
		);
});

test("macOS checks long inline shell steps and every platform checks composite actions", (t) => {
	const { root, directory } = fixture(t);
	const action = join(root, ".github/actions/one");
	mkdirSync(action, { recursive: true });
	writeFileSync(
		join(action, "action.yml"),
		"runs:\n  using: composite\n  steps:\n    - run: echo action\n      shell: bash\n",
	);
	const long = `echo ${"a".repeat(1024)} \${{ matrix.value }}`;
	writeFileSync(
		join(directory, "ci.yml"),
		`jobs:\n  job:\n    steps:\n      - run: ${long}\n`,
	);
	for (const platform of ["linux", "darwin"]) {
		const scripts = [];
		lintWorkflows(
			root,
			(binary, args, options) => {
				if (options.input) {
					assert.equal(binary, "shellcheck");
					assert.deepEqual(args, ["--norc", "-s", "bash", "-"]);
					scripts.push(options.input);
				}
				return { status: 0 };
			},
			platform,
		);
		assert.deepEqual(
			scripts,
			platform === "darwin"
				? ["echo action", `echo ${"a".repeat(1024)} expression`]
				: ["echo action"],
		);
		assert.throws(
			() =>
				lintWorkflows(
					root,
					(_binary, _args, { input }) => ({ status: input ? 1 : 0 }),
					platform,
				),
			/WORKFLOW_LINT_FAILED: shellcheck/,
		);
	}
});

test("the composite installs the pinned workspace, preserves script restrictions and rejects unknown modes", (t) => {
	const { root } = fixture(t);
	const action = parse(
		readFileSync(
			new URL("../.github/actions/setup-workspace/action.yml", import.meta.url),
			"utf8",
		),
	);
	assert.equal(action.runs.using, "composite");
	assert.equal(action.inputs.install.default, "workspace");
	assert.equal(action.inputs.directory.default, ".");
	assert.equal(action.runs.steps.length, 2);
	const [setup, install] = action.runs.steps;
	assert.deepEqual(setup, {
		uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
		with: {
			"node-version": "24",
			"check-latest": true,
			"package-manager-cache": false,
		},
	});
	assert.equal(install.shell, "bash");
	assert.equal(install["working-directory"], `\${{ inputs.directory }}`);
	assert.deepEqual(install.env, { INSTALL: `\${{ inputs.install }}` });
	assert.equal(install.if, undefined);
	assert.equal(install["continue-on-error"], undefined);
	for (const tool of ["corepack", "pnpm"]) {
		writeFileSync(
			join(root, tool),
			`#!/bin/sh\nprintf '%s %s\\n' '${tool}' "$*"\n`,
			{ mode: 0o700 },
		);
	}
	for (const [mode, command] of [
		["workspace", "pnpm install --frozen-lockfile"],
		["ignore-scripts", "pnpm install --frozen-lockfile --ignore-scripts"],
		[
			"web-ignore-scripts",
			"pnpm --filter @bitovp/web... install --frozen-lockfile --ignore-scripts",
		],
		["node-only", null],
		["other", null],
	]) {
		const run = spawnSync("bash", ["-eo", "pipefail", "-c", install.run], {
			encoding: "utf8",
			env: {
				RUNNER_TEMP: root,
				GITHUB_ENV: join(root, "env"),
				INSTALL: mode,
				PATH: `${root}:${process.env.PATH}`,
			},
		});
		assert.equal(run.status, mode === "other" ? 1 : 0, run.stderr);
		const prefix =
			mode === "node-only" ? "" : "corepack enable\ncorepack install\n";
		assert.equal(run.stdout, prefix + (command ? `${command}\n` : ""));
	}
});

test("jobs using apt or Playwright dependencies prepare the hosted Ubuntu archive before installing", () => {
	const action = "./.github/actions/setup-ubuntu-apt";
	const jobs = [];
	for (const file of workflowFiles(join(import.meta.dirname, ".."))) {
		const workflow = parse(readFileSync(file, "utf8"));
		for (const [name, job] of Object.entries(workflow.jobs)) {
			const steps = job.steps ?? [];
			const install = steps.findIndex(({ run }) =>
				/\bapt-get\b|--with-deps\b|\bplaywright install-deps\b/.test(run ?? ""),
			);
			if (install === -1) continue;
			jobs.push(name);
			const prepare = steps.findIndex(({ uses }) => uses === action);
			assert.equal(job["runs-on"], "ubuntu-24.04", name);
			assert(prepare >= 0 && prepare < install, name);
			assert.equal(steps[prepare].if, undefined);
			assert.equal(steps[prepare]["continue-on-error"], undefined);
		}
	}
	assert(jobs.includes("grafana"));
	assert(jobs.includes("native-media"));
});
