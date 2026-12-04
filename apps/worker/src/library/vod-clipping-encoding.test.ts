import assert from "node:assert/strict";
import {
	STANDALONE_VOD_ANALYSIS_REQUEST_KEY,
	type VodClipAnalysis,
} from "@bitovp/core";
import { expect, it, vi } from "vitest";
import { createVodClippingSweep, type VodClipProvider } from "./vod-clipping";

vi.mock("@bitovp/db", () => ({ resolveVodClipCapturedInput: vi.fn() }));

const id = (number: number) =>
	`1a000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const pending = {
	kind: "ENCODING" as const,
	encodingJobId: id(1),
	accountId: id(2),
	scopeVersion: id(3),
	renderSource: false,
	source: {
		kind: "S3" as const,
		credentialId: id(4),
		bucket: "vod-input",
		key: "series/episode.mp4",
		inputKey: "source",
	},
	destination: {
		kind: "GCS_SERVICE_ACCOUNT" as const,
		credentialId: id(5),
		bucket: "vod-output",
		prefix: "reports",
		outputKey: "delivery",
	},
};
const resolved = {
	...pending,
	source: { ...pending.source, id: id(6) },
	destination: { ...pending.destination, id: id(7) },
};
const operationId = id(8);
const path = `reports/analyses/${operationId}`;
const metadataKey = `${path}/analysis/asset-description.json`;
const metadataIdentity = { size: 300, etag: "json-receipt" };
const renderSourceKey = `${path}/source/source.mp4`;
const renderSourceIdentity = { size: 6000, etag: "source-receipt" };
const providerAnalysis = {
	analysisId: "analysis",
	encodingId: "analysis-encoding",
	origin: "STANDALONE" as const,
	name: `Library analysis ${operationId}`,
	inputId: resolved.source.id,
	inputPath: `/${pending.source.key}`,
	assetDescriptionOutputs: [
		{ outputId: resolved.destination.id, outputPath: `/${path}/analysis/` },
	],
	videoOutputs: [
		{ outputId: resolved.destination.id, outputPath: `/${path}/video/` },
	],
};

function fixture({ renderSource = false } = {}) {
	const resourceAccount = {
		id: pending.accountId,
		version: pending.scopeVersion,
	};
	const providerEncodingId = id(9);
	const job = {
		id: pending.encodingJobId,
		organizationId: id(10),
		status: "RUNNING",
		cancelRequested: false,
		remoteStopRequestedAt: null,
		bitmovinAccountId: pending.accountId,
		stepLog: [
			{
				step: "input:source",
				kind: "CREATE_INPUT_S3",
				payload: {
					credentialId: pending.source.credentialId,
					bucketName: pending.source.bucket,
				},
				refs: {},
				status: "DONE",
				resourceId: resolved.source.id,
				resourceAccount: { ...resourceAccount },
			},
			{
				step: "output:delivery",
				kind: "CREATE_OUTPUT_GCS_SERVICE_ACCOUNT",
				payload: {
					credentialId: pending.destination.credentialId,
					bucketName: pending.destination.bucket,
				},
				refs: {},
				status: "DONE",
				resourceId: resolved.destination.id,
				resourceAccount,
			},
			{
				step: "encoding",
				kind: "CREATE_ENCODING",
				payload: {},
				refs: {},
				status: "DONE",
				resourceId: providerEncodingId,
				resourceAccount,
			},
			{
				step: "start:encoding",
				kind: "START_ENCODING",
				payload: {},
				refs: { encodingId: "encoding" },
				status: "DONE",
				response: { started: true },
			},
		],
	};
	const row = {
		id: operationId,
		organizationId: job.organizationId,
		encodingJobId: job.id,
		contentId: null,
		contentRevisionId: null,
		analysisTaskId: null as string | null,
		outputCredentialId: pending.destination.credentialId,
		kind: "ANALYSIS",
		state: "WAITING_FOR_ENCODING",
		requestKey: STANDALONE_VOD_ANALYSIS_REQUEST_KEY,
		binding: { ...pending, renderSource },
		createdAt: new Date("2026-12-03T01:00:00Z"),
		providerId: null as string | null,
		providerEncodingId: null as string | null,
		preparedSource: null,
		analysisMetadata: null,
		prompt: null as string | null,
		subtitles: null as boolean | null,
	};
	const rows = [row];
	const provider = {
		analysis: vi.fn(
			async (): Promise<VodClipAnalysis> => ({
				...providerAnalysis,
				status: "CREATED",
			}),
		),
		analyses: vi.fn(async () => ({
			items: [] as VodClipAnalysis[],
			totalCount: 0,
		})),
		createAnalysis: vi.fn(async (_body: unknown): Promise<VodClipAnalysis> => {
			expect(row.state).toBe("CREATING");
			return { ...providerAnalysis, status: "CREATED" };
		}),
		startAnalysis: vi.fn(async (): Promise<VodClipAnalysis> => {
			expect(row.state).toBe("STARTING");
			return { ...providerAnalysis, status: "RUNNING" };
		}),
		createClipJob: vi.fn(async () => {
			expect(rows.find((row) => row.kind === "CLIP")?.state).toBe("CREATING");
			return { clippingJobId: "clip-job" };
		}),
		readBucket: vi.fn(async (type: string) =>
			type === "inputs" ? pending.source.bucket : pending.destination.bucket,
		),
	};
	const headObject = vi.fn(async ({ key }: { key: string }) => {
		if (key === metadataKey) return metadataIdentity;
		if (key === renderSourceKey) return renderSourceIdentity;
		throw new Error("unexpected artifact");
	});
	const prisma = {
		encodingJob: { findUnique: vi.fn(async () => job) },
		vodClipOperation: {
			findMany: vi.fn(
				async ({ where }: { where: { state: { in: string[] } } }) =>
					rows
						.filter((row) => where.state.in.includes(row.state))
						.map((row) => ({ ...row })),
			),
			findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
				rows.find((row) => where.id === row.id),
			),
			updateMany: vi.fn(
				async ({ where, data }: { where: { id: string }; data: object }) => {
					const current = rows.find((row) => where.id === row.id);
					if (!current) return { count: 0 };
					Object.assign(current, data);
					return { count: 1 };
				},
			),
		},
	};
	const run = createVodClippingSweep({
		prisma: prisma as never,
		providerFor: async () => provider as unknown as VodClipProvider,
		browserFor: async () => ({ headObject }) as never,
		organizationId: job.organizationId,
		captureGatewayOrigin: null,
		now: () => row.createdAt,
	});
	return { row, rows, job, run, provider, headObject };
}

it("starts independent analysis during an encoding only after the durable start witness", async () => {
	const f = fixture();
	const start = f.job.stepLog[3];
	assert(start);
	start.status = "RUNNING";
	await f.run();
	expect(f.row.state).toBe("WAITING_FOR_ENCODING");
	expect(f.provider.createAnalysis).not.toHaveBeenCalled();

	start.status = "DONE";
	await f.run();
	expect(f.row.state).toBe("QUEUED");
	await f.run();
	expect(f.provider.createAnalysis).toHaveBeenCalledOnce();
	const sent = f.provider.createAnalysis.mock.calls[0]?.[0];
	expect(sent).toMatchObject({
		input: { inputId: resolved.source.id, inputPath: pending.source.key },
		assetDescription: {
			filename: "asset-description.json",
			outputs: [
				{ outputId: resolved.destination.id, outputPath: `${path}/analysis/` },
			],
		},
	});
	expect(sent).not.toHaveProperty("renderSource");
	expect(f.row.state).toBe("START_PENDING");
	await f.run();
	expect(f.provider.startAnalysis).toHaveBeenCalledExactlyOnceWith("analysis");
	expect(f.row.state).toBe("RUNNING");
	expect(f.job.status).toBe("RUNNING");
});

it("rejects a provider input receipt from the wrong scope", async () => {
	const f = fixture();
	const account = f.job.stepLog[0]?.resourceAccount;
	assert(account);
	account.version = id(20);
	await f.run();
	expect(f.row.state).toBe("FAILED");
	expect(f.provider.createAnalysis).not.toHaveBeenCalled();
});

it("keeps the requested analysis through a retryable error before encoding starts", async () => {
	const f = fixture();
	const start = f.job.stepLog[3];
	assert(start);
	f.job.status = "ERROR";
	start.status = "FAILED";
	await f.run();
	expect(f.row.state).toBe("WAITING_FOR_ENCODING");
	expect(f.provider.createAnalysis).not.toHaveBeenCalled();
	f.job.status = "RUNNING";
	start.status = "DONE";
	await f.run();
	await f.run();
	expect(f.provider.createAnalysis).toHaveBeenCalledOnce();
});

it("blocks an unconfirmed start and an explicitly cancelled encoding", async () => {
	const unconfirmed = fixture();
	const start = unconfirmed.job.stepLog[3];
	assert(start);
	start.response = { started: false };
	await unconfirmed.run();
	expect(unconfirmed.row.state).toBe("FAILED");
	expect(unconfirmed.provider.createAnalysis).not.toHaveBeenCalled();

	const canceled = fixture();
	canceled.job.cancelRequested = true;
	await canceled.run();
	expect(canceled.row.state).toBe("FAILED");
	expect(canceled.provider.createAnalysis).not.toHaveBeenCalled();
});

it("adopts an unconfirmed analysis only from the exact output without creating again", async () => {
	const f = fixture();
	f.provider.createAnalysis.mockRejectedValueOnce(new Error("Response lost"));
	await f.run();
	await f.run();
	expect(f.row.state).toBe("CREATING");
	f.provider.analyses.mockResolvedValueOnce({
		items: [
			{ ...providerAnalysis, status: "CREATED", assetDescriptionOutputs: [] },
		],
		totalCount: 1,
	});
	await f.run();
	expect(f.row.state).toBe("CREATING");
	f.provider.analyses.mockResolvedValueOnce({
		items: [{ ...providerAnalysis, status: "CREATED" }],
		totalCount: 1,
	});
	await f.run();
	expect(f.row.state).toBe("START_PENDING");
	expect(f.provider.createAnalysis).toHaveBeenCalledOnce();
	expect(f.provider.startAnalysis).not.toHaveBeenCalled();
});

it("checks the direct input before starting after create", async () => {
	const f = fixture();
	await f.run();
	await f.run();
	const input = f.job.stepLog[0];
	assert(input);
	input.resourceId = id(21);
	await f.run();
	expect(f.row.state).toBe("FAILED");
	expect(f.provider.startAnalysis).not.toHaveBeenCalled();
});

it("polls instead of repeating an unconfirmed analysis start", async () => {
	const f = fixture();
	await f.run();
	await f.run();
	f.provider.startAnalysis.mockRejectedValueOnce(new Error("Response lost"));
	await f.run();
	expect(f.row.state).toBe("STARTING");
	await f.run();
	expect(f.provider.startAnalysis).toHaveBeenCalledOnce();
	expect(f.row.state).toBe("STARTING");
	f.provider.analysis.mockResolvedValueOnce({
		...providerAnalysis,
		status: "RUNNING",
	});
	await f.run();
	expect(f.row.state).toBe("RUNNING");
});

it("waits for the metadata object's identity before completing analysis without a render source", async () => {
	const f = fixture();
	await f.run();
	await f.run();
	await f.run();
	f.provider.analysis.mockResolvedValue({
		...providerAnalysis,
		status: "FINISHED",
		assetDescriptionReady: true,
	});
	f.headObject.mockRejectedValueOnce(new Error("Not found"));
	await f.run();
	expect(f.row.state).toBe("RUNNING");
	expect(f.row.analysisMetadata).toBeNull();
	await f.run();
	expect(f.headObject).toHaveBeenCalledWith({
		bucket: pending.destination.bucket,
		key: metadataKey,
	});
	expect(f.row.analysisMetadata).toEqual({
		key: metadataKey,
		identity: metadataIdentity,
	});
	expect(f.row.state).toBe("FINISHED");
});

it.each([
	false,
	true,
])("queues a paired clip only after the same job's analysis has a render source (main stopped: %s)", async (stopped) => {
	const f = fixture({ renderSource: true });
	const clip = {
		...f.row,
		id: id(24),
		analysisTaskId: f.row.id,
		kind: "CLIP",
		state: "WAITING_FOR_ANALYSIS",
		prompt: "Clip the highlights",
		subtitles: false,
	};
	f.rows.push(clip);
	const analysis = {
		...providerAnalysis,
		renderSource: {
			outputId: resolved.destination.id,
			outputPath: `/${path}/source/`,
		},
	};
	f.provider.createAnalysis.mockResolvedValueOnce({
		...analysis,
		status: "CREATED",
	});
	f.provider.analysis.mockResolvedValueOnce({ ...analysis, status: "CREATED" });
	f.provider.startAnalysis.mockResolvedValueOnce({
		...analysis,
		status: "RUNNING",
	});
	await f.run();
	await f.run();
	await f.run();
	expect(clip.state).toBe("WAITING_FOR_ANALYSIS");
	expect(f.provider.createClipJob).not.toHaveBeenCalled();
	f.provider.analysis.mockResolvedValueOnce({
		...analysis,
		status: "FINISHED",
		assetDescriptionReady: true,
		renderSourceFilePath: `/${renderSourceKey}`,
	});
	await f.run();
	expect(f.row.state).toBe("READY");
	expect(clip.state).toBe("QUEUED");
	f.job.cancelRequested = stopped;
	await f.run();
	if (stopped) {
		expect(f.provider.createClipJob).not.toHaveBeenCalled();
		expect(clip.state).toBe("FAILED");
		return;
	}
	expect(f.provider.createClipJob).toHaveBeenCalledExactlyOnceWith(
		"analysis",
		expect.objectContaining({ prompt: clip.prompt }),
	);
	expect(clip.state).toBe("RUNNING");
});
