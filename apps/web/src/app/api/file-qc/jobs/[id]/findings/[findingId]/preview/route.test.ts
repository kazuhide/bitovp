import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { verificationRequestSha256 } from "@bitovp/core";
import { parseFileQcProfileSnapshot } from "@bitovp/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getServerContext: vi.fn(),
	findFinding: vi.fn(),
	findJob: vi.fn(),
	getCredential: vi.fn(),
	revealVersioned: vi.fn(),
	createBrowser: vi.fn(),
	getObject: vi.fn(),
	dispose: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: mocks.getServerContext,
}));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: async () => null,
}));
vi.mock("@bitovp/storage", async (original) => ({
	...(await original<typeof import("@bitovp/storage")>()),
	createBrowserForCredential: mocks.createBrowser,
}));

import * as proxies from "@/lib/server/file-qc-proxy";
import * as rendering from "@/lib/server/file-qc-proxy-media";
import { GET as previewJob } from "../../../preview/route";
import { GET } from "./route";

const org = "10000000-0000-4000-8000-000000000001";
const jobId = "10000000-0000-4000-8000-000000000002";
const findingId = "10000000-0000-4000-8000-000000000003";
const credentialId = "10000000-0000-4000-8000-000000000004";
const now = 1_800_000_000_000;
const profileSnapshot = parseFileQcProfileSnapshot({
	formatVersion: 1,
	rules: { formatVersion: 1, standardProfile: "STANDARD_FULL_GUARD" },
});
const sourceIdentity = {
	size: 32,
	versionId: "verified-version",
	etag: '"verified-etag"',
};
const aws = {
	provider: "AWS_S3",
	namespaceId: "s3:aws",
	config: { region: "eu-west-1" },
};
const generic = {
	provider: "GENERIC_S3",
	namespaceId: "http://objects.example.invalid:9000",
	config: { host: "objects.example.invalid", port: 9000, ssl: false },
};
const genericVirtualHosted = {
	...generic,
	config: { ...generic.config, accessStyle: "VIRTUAL_HOSTED" },
};
const credentialVersion = new Date(now - 1000);
const evidence = {
	startSec: 1,
	endSec: 4,
	streamIndex: 0,
	qcJob: {
		credentialId,
		namespaceId: "s3:aws",
		bucket: "fixture-media",
		objectKey: "fixture.mp4",
		sourceIdentity,
		targetSha256: "a".repeat(64),
		targetBytes: 32n,
		profileSnapshot,
		provenance: {
			target: {
				orgId: org,
				credentialId,
				namespaceId: "s3:aws",
				bucket: "fixture-media",
				key: "fixture.mp4",
				objectVersion: verificationRequestSha256(sourceIdentity),
				sha256: "a".repeat(64),
				profileDigest: profileSnapshot.profileDigest,
				algorithmVersion: "file-qc-v1",
			},
		},
		structuralProbe: {
			container: { formats: ["mov", "mp4"], startMs: 0, durationMs: 6000 },
			video: [
				{
					index: 0,
					startMs: 0,
					durationMs: 6000,
					codec: "h264",
					attachedPicture: false,
				},
			],
		},
	},
};

function selectStorage(
	storage: typeof aws | typeof generic,
	bucket = evidence.qcJob.bucket,
) {
	const { provider, config, namespaceId } = storage;
	mocks.findFinding.mockResolvedValue({
		...evidence,
		qcJob: {
			...evidence.qcJob,
			namespaceId,
			bucket,
			provenance: {
				target: { ...evidence.qcJob.provenance.target, namespaceId, bucket },
			},
		},
	});
	mocks.getCredential.mockResolvedValue({
		organizationId: org,
		provider,
		config,
		updatedAt: credentialVersion,
	});
	mocks.revealVersioned.mockResolvedValue({
		provider,
		updatedAt: credentialVersion,
		secret: JSON.stringify({
			accessKeyId: "fixture",
			secretAccessKey: "fixture",
		}),
	});
}
let tenant: {
	actor: string;
	organizationId: string;
	role: string;
	isImpersonating: boolean;
	payload?: {
		mode: "users";
		iat: number;
		exp: number;
		abs: number;
		sessionGeneration: number;
	};
};
function request(
	query: string,
	method = "GET",
	range = "bytes=2-7",
	review = false,
) {
	const url = new URL(
		`https://example.invalid/api/file-qc/jobs/${jobId}/findings/${findingId}/preview`,
	);
	url.search = query;
	return GET(
		new Request(url, {
			method,
			headers: url.searchParams.has("grant")
				? { Range: range }
				: review
					? { "X-QC-Review": "1" }
					: {},
		}),
		{
			params: Promise.resolve({ id: jobId, findingId }),
		},
	);
}

function route(grant?: string, requestOrg = org) {
	const query = new URLSearchParams({ expectedOrganizationId: requestOrg });
	if (grant !== undefined) query.set("grant", grant);
	return request(query.toString());
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 1).toString("base64"));
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", generic.config.host);
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now);
	tenant = {
		actor: "user:first",
		organizationId: org,
		role: "OPERATOR",
		isImpersonating: false,
		payload: {
			mode: "users",
			iat: now - 5000,
			exp: now + 900_000,
			abs: now + 900_000,
			sessionGeneration: 1,
		},
	};
	mocks.getServerContext.mockImplementation(async () => ({
		tenant,
		prisma: {
			fileQcJob: { findFirst: mocks.findJob },
			fileQcFinding: { findFirst: mocks.findFinding },
		},
		credentials: {
			get: mocks.getCredential,
			revealVersioned: mocks.revealVersioned,
		},
	}));
	selectStorage(aws);
	mocks.getObject.mockImplementation(async () =>
		Readable.from([Buffer.from("pinned")]),
	);
	mocks.createBrowser.mockReturnValue({
		getObject: mocks.getObject,
		dispose: mocks.dispose,
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

it.each([
	{ storage: aws, bucket: evidence.qcJob.bucket },
	{ storage: generic, bucket: evidence.qcJob.bucket },
	{ storage: genericVirtualHosted, bucket: "media.100.101.102.103" },
])("serves only the recorded version with $storage.provider and bucket $bucket", async ({
	storage,
	bucket,
}) => {
	selectStorage(storage, bucket);
	const descriptor = await route();
	expect(descriptor.status).toBe(200);
	expect(descriptor.headers.get("Cache-Control")).toBe("private, no-store");
	const { grant, range } = await descriptor.json();
	expect(range).toEqual({ startSeconds: 1, endSeconds: 4 });
	expect(mocks.getObject).not.toHaveBeenCalled();
	const response = await route(grant);
	expect(response.status).toBe(206);
	expect(response.headers.get("Content-Range")).toBe("bytes 2-7/32");
	expect(await response.text()).toBe("pinned");
	expect(mocks.findFinding).toHaveBeenCalledTimes(2);
	expect(mocks.findFinding).toHaveBeenCalledWith(
		expect.objectContaining({
			where: {
				id: findingId,
				organizationId: org,
				qcJobId: jobId,
				qcJob: { organizationId: org, status: "FINISHED", mode: "FULL" },
			},
		}),
	);
	expect(mocks.getObject).toHaveBeenCalledWith({
		bucket,
		key: "fixture.mp4",
		expect: sourceIdentity,
		expectSize: sourceIdentity.size,
		range: { start: 2, end: 7 },
	});
	expect(mocks.getCredential.mock.calls).toEqual([
		[credentialId],
		[credentialId],
	]);
	expect(mocks.createBrowser).toHaveBeenCalledTimes(2);
	expect(mocks.dispose).toHaveBeenCalledTimes(2);
});

it("reports a changed endpoint allowlist as unavailable before reopening storage", async () => {
	selectStorage(generic);
	const descriptor = await route();
	expect(descriptor.status).toBe(200);
	const { grant } = await descriptor.json();
	mocks.revealVersioned.mockClear();
	mocks.createBrowser.mockClear();
	vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "disabled.example.invalid");

	const response = await route(grant);
	expect(response.status).toBe(502);
	expect(await response.json()).toEqual({ error: "Media preview unavailable" });
	expect(mocks.revealVersioned).not.toHaveBeenCalled();
	expect(mocks.createBrowser).not.toHaveBeenCalled();
	expect(mocks.getObject).not.toHaveBeenCalled();
});

it.each([
	{ upstream: 206, status: 502, error: "Media preview unavailable" },
	{ upstream: 412, status: 409, error: "The media object has changed" },
])("returns $status when the S3 endpoint returns $upstream for the pinned slice", async ({
	upstream,
	status,
	error,
}) => {
	const requested: unknown[] = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		requested.push({
			path: url.pathname,
			range: request.headers.range,
			match: request.headers["if-match"],
			version: url.searchParams.get("versionId"),
		});
		if (upstream === 412) {
			response
				.writeHead(412, { "Content-Type": "application/xml" })
				.end("<Error><Code>PreconditionFailed</Code></Error>");
			return;
		}
		response
			.writeHead(206, {
				"Content-Range": "bytes 3-8/32",
				"Content-Length": 6,
				ETag: sourceIdentity.etag,
				"x-amz-version-id": sourceIdentity.versionId,
			})
			.end("offset");
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Missing storage fixture address");
		vi.stubEnv("STORAGE_ENDPOINT_ALLOWED_HOSTS", "127.0.0.1");
		selectStorage({
			...generic,
			namespaceId: `http://127.0.0.1:${address.port}`,
			config: { host: "127.0.0.1", port: address.port, ssl: false },
		});
		const { createBrowserForCredential } =
			await vi.importActual<typeof import("@bitovp/storage")>(
				"@bitovp/storage",
			);
		mocks.createBrowser.mockImplementation(createBrowserForCredential);
		const descriptor = await route();
		expect(descriptor.status).toBe(200);
		const { grant } = await descriptor.json();
		const response = await route(grant);
		expect(response.status).toBe(status);
		expect(response.headers.get("Content-Range")).toBeNull();
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await response.json()).toEqual({ error });
		expect(requested).toEqual([
			{
				path: "/fixture-media/fixture.mp4",
				range: "bytes=2-7",
				match: sourceIdentity.etag,
				version: sourceIdentity.versionId,
			},
		]);
	} finally {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	}
});

it("rejects replay by another viewer, tenant, session and expired grants before opening storage", async () => {
	const { grant } = await (await route()).json();
	mocks.getCredential.mockClear();
	tenant.role = "VIEWER";
	expect((await route()).status).toBe(403);
	expect((await route(grant)).status).toBe(403);
	tenant.role = "OPERATOR";
	tenant.actor = "user:second";
	expect((await route(grant)).status).toBe(403);
	tenant.actor = "user:first";
	if (tenant.payload) tenant.payload.iat += 10;
	expect((await route(grant)).status).toBe(403);
	if (tenant.payload) tenant.payload.iat -= 10;
	expect((await route(grant, credentialId)).status).toBe(403);
	vi.setSystemTime(now + 300_000);
	expect((await route(grant)).status).toBe(403);
	expect(mocks.getCredential).not.toHaveBeenCalled();
	expect(mocks.getObject).not.toHaveBeenCalled();
});

it("withholds impersonated, replaced and unversioned sources and stops a credential namespace change", async () => {
	const { grant } = await (await route()).json();
	mocks.getCredential.mockClear();
	mocks.revealVersioned.mockClear();
	tenant.isImpersonating = true;
	expect((await route(grant)).status).toBe(403);
	tenant.isImpersonating = false;
	mocks.findFinding.mockResolvedValue({
		...evidence,
		qcJob: {
			...evidence.qcJob,
			sourceIdentity: { ...sourceIdentity, versionId: "replacement" },
		},
	});
	expect((await route(grant)).status).toBe(404);
	for (const versionId of [undefined, "null"]) {
		mocks.findFinding.mockResolvedValue({
			...evidence,
			qcJob: {
				...evidence.qcJob,
				sourceIdentity: { size: 32, etag: sourceIdentity.etag, versionId },
			},
		});
		expect((await route()).status).toBe(404);
	}
	expect(mocks.getCredential).not.toHaveBeenCalled();
	mocks.findFinding.mockResolvedValue(evidence);
	mocks.getCredential.mockResolvedValue({
		organizationId: org,
		provider: "AWS_S3",
		config: { region: "cn-north-1" },
		updatedAt: credentialVersion,
	});
	expect((await route(grant)).status).toBe(409);
	expect(mocks.getObject).not.toHaveBeenCalled();
	expect(mocks.revealVersioned).not.toHaveBeenCalled();
	expect(mocks.dispose).toHaveBeenCalledTimes(1);
});

it("refuses a generic-origin receipt with an unsupported or foreign-organization credential", async () => {
	selectStorage({ ...generic, namespaceId: "https://storage.googleapis.com" });
	mocks.getCredential.mockResolvedValueOnce({
		organizationId: org,
		provider: "GCS_HMAC",
		config: {},
		updatedAt: credentialVersion,
	});
	expect((await route()).status).toBe(404);
	selectStorage(generic);
	mocks.getCredential.mockResolvedValueOnce({
		organizationId: credentialId,
		provider: generic.provider,
		config: generic.config,
		updatedAt: credentialVersion,
	});
	expect((await route()).status).toBe(404);
	expect(mocks.revealVersioned).not.toHaveBeenCalled();
	expect(mocks.createBrowser).not.toHaveBeenCalled();
});

it("refuses a generic credential that changed between configuration and secret reads", async () => {
	selectStorage(generic);
	const { grant } = await (await route()).json();
	mocks.revealVersioned.mockResolvedValueOnce({
		provider: generic.provider,
		updatedAt: new Date(now),
		secret: "fixture",
	});
	expect((await route(grant)).status).toBe(409);
	expect(mocks.getObject).not.toHaveBeenCalled();
});

const intakeId = "10000000-0000-4000-8000-000000000005";
const intakeCredential = "10000000-0000-4000-8000-000000000006";
const comparisonQuery = `expectedOrganizationId=${org}&compare=${intakeId}`;
const compare = (suffix = "", method = "GET") =>
	request(comparisonQuery + suffix, method);
const intakeIdentity = {
	...sourceIdentity,
	size: 40,
	versionId: "input-version",
};
const [video] = evidence.qcJob.structuralProbe.video;
const timeline = {
	clock: "FILTER_PRESENTATION",
	streamIndex: 0,
	timeBase: { num: 1, den: 15360 },
	cadenceTicks: 512,
	firstPts: 0,
	lastPts: 179 * 512,
	frameCount: 180,
};
const output = {
	...evidence.qcJob,
	id: jobId,
	organizationId: org,
	status: "FINISHED",
	mode: "FULL",
	direction: "OUTPUT",
	triggerKey: null,
	referenceQcJobId: intakeId,
	structuralProbe: {
		...evidence.qcJob.structuralProbe,
		observedVideoTimeline: timeline,
	},
};
const intake = {
	...output,
	id: intakeId,
	direction: "INTAKE",
	credentialId: intakeCredential,
	objectKey: "input.mp4",
	sourceIdentity: intakeIdentity,
	targetBytes: 40n,
	targetSha256: "b".repeat(64),
	provenance: {
		target: {
			...output.provenance.target,
			credentialId: intakeCredential,
			key: "input.mp4",
			sha256: "b".repeat(64),
			objectVersion: verificationRequestSha256(intakeIdentity),
		},
	},
	structuralProbe: {
		...output.structuralProbe,
		video: [{ ...video, index: 2, durationMs: 5500 }],
		observedVideoTimeline: {
			...timeline,
			streamIndex: 2,
			timeBase: { num: 1, den: 30 },
			cadenceTicks: 1,
			lastPts: 164,
			frameCount: 165,
		},
	},
};
const linked = { ...evidence, qcJob: { ...output, referenceQcJob: intake } };

function withInput(changes: object) {
	return {
		...linked,
		qcJob: { ...output, referenceQcJob: { ...intake, ...changes } },
	};
}

it("issues separate grants for the linked full intake and output, with local streams and equal rational periods", async () => {
	mocks.findFinding.mockResolvedValue(linked);
	const response = await compare();
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("private, no-store");
	expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
	const descriptor = await response.json();
	expect(descriptor).toEqual({
		inputGrant: expect.any(String),
		outputGrant: expect.any(String),
		range: { startSeconds: 0, endSeconds: 5.5 },
		frameGrid: { num: 1, den: 30, count: 165 },
	});
	const { inputGrant, outputGrant } = descriptor;
	expect(inputGrant).not.toBe(outputGrant);
	expect(mocks.findFinding).toHaveBeenCalledWith(
		expect.objectContaining({
			where: expect.objectContaining({
				organizationId: org,
				id: findingId,
				qcJobId: jobId,
				qcJob: expect.objectContaining({
					organizationId: org,
					referenceQcJobId: intakeId,
				}),
			}),
		}),
	);
	expect(mocks.getObject).not.toHaveBeenCalled();
	for (const [side, grant, key, identity, method] of [
		["input", inputGrant, "input.mp4", intakeIdentity, "GET"],
		["output", outputGrant, "fixture.mp4", sourceIdentity, "HEAD"],
	] as const) {
		mocks.getCredential.mockClear();
		const media = await compare(`&side=${side}&grant=${grant}`, method);
		expect(media.status).toBe(206);
		expect(media.headers.get("Content-Range")).toBe(
			`bytes 2-7/${identity.size}`,
		);
		if (method === "GET") expect(await media.text()).toBe("pinned");
		expect(mocks.getObject).toHaveBeenLastCalledWith({
			bucket: output.bucket,
			key,
			expect: identity,
			expectSize: identity.size,
			range: { start: 2, end: 7 },
		});
		expect(mocks.getCredential).toHaveBeenCalledWith(intakeCredential);
		expect(mocks.getCredential).toHaveBeenCalledWith(credentialId);
	}
	expect(mocks.findFinding).toHaveBeenCalledTimes(3);
	expect(mocks.dispose.mock.calls.length).toEqual(
		mocks.createBrowser.mock.calls.length,
	);
});

it("requires the whole visual interval and clips two seconds of context to either duration", async () => {
	for (const [startSec, endSec, expected] of [
		[2.25, 3.25, { startSeconds: 0.25, endSeconds: 5.25 }],
		[2.003, 2.56, { startSeconds: 0.003, endSeconds: 4.56 }],
		[3, 5.5, { startSeconds: 1, endSeconds: 5.5 }],
	] as const) {
		mocks.findFinding.mockResolvedValueOnce({ ...linked, startSec, endSec });
		expect((await (await compare()).json()).range).toEqual(expected);
	}
	mocks.findFinding.mockResolvedValueOnce({
		...linked,
		qcJob: {
			...linked.qcJob,
			structuralProbe: {
				...output.structuralProbe,
				container: { ...output.structuralProbe.container, durationMs: 4500 },
			},
		},
	});
	expect((await (await compare()).json()).range.endSeconds).toBe(4.5);
	for (const changes of [
		{ startSec: null },
		{ endSec: null },
		{ startSec: -1 },
		{ startSec: 4 },
		{ endSec: 5.501 },
		{ streamIndex: 2 },
		{ endSec: Number.NaN },
	]) {
		mocks.findFinding.mockResolvedValueOnce({ ...linked, ...changes });
		expect((await compare()).status).toBe(404);
	}
});

it("keeps time playback when the observed frame evidence cannot support the whole range", async () => {
	const probe = intake.structuralProbe;
	const observed = probe.observedVideoTimeline;
	for (const changes of [
		{ observedVideoTimeline: null },
		{ video: [{ ...video, index: 2, frameRateMode: "VFR" }] },
		{ video: [{ ...video, index: 2, frameRateMode: "vfr" }] },
		...[
			{ streamIndex: 0 },
			{ cadenceTicks: null },
			{ firstPts: 1, lastPts: 165 },
			{ clock: "OTHER" },
			{ lastPts: 123 },
			{ timeBase: { num: 1, den: 25 } },
			{ frameCount: 164, lastPts: 163 },
			{ cadenceTicks: 0.5 },
		].map((change) => ({ observedVideoTimeline: { ...observed, ...change } })),
	]) {
		mocks.findFinding.mockResolvedValueOnce(
			withInput({ structuralProbe: { ...probe, ...changes } }),
		);
		const response = await compare();
		expect(response.status).toBe(200);
		expect((await response.json()).frameGrid).toBeNull();
	}
});

it("preserves fractional cadence through nearest-millisecond end rounding and withholds rates outside 1–240 fps", async () => {
	for (const [num, den, count, endMs, endSec, expected] of [
		[1001, 30000, 100, 3337, 3, true],
		[1001, 30000, 100, 3337, 3.337, false],
		[1, 240, 720, 3000, 3, true],
		[1, 241, 723, 3000, 3, false],
		[1, 1, 3, 3000, 3, true],
		[2, 1, 2, 4000, 4, false],
	] as const) {
		const probe = {
			...output.structuralProbe,
			video: [{ ...video, durationMs: endMs }],
			observedVideoTimeline: {
				...timeline,
				timeBase: { num, den },
				cadenceTicks: 1,
				lastPts: count - 1,
				frameCount: count,
			},
		};
		mocks.findFinding.mockResolvedValueOnce({
			...linked,
			endSec,
			qcJob: {
				...output,
				structuralProbe: probe,
				referenceQcJob: { ...intake, structuralProbe: probe },
			},
		});
		const descriptor = await (await compare()).json();
		expect(descriptor.frameGrid).toEqual(expected ? { num, den, count } : null);
		expect(descriptor.range.endSeconds).toBe(
			expected ? (count * num) / den : endMs / 1000,
		);
	}
});

it("rejects ambiguous or unsupported comparison queries before looking up a finding", async () => {
	for (const query of [
		`compare=${intakeId}`,
		`expectedOrganizationId=${org}&side=input&grant=x`,
		`expectedOrganizationId=${org}&compare=bad`,
		...[
			`&expectedOrganizationId=${org}`,
			`&compare=${intakeId}`,
			"&extra=x",
			"&side=input",
			"&grant=x",
			"&side=other&grant=x",
			"&side=input&side=output&grant=x",
			"&side=input&grant=x&grant=y",
		].map((suffix) => comparisonQuery + suffix),
	])
		expect((await request(query)).status).toBe(400);
	expect(mocks.findFinding).not.toHaveBeenCalled();
});

it("requires an active operator and an intact same-tenant link with two versioned zero-origin MP4s", async () => {
	mocks.findFinding.mockResolvedValue(linked);
	tenant.isImpersonating = true;
	expect((await compare()).status).toBe(403);
	tenant.isImpersonating = false;
	tenant.role = "VIEWER";
	expect((await compare()).status).toBe(403);
	tenant.role = "OPERATOR";
	expect(
		(await request(comparisonQuery.replace(org, credentialId))).status,
	).toBe(403);
	expect(mocks.findFinding).not.toHaveBeenCalled();
	for (const row of [
		null,
		{ ...linked, qcJob: { ...output, referenceQcJob: null } },
		{ ...linked, qcJob: { ...linked.qcJob, referenceQcJobId: credentialId } },
		{ ...linked, qcJob: { ...linked.qcJob, direction: "INTAKE" } },
		withInput({ direction: "OUTPUT" }),
		withInput({ id: credentialId }),
		...[
			{ status: "RUNNING" },
			{ mode: "FAST_STRUCTURAL" },
			{ organizationId: credentialId },
			{ sourceIdentity: { ...sourceIdentity, versionId: "null" } },
			{ targetBytes: 1n },
			{
				structuralProbe: {
					...output.structuralProbe,
					video: [{ ...video, startMs: 5 }],
				},
			},
			{
				structuralProbe: {
					...output.structuralProbe,
					video: [{ ...video, codec: "hevc" }],
				},
			},
			{ structuralProbe: { ...output.structuralProbe, video: [video, video] } },
		].flatMap((changes) => [
			withInput(changes),
			{ ...linked, qcJob: { ...linked.qcJob, ...changes } },
		]),
	]) {
		mocks.findFinding.mockResolvedValueOnce(row);
		expect((await compare()).status).toBe(404);
	}
	expect(
		(await request(comparisonQuery.replace(intakeId, credentialId))).status,
	).toBe(404);
	expect(mocks.getCredential).not.toHaveBeenCalled();
});

it("binds each grant to its side, both reports, the exact finding, grid and viewer", async () => {
	mocks.findFinding.mockResolvedValue(linked);
	const { inputGrant, outputGrant } = await (await compare()).json();
	const { grant } = await (await route()).json();
	const media = `&side=output&grant=${outputGrant}`;
	mocks.getCredential.mockClear();
	expect((await compare(`&side=input&grant=${outputGrant}`)).status).toBe(403);
	expect((await compare(`&side=output&grant=${inputGrant}`)).status).toBe(403);
	expect((await compare(`&side=output&grant=${grant}`)).status).toBe(403);
	expect((await route(outputGrant)).status).toBe(403);
	expect((await compare("", "HEAD")).status).toBe(403);
	const replacement = { ...intakeIdentity, versionId: "replacement" };
	for (const changed of [
		{ ...linked, startSec: 0.5 },
		withInput({
			structuralProbe: {
				...intake.structuralProbe,
				observedVideoTimeline: null,
			},
		}),
		withInput({
			sourceIdentity: replacement,
			provenance: {
				target: {
					...intake.provenance.target,
					objectVersion: verificationRequestSha256(replacement),
				},
			},
		}),
	]) {
		mocks.findFinding.mockResolvedValueOnce(changed);
		expect((await compare(media)).status).toBe(403);
	}
	tenant.actor = "user:second";
	expect((await compare(media)).status).toBe(403);
	tenant.actor = "user:first";
	vi.setSystemTime(now + 300_000);
	expect((await compare(media)).status).toBe(403);
	expect(mocks.getCredential).not.toHaveBeenCalled();
	expect(mocks.getObject).not.toHaveBeenCalled();
});

it("revalidates both credential scopes before any GET or HEAD range response", async () => {
	mocks.findFinding.mockResolvedValue(linked);
	const { inputGrant, outputGrant } = await (await compare()).json();
	for (const [revoked, side, grant, selected, selectedGrant] of [
		[intakeCredential, "output", outputGrant, "input", inputGrant],
		[credentialId, "input", inputGrant, "output", outputGrant],
	] as const) {
		mocks.getCredential.mockImplementation(async (id) => ({
			organizationId: id === revoked ? credentialId : org,
			provider: aws.provider,
			config: aws.config,
			updatedAt: credentialVersion,
		}));
		expect((await compare()).status).toBe(404);
		for (const method of ["GET", "HEAD"]) {
			const unsatisfied = await request(
				`${comparisonQuery}&side=${selected}&grant=${selectedGrant}`,
				method,
				"bytes=100-",
			);
			expect(unsatisfied.status).toBe(404);
			expect(unsatisfied.headers.get("Content-Range")).toBeNull();
			const response = await compare(`&side=${side}&grant=${grant}`, method);
			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({
				error: "File QC preview unavailable",
			});
		}
	}
	expect(mocks.getObject).not.toHaveBeenCalled();
});

function fullPreview(
	query = "",
	headers: Record<string, string> = { "X-QC-Review": "1" },
) {
	return previewJob(
		new Request(
			`https://example.invalid/api/file-qc/jobs/${jobId}/preview?expectedOrganizationId=${org}${query}`,
			{ headers },
		),
		{ params: Promise.resolve({ id: jobId }) },
	);
}

it("previews a finished FULL report without findings, independently of finding grants", async () => {
	mocks.findJob.mockResolvedValue(output);
	const descriptor = await fullPreview();
	expect(descriptor.status).toBe(200);
	const { grant, range } = await descriptor.json();
	expect(range).toEqual({ startSeconds: 0, endSeconds: 6 });
	expect(grant).toMatch(new RegExp(`^${tenant.payload?.exp}\\.`));
	expect((await route(grant)).status).toBe(403);
	expect(
		(await fullPreview(`&grant=${grant}`, { Range: "bytes=2-7" })).status,
	).toBe(206);
	expect(mocks.findJob).toHaveBeenCalledWith(
		expect.objectContaining({
			where: {
				id: jobId,
				organizationId: org,
				status: "FINISHED",
				mode: "FULL",
			},
		}),
	);
	for (const change of [
		{ mode: "FAST_STRUCTURAL" },
		{ status: "FAILED" },
		{ organizationId: intakeId },
		{ id: intakeId },
	]) {
		mocks.findJob.mockResolvedValue({ ...output, ...change });
		expect((await fullPreview()).status).toBe(404);
	}
	mocks.findJob.mockResolvedValue(linked.qcJob);
	const comparison = await fullPreview(`&compare=${intakeId}`);
	expect(await comparison.json()).toMatchObject({
		range: { startSeconds: 0, endSeconds: 5.5 },
		frameGrid: { num: 1, den: 30, count: 165 },
	});
	tenant.isImpersonating = true;
	expect((await fullPreview()).status).toBe(403);
});

function selectUnversioned(media: Buffer, ext: string, codec: string) {
	const key = `measured.${ext}`;
	const identity = { size: media.length, etag: sourceIdentity.etag };
	const sha256 = createHash("sha256").update(media).digest("hex");
	const measured = {
		...output,
		targetBytes: BigInt(media.length),
		targetSha256: sha256,
		sourceIdentity: identity,
		objectKey: key,
		provenance: {
			target: {
				...output.provenance.target,
				key,
				sha256,
				objectVersion: verificationRequestSha256(identity),
			},
		},
		structuralProbe: {
			container: { formats: [ext], startMs: 0, durationMs: 3000 },
			video: [{ ...video, codec, width: 320, height: 180, durationMs: 3000 }],
			audio: [
				{
					index: 1,
					channels: 2,
					startMs: 0,
					skipAudioAnalysis: false,
					isDolbyE: false,
				},
			],
		},
	};
	mocks.findJob.mockResolvedValue(measured);
	mocks.findFinding.mockResolvedValue({
		...evidence,
		endSec: 2,
		qcJob: measured,
	});
	const headObject = vi.fn().mockResolvedValue(identity);
	mocks.getObject.mockImplementation(async () =>
		Readable.from([media.subarray(0, 11), media.subarray(11)]),
	);
	mocks.createBrowser.mockReturnValue({
		getObject: mocks.getObject,
		dispose: mocks.dispose,
		headObject,
	});
	return headObject;
}

const auditionQuery = "&series=audition&audioStream=1&channel=0&atMs=1500";
const auditionHeaders = { "X-QC-Audition": "1" };

it("refuses unverified bytes, non-explicit preparation, and invalid channel selectors", async () => {
	selectUnversioned(Buffer.alloc(256), "mov", "h264");
	expect((await fullPreview("", {})).status).toBe(404);
	expect((await fullPreview(auditionQuery)).status).toBe(400);
	for (const query of [
		`${auditionQuery}&channel=0`,
		auditionQuery.replace("channel=0", "channel=2"),
		auditionQuery.replace("audioStream=1", "audioStream=0"),
		auditionQuery.replace("atMs=1500", "atMs=3000"),
	]) {
		expect((await fullPreview(query, auditionHeaders)).status).toBe(400);
	}
	expect(mocks.getObject).not.toHaveBeenCalled();
	mocks.getObject.mockImplementation(async () =>
		Readable.from([Buffer.alloc(256, 1)]),
	);
	expect((await fullPreview()).status).toBe(503);
	expect(mocks.getObject).toHaveBeenCalledWith(
		expect.objectContaining({
			expectSize: 256,
			expect: expect.objectContaining({ etag: sourceIdentity.etag }),
		}),
	);
});
const audioRow = (index: number, language: string) => ({
	index,
	language,
	channels: 2,
	startMs: 0,
	skipAudioAnalysis: false,
	isDolbyE: false,
});
const bilingual = {
	...output,
	structuralProbe: {
		...output.structuralProbe,
		audio: [audioRow(1, "eng"), audioRow(2, "jpn")],
	},
};
it("binds finding and full-report audio selections to a single stream, even on pinned AVC", async () => {
	const prepare = vi
		.spyOn(proxies, "prepareReviewProxy")
		.mockResolvedValue(true);
	try {
		mocks.findJob.mockResolvedValue(bilingual);
		mocks.findFinding.mockResolvedValue({
			...evidence,
			qcJob: bilingual,
			streamIndex: 2,
		});
		const descriptor = await request(
			`expectedOrganizationId=${org}`,
			"GET",
			"",
			true,
		);
		expect(await descriptor.json()).toMatchObject({
			proxy: true,
			outputAudio: 2,
		});
		expect(prepare.mock.calls[0]?.[1].video.audioStream).toBe(2);
		expect(
			(
				await request(
					`expectedOrganizationId=${org}&audioStream=1`,
					"GET",
					"",
					true,
				)
			).status,
		).toBe(404);
		expect(prepare).toHaveBeenCalledTimes(1);
		const selected = await (await fullPreview("&audioStream=2")).json();
		expect(selected).toMatchObject({ proxy: true, outputAudio: 2 });
		const original = await (await fullPreview("&audioStream=1")).json();
		expect(original.outputAudio).toBe(1);
		expect(selected.grant).not.toEqual(original.grant);
		expect(
			(await fullPreview(`&audioStream=1&grant=${selected.grant}`)).status,
		).toBe(403);
		expect((await fullPreview("&audioStream=-2")).status).toBe(400);
		expect((await fullPreview("&audioStream=1&audioStream=2")).status).toBe(
			400,
		);
		for (const query of ["", "&audioStream=42"]) {
			expect(await (await fullPreview(query)).json()).toMatchObject({
				outputAudio: null,
			});
		}
		mocks.findJob.mockResolvedValue({
			...bilingual,
			structuralProbe: {
				...bilingual.structuralProbe,
				audio: [audioRow(2, "eng"), audioRow(2, "jpn")],
			},
		});
		expect(await (await fullPreview("&audioStream=2")).json()).toMatchObject({
			outputAudio: null,
		});
	} finally {
		prepare.mockRestore();
	}
});

it("matches comparison audio by unique language across reordered input streams and suppresses ambiguous matches", async () => {
	const prepare = vi
		.spyOn(proxies, "prepareReviewProxy")
		.mockResolvedValue(true);
	try {
		const report = (audio: unknown[]) => ({
			...bilingual,
			referenceQcJob: {
				...intake,
				structuralProbe: { ...intake.structuralProbe, audio },
			},
		});
		const linked = report([audioRow(6, "jpn"), audioRow(7, "eng")]);
		mocks.findJob.mockResolvedValue(linked);
		mocks.findFinding.mockResolvedValue({
			...evidence,
			qcJob: linked,
			streamIndex: 2,
		});
		expect(
			(await request(`${comparisonQuery}&audioStream=1`, "GET", "", true))
				.status,
		).toBe(404);
		expect(prepare).not.toHaveBeenCalled();
		const query = `&compare=${intakeId}&audioStream=2`;
		const selected = await (await fullPreview(query)).json();
		expect(selected).toMatchObject({ inputAudio: 6, outputAudio: 2 });
		expect(prepare.mock.calls.map((c) => c[1].video.audioStream)).toEqual([
			6, 2,
		]);
		const descriptor = await request(comparisonQuery, "GET", "", true);
		expect(await descriptor.json()).toMatchObject({
			inputAudio: 6,
			outputAudio: 2,
		});
		expect(
			(
				await fullPreview(
					`&compare=${intakeId}&audioStream=1&side=input&grant=${selected.inputGrant}`,
				)
			).status,
		).toBe(403);
		for (const audio of [
			[audioRow(6, "jpn"), audioRow(7, "jpn")],
			[audioRow(6, "und")],
			[{ ...audioRow(6, "jpn"), skipAudioAnalysis: true }],
		]) {
			mocks.findJob.mockResolvedValue(report(audio));
			expect(await (await fullPreview(query)).json()).toMatchObject({
				inputAudio: null,
				outputAudio: 2,
			});
		}
	} finally {
		prepare.mockRestore();
	}
});

it("keeps verified private media separate per selected stream and rechecks access before cached reads", async () => {
	const media = Buffer.alloc(128, 13);
	const head = selectUnversioned(media, "mov", "h264");
	const measured = await mocks.findJob();
	mocks.findJob.mockClear();
	mocks.findJob.mockResolvedValue({
		...measured,
		structuralProbe: {
			...measured.structuralProbe,
			audio: bilingual.structuralProbe.audio,
		},
	});
	const render = vi
		.spyOn(rendering, "renderReviewMedia")
		.mockImplementation(async (_source, video, _signal, channel) => {
			const file = await rendering.anonymousReviewFile();
			const data = Buffer.from(
				`track-${video.audioStream}-${channel?.channel ?? "video"}`,
			);
			await file.writeFile(data);
			return { file, size: data.byteLength };
		});
	try {
		for (const index of [1, 2, 1]) {
			const query = `&audioStream=${index}`;
			const response = await fullPreview(query);
			expect(response.status).toBe(200);
			const { grant } = await response.json();
			const bytes = await fullPreview(`${query}&grant=${grant}`, {
				Range: "bytes=0-",
			});
			expect(bytes.status).toBe(206);
			expect(await bytes.text()).toBe(`track-${index}-video`);
			expect(bytes.headers.get("Cache-Control")).toBe("private, no-store");
		}
		const audition = await fullPreview(auditionQuery, auditionHeaders);
		expect(audition.headers.get("Content-Type")).toBe("audio/wav");
		expect(await audition.text()).toBe("track-1-0");
		expect(render).toHaveBeenCalledTimes(3);
		expect(mocks.getObject).toHaveBeenCalledTimes(2);
		const { grant } = await (await fullPreview("&audioStream=1")).json();
		head.mockResolvedValue({ size: 1, etag: "new version" });
		expect(
			(
				await fullPreview(`&audioStream=1&grant=${grant}`, {
					Range: "bytes=0-",
				})
			).status,
		).toBe(409);
		tenant.actor = "user:second";
		expect(
			(
				await fullPreview(`&audioStream=1&grant=${grant}`, {
					Range: "bytes=0-",
				})
			).status,
		).toBe(403);
	} finally {
		render.mockRestore();
	}
});
