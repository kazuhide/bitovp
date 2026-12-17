import { FileQcInvalidRequest, FileQcRequestConflict } from "@bitovp/db";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const tenantClient = () => ({
		credential: { findUnique: vi.fn() },
		fileQcJob: { findUnique: vi.fn() },
		remediationJob: { findUnique: vi.fn(), findMany: vi.fn() },
	});
	return {
		context: vi.fn(),
		featureGate: vi.fn(),
		create: vi.fn(),
		cancel: vi.fn(),
		prisma: tenantClient(),
		otherPrisma: tenantClient(),
	};
});

vi.mock("@/lib/server/context", () => ({ getServerContext: mocks.context }));
vi.mock("@/lib/server/feature-flags", () => ({
	requireQcVmafEnabled: mocks.featureGate,
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	createRemediationJob: mocks.create,
	requestRemediationCancellation: mocks.cancel,
}));

import { POST as cancel } from "./[remediationId]/cancel/route";
import { GET as history, POST as start } from "./route";

const organizationId = "ab000000-0000-4000-8000-000000000001";
const otherOrganizationId = "ab000000-0000-4000-8000-000000000002";
const sourceId = "ac000000-0000-4000-8000-000000000003";
const otherSourceId = "ac000000-0000-4000-8000-000000000004";
const credentialId = "ad000000-0000-4000-8000-000000000005";
const requestId = "ae000000-0000-4000-8000-000000000006";
const remediationId = "af000000-0000-4000-8000-000000000007";
const outputQcJobId = "af000000-0000-4000-8000-000000000008";
const source = {
	credentialId,
	bucket: "fixture-protected-media",
	namespaceId: "s3:aws",
};
const retainedSource = {
	...source,
	activeCredentialId: null,
	credential: null,
};
const input = { requestId, recipe: { kind: "LOUDNESS_2PASS_NORMALIZE" } };

function context({
	other = false,
	role = "OPERATOR",
	isImpersonating = false,
} = {}) {
	return {
		prisma: other ? mocks.otherPrisma : mocks.prisma,
		tenant: {
			organizationId: other ? otherOrganizationId : organizationId,
			role,
			isImpersonating,
		},
	};
}

function request(id = sourceId, method = "GET", body?: unknown, suffix = "") {
	return new Request(
		`http://test/api/file-qc/jobs/${id}/remediations${suffix}`,
		{
			method,
			body: body === undefined ? undefined : JSON.stringify(body),
		},
	);
}

const jobParams = (id = sourceId) => ({ params: Promise.resolve({ id }) });
const cancelJob = (id = sourceId) =>
	cancel(request(id, "POST", undefined, `/${remediationId}/cancel`), {
		params: Promise.resolve({ id, remediationId }),
	});
const startJob = (body: unknown = input, id = sourceId) =>
	start(request(id, "POST", body), jobParams(id));
const readHistory = (id = sourceId) => history(request(id), jobParams(id));

beforeEach(() => {
	vi.resetAllMocks();
	mocks.context.mockResolvedValue(context());
	mocks.featureGate.mockResolvedValue(null);
	mocks.prisma.fileQcJob.findUnique.mockResolvedValue(retainedSource);
	mocks.otherPrisma.fileQcJob.findUnique.mockResolvedValue(null);
	mocks.prisma.credential.findUnique.mockResolvedValue({ provider: "AWS_S3" });
	mocks.otherPrisma.credential.findUnique.mockResolvedValue({
		provider: "AWS_S3",
	});
	mocks.prisma.remediationJob.findMany.mockResolvedValue([]);
	mocks.otherPrisma.remediationJob.findMany.mockResolvedValue([]);
	mocks.prisma.remediationJob.findUnique.mockImplementation(
		async ({ where }) =>
			where.id === remediationId && where.sourceQcJobId === sourceId
				? { id: remediationId }
				: null,
	);
	mocks.otherPrisma.remediationJob.findUnique.mockResolvedValue(null);
	mocks.create.mockImplementation(async (_client, job) => ({
		id: job.id,
		status: "PENDING",
		outputQcJobId: null,
		dstKey: job.destination.key,
		leaseToken: "private-lease-token",
	}));
});

it("uses a retained report's live native S3 credential and reuses the destination on replay", async () => {
	const first = await startJob();
	const replay = await startJob();
	expect(first.status).toBe(202);
	expect(replay.status).toBe(202);
	expect(first.headers.get("cache-control")).toBe("no-store");
	const receipt = await first.json();
	expect(receipt.id).toMatch(
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/u,
	);
	expect(receipt).toEqual({
		id: receipt.id,
		status: "PENDING",
		outputQcJobId: null,
	});
	expect(await replay.json()).toEqual(receipt);
	expect(mocks.prisma.fileQcJob.findUnique).toHaveBeenCalledWith({
		where: { id: sourceId },
		select: {
			credentialId: true,
			namespaceId: true,
			bucket: true,
		},
	});
	expect(mocks.prisma.credential.findUnique).toHaveBeenCalledTimes(2);
	expect(mocks.prisma.credential.findUnique).toHaveBeenCalledWith({
		where: { id: credentialId, organizationId },
		select: { provider: true },
	});
	const admission = {
		id: receipt.id,
		sourceQcJobId: sourceId,
		recipes: [
			{
				kind: "LOUDNESS_2PASS_NORMALIZE",
				targetLufs: -24,
				truePeakDbtp: -2,
				targetLra: 7,
			},
		],
		destination: {
			credentialId,
			namespaceId: source.namespaceId,
			bucket: source.bucket,
			key: `bitovp-file-qc-remediation/${receipt.id}/output.mov`,
		},
		maxAttempts: 3,
	};
	expect(mocks.create).toHaveBeenNthCalledWith(1, mocks.prisma, admission);
	expect(mocks.create).toHaveBeenNthCalledWith(2, mocks.prisma, admission);
});

it("deduplicates UUID spellings for the same source and request identity", async () => {
	const original = await startJob();
	const alternative = await startJob(
		{ ...input, requestId: requestId.toUpperCase() },
		sourceId.toUpperCase(),
	);
	expect(original.status).toBe(202);
	expect(alternative.status).toBe(202);
	expect(await alternative.json()).toEqual(await original.json());
	expect(mocks.create.mock.calls[1]?.[1].destination).toEqual(
		mocks.create.mock.calls[0]?.[1].destination,
	);
});

it("separates request identities by source and authenticated tenant", async () => {
	const first = await (await startJob()).json();
	const differentSource = await (await startJob(input, otherSourceId)).json();
	expect(differentSource.id).not.toBe(first.id);

	mocks.context.mockResolvedValue(context({ other: true }));
	mocks.otherPrisma.fileQcJob.findUnique.mockResolvedValue(retainedSource);
	const sameRefInOtherTenant = await (await startJob()).json();
	expect(sameRefInOtherTenant.id).not.toBe(first.id);
	expect(
		mocks.otherPrisma.credential.findUnique,
	).toHaveBeenCalledExactlyOnceWith({
		where: { id: credentialId, organizationId: otherOrganizationId },
		select: { provider: true },
	});
	expect(mocks.create).toHaveBeenLastCalledWith(
		mocks.otherPrisma,
		expect.objectContaining({
			sourceQcJobId: sourceId,
			destination: expect.objectContaining({
				key: `bitovp-file-qc-remediation/${sameRefInOtherTenant.id}/output.mov`,
			}),
		}),
	);
});

it("allows viewers to read a bounded and explicitly projected history without allowing mutations", async () => {
	mocks.context.mockResolvedValue(context({ role: "VIEWER" }));
	const row = {
		id: remediationId,
		status: "VERIFYING",
		outputQcJobId,
		dstKey: `bitovp-file-qc-remediation/${remediationId}/output.mov`,
		createdAt: new Date("2026-12-10T05:00:00Z"),
		finishedAt: null,
		error: null,
	};
	mocks.prisma.remediationJob.findMany.mockResolvedValue([row]);
	const response = await readHistory();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		jobs: [{ ...row, createdAt: row.createdAt.toISOString() }],
	});
	expect(mocks.prisma.remediationJob.findMany).toHaveBeenCalledExactlyOnceWith({
		where: { sourceQcJobId: sourceId },
		select: {
			id: true,
			status: true,
			dstKey: true,
			outputQcJobId: true,
			dstCredentialId: true,
			dstNamespaceId: true,
			dstBucket: true,
			dstSha256: true,
			outputQcJob: {
				select: {
					organizationId: true,
					id: true,
					triggerKey: true,
					direction: true,
					status: true,
					verdict: true,
					credentialId: true,
					namespaceId: true,
					bucket: true,
					objectKey: true,
					targetSha256: true,
					signalSummary: true,
					_count: { select: { findings: true } },
				},
			},
			createdAt: true,
			finishedAt: true,
			error: true,
		},
		orderBy: { createdAt: "desc" },
		take: 50,
	});
	expect((await startJob()).status).toBe(403);
	expect((await cancelJob()).status).toBe(403);
	expect(mocks.prisma.fileQcJob.findUnique).not.toHaveBeenCalled();
	expect(mocks.prisma.remediationJob.findUnique).not.toHaveBeenCalled();
	expect(mocks.create).not.toHaveBeenCalled();
	expect(mocks.cancel).not.toHaveBeenCalled();
});

it("keeps foreign report reads, submissions, and cancellations scoped to the authenticated tenant client", async () => {
	mocks.context.mockResolvedValue(context({ other: true }));
	const response = await readHistory();
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ jobs: [] });
	expect((await startJob()).status).toBe(404);
	expect((await cancelJob()).status).toBe(404);
	expect(mocks.otherPrisma.remediationJob.findMany).toHaveBeenCalledWith(
		expect.objectContaining({ where: { sourceQcJobId: sourceId } }),
	);
	expect(mocks.otherPrisma.fileQcJob.findUnique).toHaveBeenCalledWith(
		expect.objectContaining({ where: { id: sourceId } }),
	);
	expect(mocks.otherPrisma.credential.findUnique).not.toHaveBeenCalled();
	expect(mocks.otherPrisma.remediationJob.findUnique).toHaveBeenCalledWith({
		where: { id: remediationId, sourceQcJobId: sourceId },
		select: { id: true },
	});
	expect(mocks.prisma.fileQcJob.findUnique).not.toHaveBeenCalled();
	expect(mocks.prisma.remediationJob.findUnique).not.toHaveBeenCalled();
	expect(mocks.create).not.toHaveBeenCalled();
	expect(mocks.cancel).not.toHaveBeenCalled();
});

it.each([
	"AWS_S3_ROLE_BASED",
	"GENERIC_S3",
	"GCS_SERVICE_ACCOUNT",
])("refuses to queue a protected upload with %s credentials", async (provider) => {
	mocks.prisma.credential.findUnique.mockResolvedValue({ provider });
	const response = await startJob();
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({
		error: "This credential cannot create a protected remediation output",
	});
	expect(mocks.create).not.toHaveBeenCalled();
});

it("refuses remediation when the retained report's credential has been deleted", async () => {
	mocks.prisma.credential.findUnique.mockResolvedValue(null);
	const response = await startJob();
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({
		error: "This credential cannot create a protected remediation output",
	});
	expect(mocks.create).not.toHaveBeenCalled();
});

it.each([
	"RemediationJob_activeSrcCredentialId_tenant_fkey",
	"RemediationJob_activeDstCredentialId_tenant_fkey (index)",
])("rejects a credential deleted between lookup and queue admission (%s)", async (field_name) => {
	mocks.create.mockRejectedValueOnce({ code: "P2003", meta: { field_name } });
	const response = await startJob();
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({
		error: "This credential cannot create a protected remediation output",
	});
	expect(mocks.prisma.credential.findUnique).toHaveBeenCalledOnce();
	expect(mocks.create).toHaveBeenCalledOnce();
});

it("rejects caller-specified storage paths, invalid recipes and invalid route IDs before admission", async () => {
	const forged = {
		...input,
		destination: { ...source, key: "original.mov" },
	};
	expect((await startJob(forged)).status).toBe(400);
	expect(
		(
			await startJob({
				...input,
				recipe: { kind: "PILLARBOX_SCALE_PAD", width: 1919, height: 1080 },
			})
		).status,
	).toBe(400);
	expect((await startJob(input, "invalid")).status).toBe(400);
	expect((await readHistory("invalid")).status).toBe(400);
	expect((await cancelJob("invalid")).status).toBe(400);
	expect(mocks.prisma.fileQcJob.findUnique).not.toHaveBeenCalled();
	expect(mocks.prisma.remediationJob.findMany).not.toHaveBeenCalled();
	expect(mocks.prisma.remediationJob.findUnique).not.toHaveBeenCalled();
	expect(mocks.create).not.toHaveBeenCalled();
	expect(mocks.cancel).not.toHaveBeenCalled();
});

it("maps admission conflicts and unsealed source evidence to public 409 responses", async () => {
	mocks.create
		.mockRejectedValueOnce(
			new FileQcRequestConflict("private collision detail"),
		)
		.mockRejectedValueOnce(new FileQcInvalidRequest("private evidence detail"));
	const conflict = await startJob();
	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toEqual({
		error: "The remediation request conflicts with an existing request",
	});
	const sourceNotReady = await startJob();
	expect(sourceNotReady.status).toBe(409);
	expect(await sourceNotReady.json()).toEqual({
		error: "The source QC report is not ready for remediation",
	});
});

it("binds cancellation to the source job and returns the actual status from the tenant DB helper", async () => {
	expect((await cancelJob(otherSourceId)).status).toBe(404);
	expect(mocks.cancel).not.toHaveBeenCalled();
	mocks.cancel.mockResolvedValue({
		id: remediationId,
		status: "VERIFYING",
		cancelRequestedAt: new Date(),
	});
	const response = await cancelJob();
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(await response.json()).toEqual({
		id: remediationId,
		status: "VERIFYING",
	});
	expect(mocks.prisma.remediationJob.findUnique).toHaveBeenLastCalledWith({
		where: { id: remediationId, sourceQcJobId: sourceId },
		select: { id: true },
	});
	expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(
		mocks.prisma,
		remediationId,
	);
});

function measuredRemediation() {
	const outputQcJob = {
		organizationId,
		id: outputQcJobId,
		triggerKey: `remediation-validation:${remediationId}`,
		direction: "OUTPUT",
		status: "FINISHED",
		verdict: "FAIL",
		credentialId,
		namespaceId: source.namespaceId,
		bucket: source.bucket,
		objectKey: "output.mov",
		targetSha256: "e".repeat(64),
		signalSummary: {
			audio: [
				{ track: { stream: 1 }, loudness: { integratedCentiLufs: -2400 } },
			],
			privateData: true,
		},
		_count: { findings: 3 },
	};
	const job = {
		id: remediationId,
		status: "ERROR",
		outputQcJobId,
		dstCredentialId: credentialId,
		dstBucket: source.bucket,
		dstKey: "output.mov",
		dstNamespaceId: source.namespaceId,
		dstSha256: "e".repeat(64),
	};
	return { job, outputQcJob };
}

it.each([
	"VERIFYING",
	"CANCELED",
	"ERROR",
	"FINISHED",
])("only releases a matching QC pass after remediation finishes (%s)", async (status) => {
	const { job, outputQcJob } = measuredRemediation();
	mocks.prisma.remediationJob.findMany.mockResolvedValue([
		{
			...job,
			status,
			outputQcJob: { ...outputQcJob, verdict: "PASS", _count: { findings: 0 } },
		},
	]);
	const { jobs } = await (await readHistory()).json();
	expect(jobs[0]).toMatchObject({ status, outputQcJobId });
	if (status === "FINISHED") {
		expect(jobs[0].verification).toEqual({
			verdict: "PASS",
			findings: 0,
			loudness: [{ stream: 1, centiLufs: -2400 }],
		});
	} else expect(jobs[0]).not.toHaveProperty("verification");
});

it("returns only verified output measurements, suppressing mismatched and foreign reports", async () => {
	const { job, outputQcJob } = measuredRemediation();
	mocks.prisma.remediationJob.findMany.mockResolvedValue(
		[
			{},
			{ organizationId: otherOrganizationId },
			{ targetSha256: "f".repeat(64) },
			{ objectKey: "other.mov" },
		].map((change) => ({ ...job, outputQcJob: { ...outputQcJob, ...change } })),
	);
	const response = await readHistory();
	const { jobs } = await response.json();
	expect(jobs[0]).toEqual({
		id: remediationId,
		status: "ERROR",
		dstKey: "output.mov",
		outputQcJobId,
		verification: {
			verdict: "FAIL",
			findings: 3,
			loudness: [{ stream: 1, centiLufs: -2400 }],
		},
	});
	for (const other of jobs.slice(1)) expect(other.verification).toBeUndefined();
});

it("CPU-only rejects the four GPU recipes and keeps loudness repair available", async ({
	onTestFinished,
}) => {
	vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	for (const recipe of [
		{ kind: "HARD_TELECINE" },
		{ kind: "INVERSE_TELECINE", order: "tff" },
		{ kind: "PILLARBOX_SCALE_PAD", width: 1920, height: 1080 },
		{ kind: "NORMALIZE_INTERMEDIATE_CODEC", codec: "H264_INTRA_8BIT" },
	]) {
		const res = await startJob({ requestId, recipe });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "LOCAL_GPU_DISABLED" },
		});
	}
	expect(mocks.create).not.toHaveBeenCalled();
	expect((await startJob()).status).toBe(202);
});
