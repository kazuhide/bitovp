import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import {
	atStep,
	GateFailure,
	isEntryPoint,
	outputTail,
} from "./gate-report.mjs";
import { startRedis } from "./gated-tests.mjs";
import {
	childEnvironment,
	command,
	failureReport,
	runFixture,
	stopCommands,
} from "./postgres-integration.mjs";
import { upgradeOptions } from "./upgrade-rehearsal.mjs";
import {
	authorVodDrafts,
	logInAndCreateCredentials,
	protectBrowser,
	readPreservedJob,
	restoreVodDrafts,
} from "./upgrade-rehearsal-vod-drafts-browser.mjs";

const root = resolve(import.meta.dirname, "..");
const baseTag = "v1.3.6";
const baseRevision = "5a44435fc72ec18bd00328dc4447021da289d42f";
const loopback = "127.0.0.1";
const dbClient = "packages/db/generated/client/index.js";

async function withPrisma(source, url, action) {
	const { PrismaClient } = await import(
		pathToFileURL(join(source, dbClient)).href
	);
	const client = new PrismaClient({ datasourceUrl: url });
	try {
		return await action(client);
	} finally {
		await client.$disconnect();
	}
}

async function prepareDatabase(env, directory) {
	const original = new URL(env.BITOVP_TENANT_TEST_ADMIN_URL);
	const runtime = new URL(env.BITOVP_TENANT_TEST_APP_URL);
	assert.equal(original.hostname, loopback);
	assert.equal(runtime.host, original.host);
	assert.match(original.pathname, /^\/bitovp_integration_[a-f0-9]{32}$/);
	const database = original.pathname.slice(1).replace("integration", "upgrade");
	await withPrisma(root, original.toString(), (admin) =>
		admin.$executeRawUnsafe(`CREATE DATABASE "${database}"`),
	);
	original.pathname = `/${database}`;
	runtime.pathname = original.pathname;
	const migrationEnv = join(directory, "upgrade.env.migrate");
	writeFileSync(
		migrationEnv,
		`DATABASE_URL=${original}\nRUNTIME_DATABASE_ROLE=${runtime.username}\n`,
		{ mode: 0o600, flag: "wx" },
	);
	return {
		migrationEnv,
		adminUrl: original.toString(),
		runtimeUrl: runtime.toString(),
	};
}

async function buildArchive(execute, env, directory, label, revision) {
	const cwd = join(directory, label);
	mkdirSync(cwd, { mode: 0o700 });
	const options = { env, cwd, timeout: 600_000 };
	const archive = join(directory, `${label}.tar`);
	await execute("git", ["archive", "-o", archive, revision], {
		...options,
		cwd: root,
	});
	await execute("tar", ["-xf", archive, "-C", cwd], options);
	await execute("pnpm", ["install", "--frozen-lockfile"], options);
	await execute("pnpm", ["--filter", "@bitovp/db", "build"], options);
	await execute("pnpm", ["--filter", "@bitovp/web", "build"], options);
	const { version } = JSON.parse(
		readFileSync(join(cwd, "apps/web/package.json"), "utf8"),
	);
	return {
		cwd,
		revision,
		version,
		buildId: readFileSync(join(cwd, "apps/web/.next/BUILD_ID"), "utf8").trim(),
	};
}

async function unusedPort() {
	const reservation = createServer((socket) => socket.destroy());
	await new Promise((accept, reject) => {
		reservation.once("error", reject);
		reservation.listen(0, loopback, accept);
	});
	const { port } = reservation.address();
	await new Promise((accept, reject) =>
		reservation.close((error) => (error ? reject(error) : accept())),
	);
	return port;
}

function signalGroup(pid, signal) {
	if (!pid) return;
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (error.code !== "ESRCH") throw error;
	}
}

async function withWeb(build, env, signal, action) {
	const logs = outputTail();
	const child = spawn("pnpm", ["--filter", "@bitovp/web", "start"], {
		cwd: build.cwd,
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout.on("data", (chunk) => logs.add(String(chunk)));
	child.stderr.on("data", (chunk) => logs.add(String(chunk)));
	let exited = false;
	const closed = new Promise((done) => {
		child.on("error", () => {
			exited = true;
		});
		child.on("close", () => {
			exited = true;
			done();
		});
	});
	const onAbort = () => signalGroup(child.pid, "SIGTERM");
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		const deadline = Date.now() + 50_000;
		while (!exited && Date.now() < deadline) {
			signal.throwIfAborted();
			const response = await fetch(`${env.PUBLIC_BASE_URL}/api/health`, {
				signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
			}).catch(() => null);
			if (response?.ok && (await response.json()).service === "bitovp-web") {
				return await action();
			}
			await delay(200, undefined, { signal });
		}
		throw new GateFailure("Archived Web runtime did not reach HTTP health", {
			diagnostics: logs
				.text()
				.replaceAll(env.DATABASE_URL, "[private database URL]")
				.replaceAll(env.MASTER_KEY, "[private master key]")
				.replaceAll(env.AUTH_SESSION_SECRET, "[private session key]"),
		});
	} catch (error) {
		if (error?.name === "TimeoutError") {
			// Playwright's stack and values are unnecessary. Fixture paths and
			// authored selectors in the call log identify a failed browser step.
			throw new GateFailure("Timed out driving the archived Web UI", {
				diagnostics: error.message
					.split("\n")
					.filter((line) => line.includes("waiting for locator("))
					.join("\n"),
			});
		}
		throw error;
	} finally {
		signal.removeEventListener("abort", onAbort);
		signalGroup(child.pid, "SIGTERM");
		const forceStop = setTimeout(
			() => signalGroup(child.pid, "SIGKILL"),
			5_000,
		);
		try {
			await closed;
		} finally {
			clearTimeout(forceStop);
		}
	}
}

async function seedIdentity(source, url, fixture) {
	const { hashPassword } = await import(
		pathToFileURL(join(source, "apps/web/src/lib/auth/password.ts")).href
	);
	await withPrisma(source, url, async (db) => {
		await db.organization.create({
			data: {
				id: fixture.organizationId,
				name: "Upgrade fixture",
				slug: "upgrade-fixture",
			},
		});
		await db.user.create({
			data: {
				id: fixture.userId,
				email: fixture.email,
				displayName: "Upgrade fixture",
				role: "ADMIN",
				passwordHash: hashPassword(fixture.password),
			},
		});
		await db.membership.create({
			data: {
				userId: fixture.userId,
				organizationId: fixture.organizationId,
				role: "ADMIN",
			},
		});
	});
}

async function buildRehearsalSources(directory, signal) {
	const env = {
		...childEnvironment(process.env),
		TMPDIR: directory,
		TMP: directory,
		TEMP: directory,
	};
	const execute = (...args) => {
		signal.throwIfAborted();
		return command(...args);
	};
	const git = (args) => execute("git", args, { cwd: root, env });
	assert.equal(
		await git(["rev-parse", `${baseTag}^{commit}`]),
		baseRevision,
		"Pinned v1.3.6 tag",
	);
	const candidateRevision = await git(["rev-parse", "HEAD"]);
	assert.notEqual(
		candidateRevision,
		baseRevision,
		"Select an upgrade candidate after v1.3.6",
	);
	await git(["merge-base", "--is-ancestor", baseRevision, candidateRevision]);
	const build = (label, revision) =>
		buildArchive(execute, env, directory, label, revision).catch((error) => {
			throw atStep(error, `building the ${label} source archive`);
		});
	console.log("Building the two frozen Web source archives");
	const builds = await Promise.allSettled([
		build("old", baseRevision),
		build("candidate", candidateRevision),
	]);
	for (const result of builds)
		if (result.status === "rejected") throw result.reason;
	const [oldBuild, candidateBuild] = builds.map(({ value }) => value);
	assert.equal(oldBuild.version, "1.3.6");
	return { oldBuild, candidateBuild };
}

async function upgrade(
	{ directory, env, notify },
	execute,
	signal,
	{ oldBuild, candidateBuild },
	redisPort,
) {
	const { migrationEnv, adminUrl, runtimeUrl } = await prepareDatabase(
		env,
		directory,
	);
	const migrate = (source) =>
		execute(
			"pnpm",
			[
				"--filter",
				"@bitovp/db",
				"db:migrate:deploy",
				"--admin-env",
				migrationEnv,
			],
			{ cwd: source, env },
		);
	const runMigrations = (source) =>
		withPrisma(
			source,
			adminUrl,
			(db) =>
				db.$queryRaw`SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
		);
	const publicPort = await unusedPort();
	const internalPort = await unusedPort();
	const origin = `http://${loopback}:${publicPort}`;
	const runtime = {
		...env,
		DATABASE_URL: runtimeUrl,
		REDIS_URL: `redis://${loopback}:${redisPort}`,
		MASTER_KEY: randomBytes(32).toString("base64"),
		AUTH_SESSION_SECRET: randomBytes(48).toString("base64"),
		AUTH_ALLOW_INSECURE_HTTP: "true",
		AUTH_MODE: "users",
		BITOVP_BIND_HOST: loopback,
		INGRESS_MODE: "none",
		PRIVATE_IP: loopback,
		PORT: String(publicPort),
		BITOVP_INTERNAL_PORT: String(internalPort),
		PUBLIC_BASE_URL: origin,
	};
	delete runtime.BITOVP_TENANT_TEST_ADMIN_URL;
	delete runtime.BITOVP_TENANT_TEST_APP_URL;
	const fixture = {
		organizationId: randomUUID(),
		userId: randomUUID(),
		jobId: randomUUID(),
		email: "upgrade@example.invalid",
		password: randomBytes(32).toString("base64url"),
	};
	await migrate(oldBuild.cwd);
	const originalMigrations = await runMigrations(oldBuild.cwd);
	assert(originalMigrations.length > 0, "No old database migrations applied");
	await seedIdentity(oldBuild.cwd, adminUrl, fixture);
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({
			locale: "en-US",
			serviceWorkers: "block",
		});
		context.setDefaultTimeout(12_000);
		const assertNoUnexpectedRequests = await protectBrowser(context, origin);

		notify("Writing v1.3.6 drafts in Chromium and recording the original job");
		const original = await withWeb(oldBuild, runtime, signal, async () => {
			const page = await context.newPage();
			try {
				await logInAndCreateCredentials(page, origin, fixture);
				const authored = await authorVodDrafts(page, origin, fixture);
				const finishedAt = new Date();
				fixture.jobFinishedAt = finishedAt.toISOString();
				await withPrisma(oldBuild.cwd, adminUrl, (db) =>
					db.encodingJob.create({
						data: {
							id: fixture.jobId,
							organizationId: fixture.organizationId,
							name: authored.plans.streaming.name,
							bitmovinAccountId: fixture.accountId,
							status: "FINISHED",
							finishedAt,
							plan: authored.plans.streaming,
						},
					}),
				);
				const job = await readPreservedJob(context, origin, fixture);
				assert.equal(job.name, authored.plans.streaming.name, "Old job name");
				assert.deepEqual(job.plan, authored.plans.streaming, "Old job plan");
				assertNoUnexpectedRequests();
				return { ...authored, job };
			} finally {
				await page.close();
			}
		});

		notify(
			"Applying candidate migrations to the same database and restarting Web",
		);
		await migrate(candidateBuild.cwd);
		const upgradedMigrations = await runMigrations(candidateBuild.cwd);
		for (const migration of originalMigrations) {
			assert(
				upgradedMigrations.some(
					({ migration_name }) => migration_name === migration.migration_name,
				),
				"Old migration history disappeared",
			);
		}
		const restored = await withWeb(
			candidateBuild,
			runtime,
			signal,
			async () => {
				const page = await context.newPage();
				try {
					const drafts = await restoreVodDrafts(
						page,
						origin,
						fixture,
						original,
					);
					const job = await readPreservedJob(context, origin, fixture);
					assert.deepEqual(
						job,
						original.job,
						"The persisted job changed after upgrade",
					);
					assertNoUnexpectedRequests();
					return drafts;
				} finally {
					await page.close();
				}
			},
		);
		return {
			base: {
				tag: baseTag,
				version: oldBuild.version,
				revision: oldBuild.revision,
				webBuildId: oldBuild.buildId,
			},
			candidate: {
				version: candidateBuild.version,
				revision: candidateBuild.revision,
				webBuildId: candidateBuild.buildId,
			},
			migrations: {
				before: originalMigrations.length,
				after: upgradedMigrations.length,
			},
			drafts: restored,
			job: {
				status: original.job.status,
				name: original.job.name,
				finishedAt: original.job.finishedAt,
				originalBitmovinAccountPreserved: true,
				originalPlanPreserved: true,
			},
		};
	} finally {
		await browser.close();
	}
}

async function main(signal) {
	const args = process.argv.slice(2);
	assert.equal(args.length, 2, "Usage: --output-directory <new absolute path>");
	assert.equal(
		args[0],
		"--output-directory",
		"Usage: --output-directory <new absolute path>",
	);
	const parsed = upgradeOptions(args, root).outputDirectory;
	// Canonicalize the parent before creating anything, including symlink aliases.
	const outputDirectory = join(realpathSync(dirname(parsed)), basename(parsed));
	upgradeOptions(["--output-directory", outputDirectory], realpathSync(root));
	mkdirSync(outputDirectory, { mode: 0o700 });
	const buildDirectory = mkdtempSync(
		join(realpathSync("/tmp"), "bitovp-upgrade-web-"),
	);
	let report;
	try {
		// The database only needs to live during the browser rehearsal. Complete
		// both builds before allocating it.
		signal.addEventListener("abort", stopCommands, { once: true });
		let builds;
		try {
			builds = await buildRehearsalSources(buildDirectory, signal);
		} finally {
			signal.removeEventListener("abort", stopCommands);
		}
		await runFixture({
			root,
			statePath: join(outputDirectory, "postgres-state.json"),
			signal,
			run: async (fixture, execute) => {
				signal.addEventListener("abort", stopCommands, { once: true });
				let redis;
				try {
					// Both releases must pass real Web readiness. Keep this Redis
					// instance private to the same disposable upgrade rehearsal.
					const redisPort = await unusedPort();
					redis = await startRedis({
						program:
							process.env.VMAF_RESOURCE_LEASE_TEST_REDIS_SERVER ||
							"redis-server",
						port: redisPort,
						directory: mkdtempSync(join(fixture.directory, "redis-")),
						env: childEnvironment(process.env),
					});
					signal.throwIfAborted();
					report = await upgrade(fixture, execute, signal, builds, redisPort);
				} finally {
					signal.removeEventListener("abort", stopCommands);
					await redis?.stop();
				}
			},
		});
	} finally {
		rmSync(buildDirectory, { recursive: true, force: true });
	}
	signal.throwIfAborted();
	assert(report, "Missing upgrade verification results");
	const path = join(outputDirectory, "vod-drafts-upgrade-report.json");
	writeFileSync(
		path,
		`${JSON.stringify({ status: "passed", ...report, cleanup: "passed" }, null, 2)}\n`,
		{
			mode: 0o600,
			flag: "wx",
		},
	);
	console.log(`v1.3.6 VOD draft upgrade rehearsal passed. ${path}`);
}

if (isEntryPoint(import.meta.url)) {
	const controller = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () => {
			process.exitCode = 1;
			controller.abort();
		});
	}
	main(controller.signal).catch((error) => {
		for (const line of failureReport(error)) console.error(line);
		process.exitCode = 1;
	});
}
