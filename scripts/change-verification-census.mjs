import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { scriptProblems } from "./gated-tests.mjs";
import { command } from "./media-smoke.mjs";
import {
	childEnvironment,
	GROUPS,
	isPostgresIntegrationSource,
	testEnvironment,
} from "./postgres-integration.mjs";

const AUDITS = [
	{
		id: "postgres-runner",
		file: "scripts/postgres-integration.test.mjs",
		test: "accepts exactly the required files and all passed assertions",
	},
	{
		id: "worker-skip-audit",
		file: "scripts/gated-tests.test.mjs",
		test: "a plain run may skip the tests that another job runs",
	},
];
const POSTGRES_POLICY = /^scripts\/postgres-integration(?:\.test)?\.mjs$/;
const CENSUS_POLICY =
	/^(?:scripts\/(?:gated-tests(?:\.test)?|media-smoke-reporter|change-verification(?:-census|\.test)?)\.mjs|\.github\/workflows\/ci\.yml|hierarchical-flow-fence\.json)$/;
const WORKSPACE_TEST =
	/^(?:apps\/(?:web|worker)|packages\/(?:db|core))\/(?:src\/.+(?:\.integration(?:\.test)?|[-.]ffmpeg\.test)\.ts|scripts\/[^/]+\.test\.mjs|vitest(?:\.[^.]+)?\.config\.ts)$/;

export function planIntegrationCensus(root, paths) {
	if (
		!paths.some(
			(path) =>
				POSTGRES_POLICY.test(path) ||
				CENSUS_POLICY.test(path) ||
				WORKSPACE_TEST.test(path),
		)
	)
		return null;
	const changed = new Set(paths);
	const rootPath = realpathSync(root);
	const allPostgres = paths.some((path) => POSTGRES_POLICY.test(path));
	const unregistered = [];
	const postgres = GROUPS.flatMap(({ workspace, directory, files }) => {
		const collectAll =
			allPostgres ||
			changed.has("hierarchical-flow-fence.json") ||
			changed.has(`${directory}/vitest.config.ts`);
		const selected = Object.fromEntries(
			Object.entries(files).filter(
				([file]) => collectAll || changed.has(`${directory}/${file}`),
			),
		);
		for (const path of paths) {
			if (
				!path.startsWith(`${directory}/src/`) ||
				!path.endsWith(".integration.test.ts") ||
				Object.hasOwn(files, path.slice(directory.length + 1))
			)
				continue;
			const absolute = resolve(rootPath, path);
			if (
				existsSync(absolute) &&
				lstatSync(absolute).isFile() &&
				realpathSync(absolute) === absolute &&
				isPostgresIntegrationSource(absolute)
			)
				unregistered.push(path);
		}
		return Object.keys(selected).length
			? [{ workspace, directory, files: selected }]
			: [];
	});
	return { audits: AUDITS.map(({ id }) => id), postgres, unregistered };
}

async function runAudit({ id, file, test }, execute, options) {
	try {
		const output = await execute(
			process.execPath,
			[
				"--test",
				"--test-reporter=./scripts/media-smoke-reporter.mjs",
				`--test-name-pattern=^${test}$`,
				file,
			],
			options,
		);
		if (scriptProblems(output, 1).length === 0) return { id, status: "passed" };
		return { id, status: "failed", reason: "AUDIT_RESULT_INCOMPLETE" };
	} catch {
		return { id, status: "failed", reason: "CENSUS_ASSERTION_FAILED" };
	}
}

function collectionEnvironment(env) {
	// The suite declarations require truthy PostgreSQL URLs. Collection uses
	// local placeholders and supplies no runtime connection or provider secret.
	const url = (role) =>
		`postgresql://${role}:collection@127.0.0.1:1/bitovp_integration_00000000000000000000000000000000?schema=public`;
	return testEnvironment({
		...env,
		BITOVP_TENANT_TEST_ADMIN_URL: url("collection_admin"),
		BITOVP_TENANT_TEST_APP_URL: url("collection_app"),
	});
}

async function collectPostgres(group, execute, options) {
	const { workspace, directory, files } = group;
	const registered = new Map(
		Object.entries(files).map(([file, count]) => [
			`${directory}/${file}`,
			{ expected: count, actual: 0 },
		]),
	);
	try {
		const output = await execute(
			"pnpm",
			[
				"--filter",
				workspace,
				"exec",
				"vitest",
				"list",
				...Object.keys(files),
				"--maxWorkers=2",
				"--allowOnly=false",
				"--json",
			],
			{
				...options,
				env: {
					...collectionEnvironment(options.env),
					COREPACK_ENABLE_NETWORK: "0",
				},
			},
		);
		const cases = JSON.parse(output);
		if (!Array.isArray(cases)) throw new Error("Invalid collection format");
		for (const entry of cases) {
			if (typeof entry?.name !== "string" || !isAbsolute(entry?.file ?? ""))
				throw new Error("Invalid collected case");
			const file = relative(options.cwd, realpathSync(entry.file));
			const record = registered.get(file);
			if (!record) throw new Error("Unexpected collected file");
			record.actual++;
		}
		const mismatches = [...registered]
			.filter(([, { expected, actual }]) => expected !== actual)
			.map(([file, counts]) => ({ file, ...counts }));
		return {
			workspace,
			status: mismatches.length ? "failed" : "passed",
			tests: cases.length,
			files: registered.size,
			mismatches,
		};
	} catch {
		return {
			workspace,
			status: "failed",
			reason: "POSTGRES_COLLECTION_FAILED",
		};
	}
}

export async function runIntegrationCensus(
	plan,
	{ root, output, signal, timeoutMs, execute = command },
) {
	const options = {
		cwd: realpathSync(root),
		env: {
			...childEnvironment(process.env),
			COREPACK_ENABLE_NETWORK: "0",
			TMPDIR: output,
			TMP: output,
			TEMP: output,
		},
		signal,
		timeout: timeoutMs,
	};
	const audits = await Promise.all(
		AUDITS.map((check) => runAudit(check, execute, options)),
	);
	const discovery = [];
	const auditPassed = audits.every((check) => check.status === "passed");
	if (auditPassed && !plan.unregistered.length)
		for (const group of plan.postgres) {
			if (signal.aborted) break;
			discovery.push(await collectPostgres(group, execute, options));
		}
	const passed =
		auditPassed &&
		!plan.unregistered.length &&
		discovery.length === plan.postgres.length &&
		discovery.every(({ status }) => status === "passed");
	return {
		status: passed ? "passed" : "failed",
		audits,
		discovery,
		unregistered: plan.unregistered,
	};
}
