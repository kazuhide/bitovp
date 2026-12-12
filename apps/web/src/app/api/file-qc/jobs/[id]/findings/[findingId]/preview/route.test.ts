import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { verificationRequestSha256 } from "@bitovp/core";
import { parseFileQcProfileSnapshot } from "@bitovp/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getServerContext: vi.fn(),
	findFinding: vi.fn(),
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
const route = (grant?: string, requestOrg = org) => {
	const url = new URL(
		`https://example.invalid/api/file-qc/jobs/${jobId}/findings/${findingId}/preview`,
	);
	url.searchParams.set("expectedOrganizationId", requestOrg);
	if (grant !== undefined) url.searchParams.set("grant", grant);
	return GET(
		new Request(url, { headers: grant ? { Range: "bytes=2-7" } : {} }),
		{
			params: Promise.resolve({ id: jobId, findingId }),
		},
	);
};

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
		prisma: { fileQcFinding: { findFirst: mocks.findFinding } },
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
				qcJob: { organizationId: org, status: "FINISHED" },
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
