import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Execute the generated route module with its actual Turbopack runtime and
// dependencies. The account store, audit writer and outbound HTTP are synthetic.
// Run after `pnpm --filter @bitovp/web build`, with the pinned SDK installed.
const require = createRequire(import.meta.url);
const appRequire = createRequire(new URL("../apps/web/package.json", import.meta.url));
appRequire("next/dist/server/node-environment");
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const buildRoot = resolve(repoRoot, "apps/web/.next");
const entry = "server/app/api/live/analyses/route.js";
const entrySource = await readFile(resolve(buildRoot, entry), "utf8");
const chunkPaths = Array.from(entrySource.matchAll(/R\.c\("([^"]+)"\)/g), (match) => match[1]);
assert.ok(chunkPaths.length > 0, "A Turbopack production route build is required");
const runtime = require(resolve(buildRoot, "server/chunks/[turbopack]_runtime.js"))(entry);
// Optional diagnostic input replays a previously saved broken route chunk.
const override = process.argv.find((argument) => argument.startsWith("--route-chunk="))?.slice("--route-chunk=".length);
const factories = [];
for (const path of chunkPaths) {
	const values = require(resolve(buildRoot, path));
	const isAisaRouteChunk = values.some((value) =>
		typeof value === "function" && value.toString().includes("AISA_LIVE_SDK_VERSION_MISMATCH"));
	runtime.c(isAisaRouteChunk && override
		? isAbsolute(override) ? override : resolve(repoRoot, override)
		: path);
	let ids = [];
	for (const value of values) {
		if (typeof value === "function") {
			factories.push({ ids, source: value.toString(), path });
			ids = [];
		} else {
			ids.push(value);
		}
	}
}

const contextFactories = factories.filter(({ source }) =>
	source.includes("bitmovinAccounts:") && source.includes(".isImpersonating"));
const routeFactories = factories.filter(({ source }) =>
	source.includes(".client.list("));
assert.equal(contextFactories.length, 1, "Find exactly one compiled server context");
assert.equal(routeFactories.length, 1, "Find exactly one compiled AISA route module");

const accountId = "eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee";
const analysisId = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
const encodingId = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
const outputId = "cccccccc-cccc-4ccc-accc-cccccccccccc";
const ownerId = "11111111-1111-4111-8111-111111111111";
const analysis = { analysisId, encodingId, name: "Synthetic built route", status: "CREATED" };
const createAnalysis = {
	name: analysis.name,
	input: { type: "RTMP", streamKey: "synthetickey" },
	recording: { outputs: [{ outputId, outputPath: "synthetic/recording" }] },
	outputs: [{ outputId, outputPath: "synthetic/analysis" }],
};
const previewSdkVersion = "1.289.0-develop.4d2bbf1d";
const envelope = (result) => Response.json({ status: "SUCCESS", data: { result } });
const accountReads = [];
const transportRequests = [];
const audits = [];
const context = {
	tenant: {
		organizationId: "22222222-2222-4222-8222-222222222222",
		actorUserId: ownerId,
		effectiveUserId: ownerId,
		actor: `user:${ownerId}`,
		role: "ADMIN",
		actorRole: "ADMIN",
		isImpersonating: false,
	},
	bitmovinAccounts: {
		get: async (id) => {
			accountReads.push(id);
			assert.equal(id, accountId);
			return { tenantOrgId: "synthetic-tenant" };
		},
		revealApiKey: async (id) => {
			assert.equal(id, accountId);
			return "synthetic-key";
		},
	},
	prisma: {
		auditLog: {
			create: async ({ data }) => {
				audits.push(data);
			},
		},
	},
};
const contextModule = runtime.m(contextFactories[0].ids[0]);
const realContextExports = contextModule.namespaceObject ?? contextModule.exports;
const getContextKey = Object.keys(realContextExports).find((key) =>
	typeof realContextExports[key] === "function" && realContextExports[key].toString().includes(".isImpersonating"));
assert.ok(getContextKey, "Find the compiled authenticated-context getter");
const injectedContextExports = { ...realContextExports, [getContextKey]: async () => context };
contextModule.exports = injectedContextExports;
contextModule.namespaceObject = injectedContextExports;

const originalFetch = globalThis.fetch;
const originalFlag = process.env.BITOVP_AISA_LIVE_PREVIEW;
const originalOrganizations = process.env.BITOVP_AISA_LIVE_ORGANIZATION_IDS;
const originalOwnerId = process.env.BITOVP_AISA_LIVE_PREVIEW_USER_ID;
const sdkPath = process.env.BITOVP_AISA_LIVE_SDK_PATH;
delete process.env.BITOVP_AISA_LIVE_ORGANIZATION_IDS;
process.env.BITOVP_AISA_LIVE_PREVIEW = "true";
process.env.BITOVP_AISA_LIVE_PREVIEW_USER_ID = ownerId;
globalThis.fetch = async (url, init) => {
	const parsed = new URL(String(url));
	assert.equal(parsed.origin, "https://api.bitmovin.com");
	assert.equal(init.redirect, "error");
	assert.equal(init.cache, "no-store");
	const headers = new Headers(init.headers);
	assert.equal(headers.get("X-Api-Key"), "synthetic-key");
	assert.equal(headers.get("X-Tenant-Org-Id"), "synthetic-tenant");
	transportRequests.push(init.method);
	const path = "/v1/ai-scene-analysis/live-analyses";
	if (init.method === "POST") {
		assert.equal(parsed.pathname, path);
		assert.equal(headers.get("X-Api-Client-Version"), previewSdkVersion);
		const privateOutput = (destination) => ({
			...destination,
			acl: [{ permission: "PRIVATE" }],
		});
		assert.deepEqual(JSON.parse(init.body), {
			...createAnalysis,
			recording: { outputs: createAnalysis.recording.outputs.map(privateOutput) },
			outputs: createAnalysis.outputs.map(privateOutput),
		});
		return envelope(analysis);
	}
	assert.equal(init.method, "GET");
	assert.equal(headers.get("X-Api-Client-Version"), null);
	if (parsed.pathname === path) {
		return envelope({ items: [analysis], totalCount: 1, offset: 0, limit: 25 });
	}
	assert.equal(parsed.pathname, `${path}/${analysisId}`);
	return envelope(analysis);
};

try {
	const module = runtime.m(routeFactories[0].ids[0]);
	const exports = module.namespaceObject ?? module.exports;
	const functions = Object.values(exports).filter((value) => typeof value === "function");
	const list = functions.find((value) => value.toString().includes(".client.list("));
	const create = functions.find((value) => value.toString().includes(".client.create("));
	const get = functions.find((value) => {
		const source = value.toString();
		return source.includes(".client.get(") && !source.includes(".client.latest(") && !source.includes('"RUNNING"');
	});
	assert.equal(typeof list, "function", "Find the compiled list handler");
	assert.equal(typeof get, "function", "Find the compiled detail handler");
	assert.equal(typeof create, "function", "Find the compiled creation handler");
	const request = new Request(`http://fixture.invalid/api/live/analyses?bitmovinAccountId=${accountId}`);
	const createRequest = () =>
		new Request("http://fixture.invalid/api/live/analyses", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ bitmovinAccountId: accountId, analysis: createAnalysis }),
		});
	const listed = await list(request);
	const listBody = await listed.json();
	assert.equal(listed.status, 200, `Built list handler failed: ${JSON.stringify(listBody)}`);
	assert.deepEqual(listBody.items, [analysis]);
	const detailed = await get(request, analysisId);
	assert.equal(detailed.status, 200);
	assert.deepEqual(await detailed.json(), analysis);
	const created = await create(createRequest());
	const createdBody = await created.json();
	assert.equal(created.status, 201, `Built creation handler failed: ${JSON.stringify(createdBody)}`);
	assert.deepEqual(createdBody, analysis);
	assert.deepEqual(transportRequests, ["GET", "GET", "POST"]);
	assert.equal(accountReads.length, 3);
	process.env.BITOVP_AISA_LIVE_PREVIEW = "false";
	assert.equal((await list(request)).status, 404, "A disabled feature must stay hidden");
	delete process.env.BITOVP_AISA_LIVE_ORGANIZATION_IDS;
process.env.BITOVP_AISA_LIVE_PREVIEW = "true";
	context.tenant.effectiveUserId = encodingId;
	assert.equal((await list(request)).status, 404, "A delegated principal must not use the compiled handler");
	context.tenant.effectiveUserId = ownerId;
	assert.equal(accountReads.length, 3, "Denied requests must not read the account");
	assert.equal(transportRequests.length, 3, "Denied requests must not send requests");

	process.env.BITOVP_AISA_LIVE_SDK_PATH = resolve(repoRoot, ".synthetic-missing-aisa-sdk");
	const listedWithoutSdk = await list(request);
	assert.equal(listedWithoutSdk.status, 200);
	assert.deepEqual((await listedWithoutSdk.json()).items, [analysis]);
	const detailedWithoutSdk = await get(request, analysisId);
	assert.equal(detailedWithoutSdk.status, 200);
	assert.deepEqual(await detailedWithoutSdk.json(), analysis);
	const unavailable = await create(createRequest());
	assert.equal(unavailable.status, 503);
	assert.equal((await unavailable.json()).details.code, "AISA_LIVE_SDK_UNAVAILABLE");
	assert.deepEqual(transportRequests, ["GET", "GET", "POST", "GET", "GET"]);
	assert.deepEqual(audits.map((audit) => audit.statusCode), [201, 503]);
	assert.ok(!JSON.stringify(audits).includes(createAnalysis.input.streamKey));
	console.log("PASS: compiled Turbopack list and detail handlers use direct REST. Creation loads the pinned runtime SDK and returns 503 when it is missing. Account, audit, and HTTP are synthetic.");
} finally {
	globalThis.fetch = originalFetch;
	if (originalFlag === undefined) delete process.env.BITOVP_AISA_LIVE_PREVIEW;
	else process.env.BITOVP_AISA_LIVE_PREVIEW = originalFlag;
	if (originalOrganizations === undefined) delete process.env.BITOVP_AISA_LIVE_ORGANIZATION_IDS;
	else process.env.BITOVP_AISA_LIVE_ORGANIZATION_IDS = originalOrganizations;
	if (originalOwnerId === undefined) delete process.env.BITOVP_AISA_LIVE_PREVIEW_USER_ID;
	else process.env.BITOVP_AISA_LIVE_PREVIEW_USER_ID = originalOwnerId;
	if (sdkPath === undefined) delete process.env.BITOVP_AISA_LIVE_SDK_PATH;
	else process.env.BITOVP_AISA_LIVE_SDK_PATH = sdkPath;
}
