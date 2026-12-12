import { Readable } from "node:stream";
import { verificationRequestSha256 } from "@bitovp/core";
import { parseFileQcProfileSnapshot } from "@bitovp/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getServerContext: vi.fn(),
	findFinding: vi.fn(),
	resolveBrowser: vi.fn(),
	getObject: vi.fn(),
	dispose: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: mocks.getServerContext,
}));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: async () => null,
}));
vi.mock("@/lib/server/storage", () => ({
	fileQcBrowserForCredentialId: mocks.resolveBrowser,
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
	}));
	mocks.findFinding.mockResolvedValue(evidence);
	mocks.getObject.mockImplementation(async () =>
		Readable.from([Buffer.from("pinned")]),
	);
	mocks.resolveBrowser.mockResolvedValue({
		namespaceId: "s3:aws",
		browser: { getObject: mocks.getObject, dispose: mocks.dispose },
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

it("issues a private grant for the stored finding and reads only the exact recorded version", async () => {
	const descriptor = await route();
	expect(descriptor.status).toBe(200);
	expect(descriptor.headers.get("Cache-Control")).toBe("private, no-store");
	const { grant, range } = await descriptor.json();
	expect(range).toEqual({ startSeconds: 1, endSeconds: 4 });
	expect(mocks.resolveBrowser).not.toHaveBeenCalled();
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
		bucket: "fixture-media",
		key: "fixture.mp4",
		expect: sourceIdentity,
		range: { start: 2, end: 7 },
	});
	expect(mocks.dispose).toHaveBeenCalledTimes(1);
});

it("rejects replay by another viewer, tenant, session and expired grants before opening storage", async () => {
	const { grant } = await (await route()).json();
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
	expect(mocks.resolveBrowser).not.toHaveBeenCalled();
});

it("withholds impersonated, replaced and unversioned sources and stops a credential namespace change", async () => {
	const { grant } = await (await route()).json();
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
	mocks.findFinding.mockResolvedValue({
		...evidence,
		qcJob: {
			...evidence.qcJob,
			sourceIdentity: { size: 32, etag: sourceIdentity.etag },
		},
	});
	expect((await route()).status).toBe(404);
	expect(mocks.resolveBrowser).not.toHaveBeenCalled();
	mocks.findFinding.mockResolvedValue(evidence);
	mocks.resolveBrowser.mockResolvedValue({
		namespaceId: "https://storage.example.invalid",
		browser: { getObject: mocks.getObject, dispose: mocks.dispose },
	});
	expect((await route(grant)).status).toBe(409);
	expect(mocks.getObject).not.toHaveBeenCalled();
	expect(mocks.dispose).toHaveBeenCalledTimes(1);
});
