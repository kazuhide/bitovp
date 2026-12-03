import { inputCaptureContentPath } from "@bitovp/core";
import { describe, expect, it, vi } from "vitest";
import {
	attemptVodClipCreate,
	createVodClippingSweep,
	reconcileVodClipTask,
	type VodClipProvider,
} from "./vod-clipping";

const binding = {
	accountId: "aa000000-0000-4000-8000-000000000000",
	scopeVersion: "bb000000-0000-4000-8000-000000000000",
	contentRevisionId: "cc000000-0000-4000-8000-000000000000",
	source: {
		id: "dd000000-0000-4000-8000-000000000000",
		receiptId: "ff000000-0000-4000-8000-000000000000",
		proofHash: "0".repeat(64),
		gatewayOrigin: "https://capture.example.test",
	},
	destination: {
		id: "output-id",
		prefix: "clips",
		bucket: "out-bucket",
		kind: "S3" as const,
		credentialId: "ee000000-0000-4000-8000-000000000000",
	},
};

describe("VOD clipping request journal", () => {
	it("records intent before dispatch and stops after an ambiguous send", async () => {
		const events: string[] = [];
		const dispatch = vi.fn(async () => {
			events.push("post");
			throw new Error("network failure");
		});
		const save = vi.fn(async (data: { state?: string }) => {
			if (data.state) events.push(data.state);
		});
		await expect(attemptVodClipCreate(save, dispatch)).rejects.toThrow();
		expect(events).toEqual(["CREATING", "post"]);
	});

	it("does not adopt a job with a matching prompt but the wrong unique output prefix", async () => {
		const provider = {
			clipJobs: vi.fn(async () => ({
				totalCount: 1,
				items: [
					{
						clippingJobId: "other-job",
						analysisId: "same-analysis",
						mode: "PROMPTED_CLIPS",
						prompt: "test",
						subtitles: false,
						outputs: [
							{ outputId: "output-id", outputPath: "clips/other-job/" },
						],
						status: "FINISHED",
					},
				],
			})),
		} as unknown as VodClipProvider;
		const result = await reconcileVodClipTask(
			provider,
			{ id: "job-task", kind: "CLIP", prompt: "test", subtitles: false },
			binding,
			"same-analysis",
		);
		expect(result).toBeNull();
	});
});

describe("standalone VOD analysis recovery", () => {
	const now = new Date("2026-12-03T00:10:00Z");
	const preparedKey = "clips/analyses/analysis-task/source/prepared.mp4";
	const evidence = { size: 42, etag: "prepared" };
	const analysis = {
		analysisId: "provider-analysis",
		encodingId: "provider-encoding",
		origin: "STANDALONE",
		name: "Library analysis analysis-task",
		inputId: binding.source.id,
		inputPath: inputCaptureContentPath(binding.source.receiptId),
		renderSource: {
			outputId: binding.destination.id,
			outputPath: "/clips/analyses/analysis-task/source/",
		},
	};

	function fixture(state: string, knownProvider = true) {
		const row = {
			id: "analysis-task",
			organizationId: "organization",
			contentRevisionId: binding.contentRevisionId,
			kind: "ANALYSIS",
			state,
			binding,
			createdAt: new Date("2026-12-03T00:00:00Z"),
			providerId: knownProvider ? analysis.analysisId : null,
			providerEncodingId: knownProvider ? analysis.encodingId : null,
			preparedSource: null,
		};
		const provider = {
			analysis: vi.fn(),
			analyses: vi.fn(),
			createAnalysis: vi.fn(),
			startAnalysis: vi.fn(),
			readBucket: vi.fn(async () => binding.destination.bucket),
		};
		type Dependencies = Parameters<typeof createVodClippingSweep>[0];
		const prisma = {
			vodClipOperation: {
				findMany: vi.fn(
					async ({ where }: { where: { state: { in: string[] } } }) =>
						where.state.in.includes(row.state) ? [{ ...row }] : [],
				),
				updateMany: vi.fn(
					async ({ data }: { data: Record<string, unknown> }) => {
						Object.assign(row, data);
						return { count: 1 };
					},
				),
			},
		};
		const sweep = createVodClippingSweep({
			organizationId: row.organizationId,
			captureGatewayOrigin: binding.source.gatewayOrigin,
			now: () => now,
			prisma: prisma as unknown as Dependencies["prisma"],
			providerFor: async () => provider as unknown as VodClipProvider,
			browserFor: async () =>
				({
					headObject: async () => evidence,
				}) as unknown as Awaited<ReturnType<Dependencies["browserFor"]>>,
		});
		return { row, provider, sweep };
	}

	it("keeps polling when FINISHED precedes the prepared file receipt", async () => {
		const { row, provider, sweep } = fixture("RUNNING");
		provider.analysis.mockResolvedValueOnce({
			...analysis,
			status: "FINISHED",
		});
		await sweep();
		expect(row.state).toBe("RUNNING");
		expect(row.preparedSource).toBeNull();
		provider.analysis.mockResolvedValueOnce({
			...analysis,
			status: "FINISHED",
			assetDescriptionReady: true,
			renderSourceFilePath: `/${preparedKey}`,
		});
		await sweep();
		expect(row.state).toBe("READY");
		expect(row.preparedSource).toEqual({
			key: preparedKey,
			identity: evidence,
		});
	});

	it("keeps an uncertain start read-only until the bound provider analysis runs", async () => {
		const { row, provider, sweep } = fixture("STARTING");
		provider.analysis
			.mockResolvedValueOnce({ ...analysis, status: "CREATED" })
			.mockResolvedValueOnce({ ...analysis, status: "RUNNING" });
		await sweep();
		expect(row.state).toBe("UNCERTAIN");
		await sweep();
		expect(row.state).toBe("RUNNING");
		expect(provider.startAnalysis).not.toHaveBeenCalled();
	});

	it("keeps an uncertain create read-only until it can recover the provider ID", async () => {
		const { row, provider, sweep } = fixture("CREATING", false);
		provider.analyses
			.mockResolvedValueOnce({ totalCount: 0, items: [] })
			.mockResolvedValueOnce({
				totalCount: 1,
				items: [{ ...analysis, status: "CREATED" }],
			});
		await sweep();
		expect(row.state).toBe("UNCERTAIN");
		await sweep();
		expect(row.providerId).toBe(analysis.analysisId);
		expect(row.state).toBe("START_PENDING");
		expect(provider.createAnalysis).not.toHaveBeenCalled();
		expect(provider.startAnalysis).not.toHaveBeenCalled();
	});
});
