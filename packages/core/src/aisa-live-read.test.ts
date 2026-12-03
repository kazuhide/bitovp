import { describe, expect, it, vi } from "vitest";
import { createAisaLiveReadClient } from "./aisa-live-client";

const analysisId = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
const encodingId = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
const stamp = "2026-12-03T00:00:00.000Z";
const keyMoment = (index: number) => ({
	id: `moment-${index}`,
	lastUpdatedSequence: 7,
	state: "CLOSED",
	summary: `Moment ${index}`,
	importanceLevel: 1,
	startInSeconds: index * 2,
	anchorInSeconds: index * 2 + 1,
	endInSeconds: index * 2 + 2,
});
const head = {
	analysisId,
	encodingId,
	sequence: 8,
	isFinal: false,
	producedAt: stamp,
	mediaTimeOriginUnixMs: 1_800_000_000_000,
	metadata: { version: "test", disclaimer: "Synthetic data" },
	progress: {
		observedAt: stamp,
		mediaStartInSeconds: 0,
		mediaEndInSeconds: 300,
		resolvedThroughInSeconds: 240,
	},
	collections: {},
};
const response = (result: unknown) =>
	Response.json({ status: "SUCCESS", data: { result } });
const page = (items: unknown[], offset = 0, totalCount = items.length) =>
	response({ items, offset, limit: 100, totalCount });

describe("current AISA Live results", () => {
	it("reads all pages in one result generation and preserves the original moment summary and assembly state", async () => {
		const fetcher = vi.fn(
			async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const url = new URL(String(input));
				expect(url.origin).toBe("https://api.bitmovin.com");
				expect(new Headers(init?.headers).get("X-Tenant-Org-Id")).toBe("org");
				expect(new Headers(init?.headers).get("X-Api-Key")).toBe("synthetic");
				expect(init?.redirect).toBe("error");
				if (url.pathname.endsWith("/latest")) return response(head);
				if (url.pathname.endsWith("/key-moments")) {
					return url.searchParams.get("offset") === "100"
						? page([keyMoment(100)], 100, 101)
						: page(
								Array.from({ length: 100 }, (_, i) => keyMoment(i)),
								0,
								101,
							);
				}
				return page([]);
			},
		);
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			tenantOrgId: "org",
			fetch: fetcher,
		});
		const result = await client.latest(analysisId, encodingId);
		expect(result.keyMoments).toHaveLength(101);
		expect(result.keyMoments[100]).toMatchObject(keyMoment(100));
		expect(result.mediaProgress).toMatchObject(head.progress);
		expect(result.isFinal).toBe(false);
	});

	it("rejects inconsistent pages when the generation advances during a read", async () => {
		let sequence = head.sequence;
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: async (input) =>
				String(input).endsWith("/latest")
					? response({ ...head, sequence: sequence++ })
					: String(input).includes("/key-moments?")
						? page([keyMoment(0)])
						: page([]),
		});
		await expect(client.latest(analysisId, encodingId)).rejects.toMatchObject({
			httpStatusCode: 503,
			code: "AISA_LIVE_RESULT_CHANGED",
		});
	});

	it.each([
		"unproven-empty",
		"unproven-tail",
		"contradictory-total",
		"premature-empty",
	] as const)("does not assemble a final snapshot with %s result pages", async (pageOutcome) => {
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: async (input) => {
				const url = new URL(String(input));
				if (url.pathname.endsWith("/latest"))
					return response({ ...head, isFinal: true });
				if (!url.pathname.endsWith("/key-moments")) return page([]);
				const offset = Number(url.searchParams.get("offset"));
				if (pageOutcome === "unproven-empty")
					return response({ items: [], offset, limit: 100 });
				if (offset === 0) {
					const items = Array.from({ length: 100 }, (_, i) => keyMoment(i));
					return pageOutcome === "unproven-tail"
						? response({ items, offset, limit: 100 })
						: page(items, offset, 101);
				}
				if (pageOutcome === "unproven-tail")
					return response({ items: [], offset, limit: 100 });
				if (pageOutcome === "contradictory-total") return page([], offset, 100);
				return page([], offset, 101);
			},
		});
		await expect(client.latest(analysisId, encodingId)).rejects.toMatchObject({
			httpStatusCode: 503,
			code: "AISA_LIVE_RESULT_CHANGED",
		});
	});

	it("accepts empty final collections with a stable head and explicit zero counts", async () => {
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: async (input) =>
				String(input).endsWith("/latest")
					? response({ ...head, isFinal: true })
					: page([]),
		});
		await expect(client.latest(analysisId, encodingId)).resolves.toMatchObject({
			isFinal: true,
			keyMoments: [],
			observations: [],
			sourceGaps: [],
		});
	});

	it("discards a scan whose collection links changed between otherwise identical heads", async () => {
		let headReads = 0;
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: async (input) =>
				String(input).endsWith("/latest")
					? response({
							...head,
							collections: {
								keyMoments: { href: `/key-moments?revision=${++headReads}` },
							},
						})
					: page([]),
		});
		await expect(client.latest(analysisId, encodingId)).rejects.toMatchObject({
			httpStatusCode: 503,
			code: "AISA_LIVE_RESULT_CHANGED",
		});
	});

	it("rejects a different encoding before querying any result collections", async () => {
		const fetcher = vi.fn(async () => response(head));
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: fetcher,
		});
		await expect(
			client.latest(analysisId, "cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
		).rejects.toMatchObject({ httpStatusCode: 502 });
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it("reads the current collections when the final head also includes legacy analyzed bounds", async () => {
		const mixedHead = {
			...head,
			isFinal: true,
			analyzedStartTimeSeconds: 0,
			analyzedEndTimeSeconds: 80,
			collections: { keyMoments: { href: "/results/key-moments" } },
		};
		const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith("/latest")) return response(mixedHead);
			return page(url.pathname.endsWith("/key-moments") ? [keyMoment(0)] : []);
		});
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: fetcher,
		});
		await expect(client.latest(analysisId, encodingId)).resolves.toMatchObject({
			isFinal: true,
			keyMoments: [keyMoment(0)],
			mediaProgress: head.progress,
		});
		expect(fetcher).toHaveBeenCalledTimes(5);
	});

	it("does not turn an incomplete modern result into an empty legacy snapshot", async () => {
		const fetcher = vi.fn(async () =>
			response({
				...head,
				progress: undefined,
				isFinal: true,
				analyzedStartTimeSeconds: 0,
				analyzedEndTimeSeconds: 80,
			}),
		);
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: fetcher,
		});
		await expect(client.latest(analysisId, encodingId)).rejects.toMatchObject({
			httpStatusCode: 502,
		});
		expect(fetcher).toHaveBeenCalledOnce();
	});

	it.each([
		true,
		false,
	])("accepts a legacy snapshot with embedded results=%s", async (embedded) => {
		const snapshot = {
			analysisId,
			encodingId,
			sequence: 1,
			producedAt: stamp,
			mediaTimeOriginUnixMs: head.mediaTimeOriginUnixMs,
			analyzedStartTimeSeconds: 0,
			analyzedEndTimeSeconds: 30,
			isFinal: true,
			metadata: head.metadata,
			...(embedded
				? {
						observations: [
							{
								id: "legacy-observation",
								text: "Earlier moment",
								startTimeSeconds: 1,
								endTimeSeconds: 9,
							},
						],
						keyMoments: [
							{
								id: "legacy-moment",
								importanceLevel: 1,
								lastUpdatedSequence: 1,
								startInSeconds: 1,
								anchorInSeconds: 3,
								endInSeconds: 9,
								observations: ["legacy-observation"],
							},
						],
					}
				: {}),
		};
		const fetcher = vi.fn(async () => response(snapshot));
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: fetcher,
		});
		await expect(client.latest(analysisId, encodingId)).resolves.toMatchObject(
			snapshot,
		);
		expect(fetcher).toHaveBeenCalledOnce();
	});
});

describe("source intervals for a rendered Live clip", () => {
	it("uses only the closed composition with the clip's frozen revision", async () => {
		const clipId = "clip-proof";
		const renderId = "render-proof";
		const clip = {
			analysisId,
			clipId,
			initialRenderId: renderId,
			compositionId: "composition-proof",
			compositionRevision: 2,
			summary: "Frozen clip",
			renderStatus: "FINISHED",
			createdAt: stamp,
		};
		const clips = [clip];
		const source = [
			{ startInSeconds: 25, endInSeconds: 29 },
			{ startInSeconds: 17, endInSeconds: 20 },
		];
		let revision = 2;
		const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
			String(input).includes("/compositions?")
				? page([
						{
							id: "composition-proof",
							lastUpdatedSequence: revision,
							state: "CLOSED",
							segments: source,
						},
					])
				: page(clips),
		);
		const client = createAisaLiveReadClient({
			apiKey: "synthetic",
			fetch: fetcher,
		});
		await expect(
			client.clipSource(analysisId, clipId, renderId),
		).resolves.toEqual(source);
		revision = 3;
		await expect(
			client.clipSource(analysisId, clipId, renderId),
		).resolves.toEqual([]);
	});
});
