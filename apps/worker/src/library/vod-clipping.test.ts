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

describe("VOD render collection lease", () => {
	function fixture(
		onVerifiedObject: (input: {
			attempt: number;
			steal: () => void;
			expired: boolean;
		}) => void,
	) {
		let clock = Date.parse("2026-12-03T00:10:00Z");
		const foreignLease = "another-worker";
		const row = {
			id: "clip-task",
			organizationId: "organization",
			contentId: "content",
			contentRevisionId: binding.contentRevisionId,
			kind: "CLIP",
			state: "RUNNING",
			analysisTaskId: "analysis-task",
			providerId: "provider-clips",
			prompt: "Goals",
			subtitles: false,
			binding,
			renders: [],
			deliveryWait: null as { since: number | null; clipIds: string[] } | null,
			leaseToken: null as string | null,
			leaseUntil: null as Date | null,
		};
		const outputPath = "clips/clips/clip-task/";
		const clips = Array.from({ length: 5 }, (_, i) => ({
			clipId: `clip-${i}`,
			initialRenderId: `render-clip-${i}`,
		}));
		let status = "FINISHED";
		const provider = {
			clipJob: vi.fn(async () => ({
				clippingJobId: row.providerId,
				status,
				mode: "PROMPTED_CLIPS",
				outputs: [{ outputId: binding.destination.id, outputPath }],
			})),
			clips: vi.fn(async () => ({ items: clips, totalCount: clips.length })),
			renders: vi.fn(async (_parent: string, _job: string, clip: string) => {
				clock += 8_000;
				return {
					totalCount: 1,
					items: [
						{
							renderId: `render-${clip}`,
							kind: "INITIAL",
							mediaReady: true,
							deliveries: [
								{
									status: "FINISHED",
									outputId: binding.destination.id,
									outputPath: `${outputPath}${clip}.mp4`,
								},
							],
						},
					],
				};
			}),
		};
		let reads = 0;
		const headObject = vi.fn(async () => {
			clock += 24_000;
			onVerifiedObject({
				attempt: ++reads,
				expired: row.leaseUntil === null || row.leaseUntil.getTime() <= clock,
				steal: () => {
					row.leaseToken = foreignLease;
					row.leaseUntil = new Date(clock + 120_000);
				},
			});
			return { size: 42, etag: "private-output" };
		});
		const dispose = vi.fn();
		type Dependencies = Parameters<typeof createVodClippingSweep>[0];
		const updateMany = vi.fn(
			async ({
				where,
				data,
			}: {
				where: {
					id: string;
					organizationId: string;
					leaseToken?: string;
					leaseUntil?: { gt: Date };
				};
				data: Record<string, unknown>;
			}) => {
				if (
					where.id !== row.id ||
					where.organizationId !== row.organizationId ||
					(where.leaseToken !== undefined &&
						where.leaseToken !== row.leaseToken) ||
					(where.leaseUntil &&
						(!row.leaseUntil || row.leaseUntil <= where.leaseUntil.gt))
				)
					return { count: 0 };
				Object.assign(row, data);
				return { count: 1 };
			},
		);
		const prisma = {
			vodClipOperation: {
				findMany: async () => [{ ...row }],
				findFirst: async () => ({ providerId: "analysis" }),
				updateMany,
			},
		};
		const deps: Dependencies = {
			organizationId: row.organizationId,
			captureGatewayOrigin: binding.source.gatewayOrigin,
			now: () => new Date(clock),
			prisma: prisma as unknown as Dependencies["prisma"],
			providerFor: async () => provider as unknown as VodClipProvider,
			browserFor: async () =>
				({ headObject, dispose }) as unknown as Awaited<
					ReturnType<Dependencies["browserFor"]>
				>,
		};
		return {
			row,
			provider,
			headObject,
			dispose,
			// Each poll starts from the persisted row, as after a worker restart.
			sweep: () => createVodClippingSweep(deps)(),
			setStatus: (value: string) => {
				status = value;
			},
			clipIds: clips.map((clip) => clip.clipId),
			now: () => clock,
			foreignLease,
			advance: (ms: number) => {
				clock += ms;
			},
		};
	}

	it("waits for at least one verified initial render even when the provider reports FINISHED", async () => {
		const f = fixture(() => {});
		f.provider.clips.mockResolvedValueOnce({ items: [], totalCount: 0 });
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		expect(f.row.renders).toEqual([]);
		await f.sweep();
		expect(f.row.state).toBe("FINISHED");
		expect(f.row.renders).toHaveLength(5);
	});

	it("settles a repeatedly confirmed empty result from the first terminal listing", async () => {
		const f = fixture(() => {});
		f.provider.clips.mockResolvedValue({ items: [], totalCount: 0 });
		await f.sweep();
		f.advance(299_999);
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		f.advance(1);
		f.provider.clips.mockRejectedValueOnce(new Error("lost response"));
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		await f.sweep();
		expect(f.row.state).toBe("FINISHED");
		expect(f.row.renders).toEqual([]);
		expect(f.headObject).not.toHaveBeenCalled();
	});

	it("a clip that never produces media cannot turn into an empty success", async () => {
		const f = fixture(() => {});
		f.provider.renders.mockResolvedValue({ items: [], totalCount: 0 });
		await f.sweep();
		f.provider.clips.mockResolvedValue({ items: [], totalCount: 0 });
		f.advance(5 * 60_000);
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		f.advance(25 * 60_000);
		await f.sweep();
		expect(f.row.state).toBe("FAILED");
		expect(f.row.renders).toEqual([]);
	});

	it("persists a complete listing before a failed render read can lose the observed clips", async () => {
		const f = fixture(() => {});
		f.provider.clips.mockResolvedValueOnce({ items: [], totalCount: 0 });
		await f.sweep();
		f.advance(5 * 60_000);
		const expected = { since: f.now(), clipIds: f.clipIds };
		let duringRead: typeof f.row.deliveryWait = null;
		f.provider.renders.mockImplementationOnce(async () => {
			duringRead = structuredClone(f.row.deliveryWait);
			throw new Error("render listing unavailable");
		});
		await f.sweep();
		expect(duringRead).toEqual(expected);
		f.provider.clips.mockResolvedValue({ items: [], totalCount: 0 });
		f.advance(5 * 60_000);
		await f.sweep();
		expect(f.row).toMatchObject({ state: "RUNNING", deliveryWait: expected });
		f.advance(25 * 60_000);
		await f.sweep();
		expect(f.row.state).toBe("FAILED");
	});

	it("enforces the delivery deadline through repeated failed render reads", async () => {
		const f = fixture(() => {});
		f.provider.renders.mockRejectedValue(
			new Error("render listing unavailable"),
		);
		await f.sweep();
		f.advance(30 * 60_000 - 1);
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		f.advance(1);
		await f.sweep();
		expect(f.row.state).toBe("FAILED");
		expect(f.row.renders).toEqual([]);
	});

	it("retains every positive clip page before the next page fails, even after an empty observation", async () => {
		const f = fixture(() => {});
		const empty = { items: [], totalCount: 0 };
		f.provider.clips.mockResolvedValueOnce(empty);
		await f.sweep();
		f.advance(4 * 60_000);
		const items = Array.from({ length: 100 }, (_, index) => ({
			clipId: `page-${index}`,
			initialRenderId: `initial-${index}`,
		}));
		const expected = {
			since: f.now(),
			clipIds: items.map((clip) => clip.clipId),
		};
		let beforeFailure: typeof f.row.deliveryWait = null;
		f.provider.clips
			.mockResolvedValueOnce({ items, totalCount: 101 })
			.mockImplementationOnce(async () => {
				beforeFailure = structuredClone(f.row.deliveryWait);
				throw new Error("lost second page");
			})
			.mockResolvedValue(empty);
		f.provider.renders.mockRejectedValue(new Error("not ready"));
		await f.sweep();
		expect(beforeFailure).toEqual(expected);
		expect(f.row).toMatchObject({ state: "RUNNING", deliveryWait: expected });
		f.advance(5 * 60_000);
		await f.sweep();
		expect(f.row).toMatchObject({ state: "RUNNING", deliveryWait: expected });
		f.advance(25 * 60_000);
		await f.sweep();
		expect(f.row.state).toBe("FAILED");
	});

	it("keeps media from short listings without using them to prove complete delivery", async () => {
		const f = fixture(() => {});
		const clip = { clipId: "clip-0", initialRenderId: "render-clip-0" };
		f.provider.clips.mockResolvedValue({ items: [clip], totalCount: 2 });
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "RUNNING",
			deliveryWait: { clipIds: ["clip-0"] },
			renders: [{ clipId: "clip-0" }],
		});
		f.advance(30 * 60_000);
		await f.sweep();
		expect(f.row.state).toBe("FAILED");
		expect(f.row.renders).toMatchObject([{ clipId: "clip-0" }]);
	});

	it("retains verified media from a partial render page and waits for a complete read", async () => {
		const f = fixture(() => {});
		const render = f.provider.renders.getMockImplementation();
		if (!render) throw new Error("missing render fixture");
		f.provider.renders.mockImplementationOnce(async (parent, job, clip) => ({
			...(await render(parent, job, clip)),
			totalCount: 2,
		}));
		await f.sweep();
		const ready = f.clipIds.map((clipId) => ({ clipId }));
		expect(f.row).toMatchObject({ state: "RUNNING", renders: ready });
		await f.sweep();
		expect(f.row).toMatchObject({ state: "FINISHED", renders: ready });
	});

	it("keeps later verified clips through the deadline when the first render list always fails", async () => {
		const f = fixture(() => {});
		const render = f.provider.renders.getMockImplementation();
		if (!render) throw new Error("missing render fixture");
		f.provider.renders.mockImplementation(async (parent, job, clip) => {
			if (clip === "clip-0") throw new Error("first clip unavailable");
			return render(parent, job, clip);
		});
		const ready = f.clipIds.slice(1).map((clipId) => ({ clipId }));
		await f.sweep();
		expect(f.row).toMatchObject({ state: "RUNNING", renders: ready });
		expect(f.headObject).toHaveBeenCalledTimes(4);
		f.advance(30 * 60_000);
		await f.sweep();
		expect(f.row).toMatchObject({ state: "FAILED", renders: ready });
	});

	it("preserves verified renders when a later read fails and the listing then becomes unavailable", async () => {
		const f = fixture(() => {});
		const render = f.provider.renders.getMockImplementation();
		if (!render) throw new Error("missing render fixture");
		f.provider.renders
			.mockImplementationOnce(render)
			.mockRejectedValueOnce(new Error("second clip unavailable"));
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		const verified = f.clipIds
			.filter((id) => id !== "clip-1")
			.map((clipId) => ({ clipId }));
		expect(f.row.renders).toMatchObject(verified);
		f.provider.clips.mockRejectedValue(new Error("clip listing unavailable"));
		f.advance(30 * 60_000);
		await f.sweep();
		expect(f.row.state).toBe("FAILED");
		expect(f.row.renders).toMatchObject(verified);
	});

	it("abandons the observation and render reads if the lease expires during listing", async () => {
		const f = fixture(() => {});
		f.provider.clips.mockImplementationOnce(async () => {
			f.advance(121_000);
			return {
				items: [{ clipId: "clip-0", initialRenderId: "render-clip-0" }],
				totalCount: 1,
			};
		});
		await f.sweep();
		expect(f.row.deliveryWait).toBeNull();
		expect(f.provider.renders).not.toHaveBeenCalled();
		expect(f.row.state).toBe("RUNNING");
	});

	it.each([
		"QUEUED",
		"RUNNING",
	])("restarts the empty grace period after %s at the next complete terminal listing", async (status) => {
		const f = fixture(() => {});
		f.provider.clips.mockResolvedValue({ items: [], totalCount: 0 });
		await f.sweep();
		f.setStatus(status);
		await f.sweep();
		f.advance(6 * 60_000);
		f.setStatus("FINISHED");
		f.provider.clips.mockResolvedValueOnce({ items: [], totalCount: 1 });
		await f.sweep();
		f.advance(6 * 60_000);
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		f.advance(5 * 60_000 - 1);
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		f.advance(1);
		await f.sweep();
		expect(f.row.state).toBe("FINISHED");
	});

	it("retains observed clips and excludes nonterminal time from their delivery deadline", async () => {
		const f = fixture(() => {});
		f.provider.renders.mockResolvedValue({ items: [], totalCount: 0 });
		await f.sweep();
		f.setStatus("RUNNING");
		await f.sweep();
		f.advance(31 * 60_000);
		f.setStatus("FINISHED");
		f.provider.clips.mockResolvedValue({ items: [], totalCount: 0 });
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "RUNNING",
			deliveryWait: { since: f.now(), clipIds: f.clipIds },
		});
		f.advance(30 * 60_000 - 1);
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		f.advance(1);
		await f.sweep();
		expect(f.row.state).toBe("FAILED");
	});

	it("retains ownership and delivers renders when bounded reads take longer than one lease", async () => {
		const f = fixture(({ expired, steal }) => {
			if (expired) steal();
		});
		await f.sweep();
		expect(f.headObject).toHaveBeenCalledTimes(5);
		expect(f.row.state).toBe("FINISHED");
		expect(f.row.renders).toHaveLength(5);
		expect(f.row.leaseToken).toBeNull();
	});

	it("stops before another remote read when another worker owns the lease", async () => {
		const f = fixture(({ attempt, steal }) => {
			if (attempt === 1) steal();
		});
		await f.sweep();
		expect(f.provider.renders).toHaveBeenCalledTimes(1);
		expect(f.headObject).toHaveBeenCalledTimes(1);
		expect(f.dispose).toHaveBeenCalledTimes(1);
		expect(f.row).toMatchObject({
			state: "RUNNING",
			renders: [],
			leaseToken: f.foreignLease,
		});
	});
});
