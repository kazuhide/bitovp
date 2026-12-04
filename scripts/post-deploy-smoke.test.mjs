import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { nativePayloads, observeSystemd } from "./post-deploy-native.mjs";
import {
	checkDeployment,
	observeCompose,
	parseSmokeConfig,
} from "./post-deploy-smoke.mjs";

const revision = "a".repeat(40);
const image = (char) => `sha256:${char.repeat(64)}`;
const organization = "10000000-0000-4000-8000-000000000001";
const job = "10000000-0000-4000-8000-000000000002";
const artifact = "10000000-0000-4000-8000-000000000003";
const origin = "http://127.0.0.1:3100";
const startedAt = "2026-12-01T00:00:00Z";
const cliConfig = {
	origin,
	project: "bitovp-test",
	revision,
	images: { web: image("b"), worker: image("c") },
	organizationId: organization,
	jobId: job,
	artifactId: artifact,
	cookie: "session=private-example",
	flags: { qcVmaf: true, operationAnalytics: false },
};

const runtime = {
	web: { id: "d".repeat(64), startedAt, revision, image: image("b") },
	worker: { id: "e".repeat(64), startedAt, revision, image: image("c") },
};
const media = readFileSync(
	new URL(
		"../tests/browser/fixtures/safari-qc-frame-marker.mp4",
		import.meta.url,
	),
);
const mediaSample = media.subarray(0, 1024);
const jobPath = "/api/encoding-jobs?limit=100&status=FINISHED";
const mediaPath = `/api/library/artifacts/${artifact}/media?expectedOrganizationId=${organization}`;
const session = {
	mode: "users",
	configured: true,
	authenticated: true,
	organizationId: organization,
	isImpersonating: false,
	mustChangePassword: false,
};

function fixture(overrides = {}, target = cliConfig) {
	const calls = [];
	const fixtures = {
		"/api/health": () =>
			Response.json({ status: "ok", service: "bitovp-web", commit: revision }),
		"/api/auth/session": () => Response.json(session),
		"/api/settings/features": () => Response.json(cliConfig.flags),
		[jobPath]: () =>
			Response.json({ items: [{ id: job, status: "FINISHED" }] }),
		[mediaPath]: () =>
			new Response(mediaSample, {
				status: 206,
				headers: {
					"Cache-Control": "private, no-store",
					"Content-Type": "video/mp4",
					"Content-Length": mediaSample.length.toString(),
					"Content-Range": `bytes 0-1023/${media.length}`,
				},
			}),
		...overrides,
	};
	return {
		calls,
		fetch: async (url, init) => {
			assert.equal(url.origin, target.origin);
			assert.equal(init.method, "GET");
			assert.equal(init.redirect, "error");
			assert(init.signal instanceof AbortSignal);
			const headers = new Headers(init.headers);
			const key = url.pathname + url.search;
			assert.equal(
				headers.get("cookie"),
				key === "/api/health" && target.kind !== "systemd"
					? null
					: target.cookie,
			);
			assert.equal(
				headers.get("range"),
				key === mediaPath ? "bytes=0-1023" : null,
			);
			calls.push(key);
			return fixtures[key]();
		},
		observe: () => runtime,
	};
}

test("the smoke uses the same authenticated target and verifies stored video bytes", async () => {
	const config = parseSmokeConfig(cliConfig);
	const injected = fixture();
	const order = [];
	const report = await checkDeployment(config, {
		observe: () => {
			order.push(injected.calls.length);
			return runtime;
		},
		fetch: injected.fetch,
	});
	assert.deepEqual(order, [0, 7], "runtime checked before and after HTTP");
	assert.deepEqual(injected.calls, [
		"/api/health",
		"/api/auth/session",
		"/api/settings/features",
		jobPath,
		mediaPath,
		"/api/auth/session",
		"/api/settings/features",
	]);
	assert.equal(report.version, 1);
	assert.equal(report.scope, "post-deploy");
	assert.equal(report.origin, origin);
	assert.deepEqual(report.web, { revision, image: image("b") });
	assert.deepEqual(report.worker, { revision, image: image("c") });
	assert.deepEqual(report.flags, cliConfig.flags);
	assert.deepEqual(report.checks, {
		health: true,
		session: true,
		job: true,
		artifact: true,
	});
	assert.equal(report.artifactSample.size, media.length);
	assert.equal(report.artifactSample.bytesRead, 1024);
	assert.match(report.artifactSample.sha256, /^[a-f0-9]{64}$/);
	assert.doesNotMatch(
		JSON.stringify(report),
		/private-example|10000000-0000-4000/,
	);
});

test("identity-only checks a candidate and its settings without job or artifact IDs", async () => {
	const { jobId, artifactId, ...identityOnly } = cliConfig;
	const config = parseSmokeConfig(identityOnly, { identityOnly: true });
	assert.throws(() => parseSmokeConfig(identityOnly), /jobId and artifactId/);
	const injected = fixture();
	const report = await checkDeployment(config, injected);
	assert.equal(report.scope, "identity");
	assert.deepEqual(report.checks, {
		health: true,
		session: true,
		job: false,
		artifact: false,
	});
	assert.equal(injected.calls.length, 5);
	assert(!Object.hasOwn(report, "artifactSample"));
});

test("rejects every HTTP failure, wrong tenant, missing job, flag drift or fake media proof", async () => {
	const config = parseSmokeConfig(cliConfig);
	const healthPath = "/api/health";
	const sessionPath = "/api/auth/session";
	const settingsPath = "/api/settings/features";
	for (const [reason, overrides] of [
		[/Web health/, { [healthPath]: () => new Response("", { status: 503 }) }],
		[
			/serving Web revision/,
			{
				[healthPath]: () =>
					Response.json({
						status: "ok",
						service: "bitovp-web",
						commit: "b".repeat(40),
					}),
			},
		],
		[
			/session/,
			{
				[sessionPath]: () => Response.json({ ...session, organizationId: job }),
			},
		],
		[
			/session/,
			{ [sessionPath]: () => Response.json({ ...session, mode: "none" }) },
		],
		[
			/session/,
			{
				[sessionPath]: () =>
					Response.json({ ...session, isImpersonating: true }),
			},
		],
		[
			/session/,
			{
				[sessionPath]: () =>
					Response.json({ ...session, mustChangePassword: true }),
			},
		],
		[
			/settings/,
			{
				[settingsPath]: () =>
					Response.json({ qcVmaf: false, operationAnalytics: false }),
			},
		],
		[/settings/, { [settingsPath]: () => Response.json({ qcVmaf: true }) }],
		[
			/finished VOD job/,
			{
				[jobPath]: () =>
					Response.json({ items: [{ id: job, status: "RUNNING" }] }),
			},
		],
		[
			/finished VOD job/,
			{
				[jobPath]: () =>
					Response.json({ items: [{ id: artifact, status: "FINISHED" }] }),
			},
		],
		[
			/saved Library artifact/,
			{ [mediaPath]: () => new Response(mediaSample) },
		],
		[
			/saved Library artifact/,
			{
				[mediaPath]: () =>
					new Response(mediaSample, {
						status: 206,
						headers: {
							"cache-control": "private, no-store",
							"content-range": "bytes 0-1023/1024",
							"content-type": "text/html",
						},
					}),
			},
		],
		[
			/saved Library artifact/,
			{
				[mediaPath]: () =>
					new Response(mediaSample.subarray(0, 100), {
						status: 206,
						headers: {
							"cache-control": "private, no-store",
							"content-range": "bytes 0-1023/2048",
							"content-type": "video/mp4",
						},
					}),
			},
		],
		[
			/saved Library artifact/,
			{
				[mediaPath]: () =>
					new Response(Buffer.concat([mediaSample, Buffer.alloc(1)]), {
						status: 206,
						headers: {
							"cache-control": "private, no-store",
							"content-range": "bytes 0-1023/2048",
							"content-type": "video/mp4",
						},
					}),
			},
		],
		[
			/saved Library artifact/,
			{
				[mediaPath]: () =>
					new Response(Buffer.alloc(1024), {
						status: 206,
						headers: {
							"cache-control": "private, no-store",
							"content-range": "bytes 0-1023/2048",
							"content-type": "video/mp4",
						},
					}),
			},
		],
	])
		await assert.rejects(checkDeployment(config, fixture(overrides)), reason);
});

test("rejects intervening container restart, runtime mismatch and selected settings changes", async () => {
	const config = parseSmokeConfig(cliConfig);
	const injected = fixture();
	const restarted = {
		...runtime,
		worker: { ...runtime.worker, startedAt: "2026-12-01T00:00:01Z" },
	};
	let observations = 0;
	await assert.rejects(
		checkDeployment(config, {
			...injected,
			observe: () => (++observations === 1 ? runtime : restarted),
		}),
		/changed during the smoke/,
	);
	await assert.rejects(
		checkDeployment(config, {
			...injected,
			observe: () => ({
				...runtime,
				worker: { ...runtime.worker, image: image("f") },
			}),
		}),
		/Worker candidate/,
	);
	let polls = 0;
	await assert.rejects(
		checkDeployment(
			config,
			fixture({
				"/api/settings/features": () =>
					Response.json({ ...cliConfig.flags, qcVmaf: ++polls === 1 }),
			}),
		),
		/settings/,
	);
});

test("configuration refuses a redirectable secret target, unknown fields or wrong identities", () => {
	for (const values of [
		{ origin: "https://bitovp.stream" },
		{ origin: "http://127.0.0.1:3100/a" },
		{ origin: "http://secret@127.0.0.1:3100" },
		{ project: "a web" },
		{ revision: "origin/main" },
		{ images: { web: image("b"), worker: "bitovp-worker:latest" } },
		{ artifactId: "../../outside" },
		{ headers: { x: "configuration mistake" } },
		{ cookie: "value\r\nInjected: 42" },
		{ flags: { qcVmaf: "true" } },
		{ flags: Object.fromEntries([["__proto__", true]]) },
	])
		assert.throws(() => parseSmokeConfig({ ...cliConfig, ...values }));
});

function dockerFixture({
	worker = {},
	web = {},
	ps = {},
	workerRevision = revision,
} = {}) {
	return (args) => {
		if (args[0] === "ps") {
			const service = args.some((arg) => arg.endsWith(".service=web"))
				? "web"
				: "worker";
			assert(args.includes("label=com.docker.compose.project=bitovp-test"));
			return ps[service] ?? runtime[service].id;
		}
		if (args[0] === "inspect") {
			const service = args.at(-1) === runtime.web.id ? "web" : "worker";
			return JSON.stringify({
				id: runtime[service].id,
				image: runtime[service].image,
				project: cliConfig.project,
				service,
				startedAt,
				running: true,
				restarting: false,
				oneoff: "False",
				health: "healthy",
				ports:
					service === "web"
						? [{ HostIp: "127.0.0.1", HostPort: "3100" }]
						: null,
				...(service === "web" ? web : worker),
			});
		}
		assert.deepEqual(args.slice(0, 2), ["image", "inspect"]);
		return JSON.stringify(
			args.at(-1) === image("b") ? revision : workerRevision,
		);
	};
}

test("read-only Docker observer binds the Web origin to the actual running containers and image labels", () => {
	const config = parseSmokeConfig(cliConfig);
	assert.deepEqual(observeCompose(config, dockerFixture()), runtime);
	for (const values of [
		{ ps: { web: "" } },
		{ ps: { web: `${runtime.web.id}\n${runtime.worker.id}` } },
		{ web: { running: false } },
		{ web: { ports: [{ HostIp: "127.0.0.1", HostPort: "3200" }] } },
		{ web: { ports: [{ HostIp: "::1", HostPort: "3100" }] } },
		{ worker: { project: "other-installation" } },
		{ worker: { health: "unhealthy" } },
		{ worker: { restarting: true } },
		{ worker: { oneoff: "True" } },
		{ workerRevision: "unknown" },
	])
		assert.throws(() => observeCompose(config, dockerFixture(values)));
});

test("native observation pins both live systemd working directories and hashes their installed payload", async (t) => {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "bitovp-native-smoke-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const buildId = "confirmed-native-build-id";
	for (const path of [
		"package.json",
		"pnpm-lock.yaml",
		"SOURCE_REVISION",
		"apps/web/package.json",
		"apps/web/next.config.ts",
		"apps/web/runtime/ingress.ts",
		"apps/web/.next/BUILD_ID",
		"apps/web/.next/server/entry.js",
		"apps/web/.next/static/main.js",
		"apps/worker/package.json",
		"apps/worker/native/settings.json",
		"apps/worker/src/index.ts",
		"packages/core/src/index.ts",
		"packages/db/src/index.ts",
		"packages/storage/src/index.ts",
		"packages/core/package.json",
		"packages/db/package.json",
		"packages/storage/package.json",
		"packages/db/generated/client/index.js",
	]) {
		const file = join(directory, path);
		mkdirSync(dirname(file), { recursive: true });
		const contents =
			path === "SOURCE_REVISION"
				? revision
				: path === "apps/web/.next/BUILD_ID"
					? buildId
					: path;
		writeFileSync(file, contents);
	}
	const { images, project, ...common } = cliConfig;
	assert(project);
	assert(images);
	const target = {
		...common,
		kind: "systemd",
		origin: "https://bitovp.example.test",
		payloads: nativePayloads(directory).payloads,
	};
	const config = parseSmokeConfig(target);
	const nativeHealth = (buildId) => ({
		"/api/health": () =>
			Response.json({
				status: "ok",
				service: "bitovp-web",
				commit: revision,
				buildId,
			}),
	});
	const proc = (pid) =>
		join(directory, "apps", pid === "200" ? "web" : "worker");
	const show = (unit) => {
		const service = unit === "bitovp-web.service" ? "web" : "worker";
		return `Id=${unit}
ActiveState=active
SubState=running
MainPID=${service === "web" ? "200" : "300"}
ExecMainStartTimestampMonotonic=200000
WorkingDirectory=${join(directory, "apps", service)}
NeedDaemonReload=no
`;
	};
	const observe = () => observeSystemd(show, proc);
	const report = await checkDeployment(config, {
		...fixture(nativeHealth(buildId), target),
		observe,
	});
	assert.equal(report.kind, "systemd");
	assert.equal(report.origin, target.origin);
	assert.deepEqual(report.web, {
		revision,
		payloadDigest: target.payloads.web,
	});
	assert.deepEqual(report.worker, {
		revision,
		payloadDigest: target.payloads.worker,
	});
	assert(Object.values(report.checks).every(Boolean));
	await assert.rejects(
		checkDeployment(config, {
			...fixture(nativeHealth("other-build-same-commit"), target),
			observe,
		}),
		/serving Web build/,
	);
	assert.throws(
		() => observeSystemd(show, () => "/different-release/apps/web"),
		/live process directory/,
	);
	assert.throws(
		() =>
			observeSystemd(show, () => {
				throw new Error("private paths");
			}),
		/inspection permission/,
	);
	assert.throws(
		() =>
			observeSystemd(
				(unit) =>
					show(unit).replace("NeedDaemonReload=no", "NeedDaemonReload=yes"),
				proc,
			),
		/not ready/,
	);
	writeFileSync(join(directory, "apps/worker/src/index.ts"), "changed bytes");
	await assert.rejects(
		checkDeployment(config, {
			...fixture(nativeHealth(buildId), target),
			observe,
		}),
		/Worker candidate/,
	);
});
