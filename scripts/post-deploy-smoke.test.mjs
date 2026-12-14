import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { resolveWebStartupRevision } from "../apps/web/runtime/source-revision.mts";
import {
	nativeLaunchArgument,
	nativePayloads,
	observeSystemd,
} from "./post-deploy-native.mjs";
import {
	nativeProbeHeader,
	nativeProbeProof,
	nativeProofHeader,
	parseNativeStartupArgument,
} from "./post-deploy-native-identity.mjs";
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
	const times = [
		new Date("2026-12-05T01:02:03Z"),
		new Date("2026-12-05T01:03:04Z"),
	];
	const report = await checkDeployment(config, {
		now: () => {
			order.push("time");
			return times.shift();
		},
		observe: () => {
			order.push(injected.calls.length);
			return runtime;
		},
		fetch: injected.fetch,
	});
	assert.deepEqual(
		order,
		["time", 0, 7, "time"],
		"begin time predates runtime inspection and HTTP",
	);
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
	assert.equal(report.organizationId, organization);
	assert.equal(report.beganAt, "2026-12-05T01:02:03.000Z");
	assert.equal(report.observedAt, "2026-12-05T01:03:04.000Z");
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
		new RegExp(`private-example|${job}|${artifact}`),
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

test("native smoke rejects the same build routed to a different Web instance", async () => {
	const { images, project: _project, ...config } = cliConfig;
	const target = {
		...config,
		kind: "systemd",
		origin: "https://bitovp.example.test",
		payloads: images,
	};
	const webBuildId = "same-build";
	const injected = fixture(
		{
			"/api/health": () =>
				Response.json(
					{
						status: "ok",
						service: "bitovp-web",
						commit: revision,
						buildId: webBuildId,
					},
					{
						headers: {
							"x-bitovp-runtime-instance-proof": `${"b".repeat(32)}:${"c".repeat(32)}`,
						},
					},
				),
		},
		target,
	);
	await assert.rejects(
		checkDeployment(parseSmokeConfig(target), {
			...injected,
			observe: () => ({
				web: {
					...runtime.web,
					payloadDigest: images.web,
					buildId: webBuildId,
					instanceId: "a".repeat(32),
				},
				worker: { ...runtime.worker, payloadDigest: images.worker },
			}),
		}),
		/running native Web instance/,
	);
	assert.deepEqual(injected.calls, ["/api/health"]);
});

test("native Web startup binds the archived revision and refuses conflicting build metadata", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "bitovp-web-revision-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = join(directory, "SOURCE_REVISION");
	assert.equal(resolveWebStartupRevision(file, undefined), undefined);
	assert.equal(resolveWebStartupRevision(file, revision), revision);
	writeFileSync(file, "$Format:%H$\n");
	assert.equal(resolveWebStartupRevision(file, revision), revision);
	assert.equal(resolveWebStartupRevision(file, "unknown"), undefined);
	writeFileSync(file, `${revision}\n`);
	assert.equal(resolveWebStartupRevision(file, undefined), revision);
	assert.equal(resolveWebStartupRevision(file, "unknown"), revision);
	assert.equal(resolveWebStartupRevision(file, revision), revision);
	assert.throws(
		() => resolveWebStartupRevision(file, "b".repeat(40)),
		/disagrees/,
	);
	assert.throws(
		() => resolveWebStartupRevision(file, "not-a-revision"),
		/Invalid configured/,
	);
	writeFileSync(file, "incomplete revision");
	assert.throws(
		() => resolveWebStartupRevision(file, revision),
		/Invalid packaged/,
	);
});

test("native observation pins both live systemd working directories and startup payload identities", async (t) => {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "bitovp-native-smoke-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const buildId = "confirmed-native-build-id";
	for (const path of [
		"package.json",
		"pnpm-lock.yaml",
		"pnpm-workspace.yaml",
		"tsconfig.base.json",
		"SOURCE_REVISION",
		"scripts/gate-report.mjs",
		"scripts/post-deploy-native-identity.mjs",
		"scripts/post-deploy-native.mjs",
		"scripts/qualify-local-avc.mjs",
		"scripts/start-native-service.sh",
		"apps/web/package.json",
		"apps/web/next.config.ts",
		"apps/web/tsconfig.json",
		"apps/web/config/moq-policy.ts",
		"apps/web/runtime/ingress.ts",
		"apps/web/src/lib/server/request-body-limits.ts",
		"apps/web/.next/BUILD_ID",
		"apps/web/.next/app-path-routes-manifest.json",
		"apps/web/.next/build-manifest.json",
		"apps/web/.next/fallback-build-manifest.json",
		"apps/web/.next/images-manifest.json",
		"apps/web/.next/package.json",
		"apps/web/.next/prerender-manifest.json",
		"apps/web/.next/required-server-files.json",
		"apps/web/.next/required-server-files.js",
		"apps/web/.next/routes-manifest.json",
		"apps/web/.next/server/entry.js",
		"apps/web/.next/static/main.js",
		"apps/worker/package.json",
		"apps/worker/tsconfig.json",
		"apps/worker/native/settings.json",
		"apps/worker/scripts/caption-forced-align.py",
		"apps/worker/src/index.ts",
		"native/nvenc-experiments/runner.py",
		"packages/core/src/index.ts",
		"packages/db/src/index.ts",
		"packages/storage/src/index.ts",
		"packages/core/package.json",
		"packages/db/package.json",
		"packages/storage/package.json",
		"packages/db/generated/client/index.js",
		"packages/db/generated/client/runtime/library.js",
		"packages/db/generated/client/libquery_engine-debian-openssl-3.0.x.so.node",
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
	const shimTargets = [
		["@aws-sdk", "client-s3"],
		["@azure", "storage-blob"],
		["@bitmovin", "api-sdk"],
		["@google-cloud", "storage"],
	].map(([scope, name]) => {
		const target = join(
			directory,
			"node_modules/.pnpm",
			`${scope}+${name}@1.0.0`,
			"node_modules",
			scope,
			name,
		);
		mkdirSync(target, { recursive: true });
		writeFileSync(
			join(target, "package.json"),
			JSON.stringify({ name: `${scope}/${name}` }),
		);
		writeFileSync(join(target, "index.js"), "installed SDK fixture");
		const link = join(
			directory,
			"apps/web/.next/node_modules",
			scope,
			`${name}-1234abcd`,
		);
		mkdirSync(dirname(link), { recursive: true });
		const hint = relative(dirname(link), target);
		symlinkSync(hint, link);
		return { target, link, hint };
	});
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
	const command = (service, marker) =>
		[
			"/usr/bin/node",
			"--import",
			"tsx",
			join(
				directory,
				"apps",
				service,
				service === "web" ? "runtime/ingress.ts" : "src/index.ts",
			),
			marker,
			"",
		].join("\0");
	const webLaunch = nativeLaunchArgument(directory, "web");
	const webIdentity = parseNativeStartupArgument(webLaunch);
	assert(webIdentity);
	const webCommand = command("web", webLaunch);
	const workerCommand = command(
		"worker",
		nativeLaunchArgument(directory, "worker"),
	);
	const startedCommand = (pid) => (pid === "200" ? webCommand : workerCommand);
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
	const observe = () => observeSystemd(show, proc, startedCommand);
	const challengeHistory = new Set();
	const nativeFixture = (
		observedBuildId,
		rewriteProof = (_path, proof) => proof,
	) => {
		const probe = fixture(nativeHealth(observedBuildId), target);
		return {
			...probe,
			fetch: async (url, init) => {
				const challenge = new Headers(init.headers).get(nativeProbeHeader);
				assert.match(challenge, /^[a-f0-9]{32}$/);
				assert(
					!challengeHistory.has(challenge),
					"a native probe must have a fresh challenge",
				);
				challengeHistory.add(challenge);
				const response = await probe.fetch(url, init);
				response.headers.set(
					nativeProofHeader,
					rewriteProof(
						url.pathname,
						nativeProbeProof(webIdentity.instanceId, challenge),
					),
				);
				return response;
			},
		};
	};
	const report = await checkDeployment(config, {
		...nativeFixture(buildId),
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
	for (const cacheControl of [undefined, "public, max-age=3600"]) {
		const baseline = nativeFixture(buildId);
		await assert.rejects(
			checkDeployment(config, {
				observe,
				fetch: async (url, init) => {
					const response = await baseline.fetch(url, init);
					if (url.pathname + url.search === mediaPath) {
						response.headers.delete("cache-control");
						if (cacheControl)
							response.headers.set("cache-control", cacheControl);
					}
					return response;
				},
			}),
			/The saved Library artifact did not return a private MP4 byte range/,
		);
	}
	await assert.rejects(
		checkDeployment(config, {
			...nativeFixture("other-build-same-commit"),
			observe,
		}),
		/serving Web build/,
	);
	await assert.rejects(
		checkDeployment(config, {
			...nativeFixture(buildId, (path, proof) =>
				path === "/api/settings/features"
					? `${"b".repeat(32)}:${proof.split(":")[1]}`
					: proof,
			),
			observe,
		}),
		/Feature settings did not return proof from the running native Web instance/,
	);
	await assert.rejects(
		checkDeployment(config, {
			...nativeFixture(buildId, (path, proof) =>
				path === "/api/health"
					? `${webIdentity.instanceId}:${"0".repeat(32)}`
					: proof,
			),
			observe,
		}),
		/Web health did not return proof from the running native Web instance/,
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
	for (const [path, services] of [
		["apps/web/next.config.ts", ["web"]],
		["apps/web/config/moq-policy.ts", ["web"]],
		["apps/web/src/lib/server/request-body-limits.ts", ["web"]],
		["apps/web/.next/routes-manifest.json", ["web"]],
		["apps/worker/scripts/caption-forced-align.py", ["worker"]],
		["native/nvenc-experiments/runner.py", ["worker"]],
		["packages/db/generated/client/runtime/library.js", ["web", "worker"]],
		[relative(directory, join(shimTargets[3].target, "index.js")), ["web"]],
		[
			"packages/db/generated/client/libquery_engine-debian-openssl-3.0.x.so.node",
			["web", "worker"],
		],
	]) {
		const file = join(directory, path);
		const prior = readFileSync(file);
		writeFileSync(file, "changed bytes");
		const measured = nativePayloads(directory).payloads;
		for (const service of ["web", "worker"])
			assert.equal(
				measured[service] !== target.payloads[service],
				services.includes(service),
				path,
			);
		writeFileSync(file, prior);
	}
	const { link, hint, target: shimDirectory } = shimTargets[3];
	unlinkSync(link);
	assert.throws(
		() => nativePayloads(directory),
		/shim is missing for @google-cloud\/storage/,
	);
	symlinkSync(shimDirectory, link);
	assert.throws(
		() => nativePayloads(directory),
		/shim does not target its installed package/,
	);
	unlinkSync(link);
	symlinkSync(hint, link);
	const engine = join(
		directory,
		"packages/db/generated/client",
		webIdentity.engine,
	);
	assert.equal(
		parseNativeStartupArgument(nativeLaunchArgument(directory, "web", engine))
			.engine,
		webIdentity.engine,
	);
	const stale = join(directory, "old-slot", webIdentity.engine);
	mkdirSync(dirname(stale));
	writeFileSync(stale, "compatible but stale engine");
	for (const service of ["web", "worker"])
		assert.throws(
			() => nativeLaunchArgument(directory, service, stale),
			/override must resolve inside/,
		);
	assert.throws(
		() =>
			observeSystemd(show, proc, (pid) =>
				pid === "300"
					? workerCommand.replace(
							webIdentity.engine,
							"libquery_engine-different.so.node",
						)
					: webCommand,
			),
		/worker startup identity/,
	);
	assert.throws(
		() =>
			observeSystemd(show, proc, (pid) =>
				pid === "300" ? "node\0--import\0tsx\0src/index.ts\0" : webCommand,
			),
		/worker startup identity/,
	);
	assert.throws(
		() =>
			observeSystemd(show, proc, (pid) =>
				pid === "300"
					? workerCommand.replace(revision, "d".repeat(40))
					: webCommand,
			),
		/worker startup identity/,
	);
	// A new installation's expected bytes cannot clear a still-running process
	// identity from the former payload at the same WorkingDirectory.
	writeFileSync(join(directory, "apps/worker/src/index.ts"), "changed bytes");
	const refreshedConfig = parseSmokeConfig({
		...target,
		payloads: nativePayloads(directory).payloads,
	});
	const refreshed = fixture(nativeHealth(buildId), target);
	await assert.rejects(
		checkDeployment(refreshedConfig, {
			...refreshed,
			observe,
		}),
		/worker startup identity/,
	);
	assert.deepEqual(refreshed.calls, []);
	assert.doesNotThrow(() =>
		observeSystemd(show, proc, (pid) =>
			pid === "300"
				? command("worker", nativeLaunchArgument(directory, "worker"))
				: webCommand,
		),
	);
});
