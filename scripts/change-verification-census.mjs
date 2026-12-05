import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
	CLIP_RECOVERY,
	NATIVE_MEDIA,
	REDIS,
	scriptProblems,
} from "./gated-tests.mjs";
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

// The CLI list view omits skipped cases. Collect the same registered task
// tree for gated suites, including cases that skip without Redis or FFmpeg.
const collectGatedCases = `
import { createVitest } from "vitest/node";
const [config, ...files] = process.argv.slice(1);
const context = await createVitest("test", {
	config: config || undefined, allowOnly: false, maxWorkers: 2,
	reporters: [], watch: false,
});
try {
	const { testModules, unhandledErrors } = await context.collect(files);
	if (unhandledErrors.length || process.exitCode)
		throw new Error("Gated test collection failed");
	console.log(JSON.stringify(testModules.flatMap((module) =>
		Array.from(module.children.allTests(), (test) => ({
			file: module.moduleId, name: test.fullName,
		})))));
} finally {
	await context.close();
}
`;

const GATED_GROUPS = [
	...NATIVE_MEDIA,
	CLIP_RECOVERY,
	REDIS.queues,
	REDIS.leases,
	REDIS.web,
];
const GATED_PATHS = new Set(
	GATED_GROUPS.flatMap(({ directory, files, config }) => [
		...Object.keys(files).map((file) => `${directory}/${file}`),
		...(config ? [`${directory}/${config}`] : []),
	]),
);

function registeredSubset(group, changed, collectAll) {
	const { directory, files, config } = group;
	const collectWorkspace =
		collectAll || changed.has(`${directory}/${config ?? "vitest.config.ts"}`);
	return Object.fromEntries(
		Object.entries(files).filter(
			([file]) => collectWorkspace || changed.has(`${directory}/${file}`),
		),
	);
}

function recognizedPostgresSource(root, path) {
	const absolute = resolve(root, path);
	return (
		existsSync(absolute) &&
		lstatSync(absolute).isFile() &&
		realpathSync(absolute) === absolute &&
		isPostgresIntegrationSource(absolute)
	);
}

export function planIntegrationCensus(root, paths) {
	if (
		!paths.some(
			(path) =>
				POSTGRES_POLICY.test(path) ||
				CENSUS_POLICY.test(path) ||
				WORKSPACE_TEST.test(path) ||
				GATED_PATHS.has(path),
		)
	)
		return null;
	const changed = new Set(paths);
	const rootPath = realpathSync(root);
	const allPostgres =
		paths.some((path) => POSTGRES_POLICY.test(path)) ||
		changed.has("hierarchical-flow-fence.json");
	const unregistered = [];
	const unrecognizedPostgres = [];
	const postgres = GROUPS.flatMap((group) => {
		const { directory, files } = group;
		const selected = registeredSubset(group, changed, allPostgres);
		for (const file of Object.keys(selected)) {
			const path = `${directory}/${file}`;
			if (!recognizedPostgresSource(rootPath, path))
				unrecognizedPostgres.push(path);
		}
		for (const path of paths) {
			if (
				path.startsWith(`${directory}/src/`) &&
				path.endsWith(".integration.test.ts") &&
				!Object.hasOwn(files, path.slice(directory.length + 1)) &&
				recognizedPostgresSource(rootPath, path)
			)
				unregistered.push(path);
		}
		return Object.keys(selected).length ? [{ ...group, files: selected }] : [];
	});
	const gated = GATED_GROUPS.flatMap((group) => {
		const selected = registeredSubset(
			group,
			changed,
			changed.has("scripts/gated-tests.mjs"),
		);
		return Object.keys(selected).length ? [{ ...group, files: selected }] : [];
	});
	return {
		audits: AUDITS.map(({ id }) => id),
		postgres,
		gated,
		unregistered,
		unrecognizedPostgres,
	};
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

async function collectCases(group, execute, options, postgres) {
	const { workspace, directory, files, config } = group;
	const filters = Object.keys(files);
	const argumentsForCollection = postgres
		? [
				"vitest",
				"list",
				...filters,
				"--maxWorkers=2",
				"--allowOnly=false",
				"--json",
			]
		: [
				"node",
				"--input-type=module",
				"-e",
				collectGatedCases,
				"--",
				config ?? "",
				...filters,
			];
	const registered = new Map(
		Object.entries(files).map(([file, count]) => [
			`${directory}/${file}`,
			{ expected: count, actual: 0 },
		]),
	);
	try {
		const output = await execute(
			"pnpm",
			["--filter", workspace, "exec", ...argumentsForCollection],
			{
				...options,
				env: {
					...(postgres ? collectionEnvironment(options.env) : options.env),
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
			reason: postgres
				? "POSTGRES_COLLECTION_FAILED"
				: "GATED_COLLECTION_FAILED",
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
	const sourceMatches =
		!plan.unregistered.length && !plan.unrecognizedPostgres.length;
	const collections = [
		...plan.postgres.map((group) => [group, true]),
		...plan.gated.map((group) => [group, false]),
	];
	if (auditPassed && sourceMatches)
		for (const [group, postgres] of collections) {
			if (signal.aborted) break;
			discovery.push(await collectCases(group, execute, options, postgres));
		}
	const passed =
		auditPassed &&
		sourceMatches &&
		discovery.length === collections.length &&
		discovery.every(({ status }) => status === "passed");
	return {
		status: passed ? "passed" : "failed",
		audits,
		discovery,
		unregistered: plan.unregistered,
		unrecognizedPostgres: plan.unrecognizedPostgres,
	};
}
