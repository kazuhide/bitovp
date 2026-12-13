import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { isEntryPoint } from "./gate-report.mjs";

const root = resolve(import.meta.dirname, "..");

export function workflowFiles(checkout) {
	const directory = join(checkout, ".github/workflows");
	const files = readdirSync(directory)
		.filter((name) => /\.ya?ml$/.test(name))
		.sort()
		.map((name) => join(directory, name));
	if (!files.length) throw new Error("NO_WORKFLOWS");
	if (files.some((file) => !lstatSync(file).isFile()))
		throw new Error("WORKFLOW_MUST_BE_A_REGULAR_FILE");
	return files;
}

function actionFiles(checkout) {
	const directory = join(checkout, ".github/actions");
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true })
		.filter((name) => /(?:^|[\\/])action\.ya?ml$/.test(name))
		.sort()
		.map((name) => join(directory, name));
}

function check(command, args, options, execute, context) {
	const result = execute(command, args, options);
	if (result.error || result.signal || result.status !== 0)
		throw new Error(`WORKFLOW_LINT_FAILED: ${command} (${context})`);
}

// actionlint does not inspect composite action bodies. Its Go pipe writer can
// also stall on macOS with long scripts. Run ShellCheck directly in both cases.
function checkSteps(file, options, execute) {
	if (!lstatSync(file).isFile())
		throw new Error("ACTION_MUST_BE_A_REGULAR_FILE");
	const document = parse(readFileSync(file, "utf8"));
	const jobs = document.runs ? [document.runs] : Object.values(document.jobs);
	for (const job of jobs) {
		for (const step of job.steps ?? []) {
			if (!step.run) continue;
			const shell =
				step.shell ??
				job.defaults?.run?.shell ??
				document.defaults?.run?.shell ??
				"bash";
			if (!["bash", "sh"].includes(shell))
				throw new Error(`UNSUPPORTED_WORKFLOW_SHELL: ${file} (${shell})`);
			// Replace GHA interpolation with inert data. Never evaluate a workflow.
			const input = step.run.replace(/\$\{\{[\s\S]*?\}\}/g, "expression");
			check(
				"shellcheck",
				["--norc", "-s", shell, "-"],
				{
					...options,
					stdio: ["pipe", "inherit", "inherit"],
					input,
				},
				execute,
				`${file}: ${step.name ?? step.run.split("\n")[0]}`,
			);
		}
	}
}

export function lintWorkflows(
	checkout = root,
	execute = spawnSync,
	platform = process.platform,
) {
	const files = workflowFiles(checkout);
	const options = { cwd: checkout, stdio: "inherit", timeout: 30_000 };
	// actionlint silently skips missing optional binaries.
	check(
		"shellcheck",
		["--version"],
		options,
		execute,
		"required for workflow checks",
	);
	const direct = platform === "darwin";
	check(
		"actionlint",
		["-shellcheck", direct ? "" : "shellcheck", "-pyflakes=", ...files],
		options,
		execute,
		"1.7.12 is required",
	);
	for (const file of actionFiles(checkout)) checkSteps(file, options, execute);
	if (direct) for (const file of files) checkSteps(file, options, execute);
	return files.length;
}

if (isEntryPoint(import.meta.url)) {
	try {
		if (process.argv.length !== 2) throw new Error("UNEXPECTED_ARGUMENTS");
		console.log(`Validated ${lintWorkflows()} workflow files.`);
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
