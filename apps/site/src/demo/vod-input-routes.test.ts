import {
	getCloudTimelineRequirements,
	matchesCloudTimelineFiller,
	type VodInputTimelineV2Document,
	validateVodInputTimeline,
	vodInputFavoritesResponseSchema,
	vodInputPreviewTaskSchema,
} from "@bitovp/core/vod-input-timeline";
import {
	applyPreparedVodInputTimeline,
	buildPlan,
	DEFAULT_WIZARD_STATE,
} from "@bitovp/core/wizard";
import { describe, expect, it, vi } from "vitest";
import { DEMO_ACCOUNT_ID, DEMO_BUCKET, DEMO_STORAGE_ID } from "./fixtures";
import { createDemoTransport } from "./transport";
import { DEMO_VOD_SAMPLES, frameAt } from "./vod-input-samples";

const previewUrl = "/api/vod/input-previews";
const favoritesUrl = "/api/vod/input-favorites";
const sample = {
	key: "selected_sample",
	credentialId: DEMO_STORAGE_ID,
	bucket: DEMO_BUCKET,
	objectKey: "samples/big-buck-bunny-10s.mp4",
};
const body = (value: unknown) => ({
	method: "POST",
	body: JSON.stringify(value),
});

describe("VOD demo source editing", () => {
	it("supplies placement facts matching the source selected in the wizard", async () => {
		const assetFetch = vi.fn<typeof fetch>();
		const demo = createDemoTransport({ assetFetch });
		const response = await demo.fetch(
			previewUrl,
			body({ kind: "PROBE", sources: [sample] }),
		);
		expect(response.status).toBe(200);
		const task = vodInputPreviewTaskSchema.parse((await response.json()).task);
		expect(task).toMatchObject({
			kind: "PROBE",
			status: "SUCCEEDED",
			result: {
				sources: [
					{
						key: sample.key,
						durationMs: 10_000,
						video: { streamIndex: 0 },
						audio: { streamIndex: 1 },
					},
				],
			},
		});
		const clip = {
			id: "00000000-0000-4000-8000-000000000091",
			sourceKey: sample.key,
			startMs: 500,
			inMs: 1000,
			outMs: 7000,
		};
		expect(
			validateVodInputTimeline(
				{
					schemaVersion: 2,
					id: "00000000-0000-4000-8000-000000000092",
					audioEnabled: true,
					durationMs: 6500,
					videoClips: [clip],
					audioClips: [clip],
				},
				task.result?.sources ?? [],
			),
		).toEqual([]);
		const queried = await demo.fetch(`${previewUrl}/${task.id}`);
		expect(await queried.json()).toEqual({ task });
		expect(assetFetch).not.toHaveBeenCalled();
		demo.reset();
		expect((await demo.fetch(`${previewUrl}/${task.id}`)).status).toBe(404);
	});

	it("accepts only the sample reference and keeps fixed sources in demo state", async () => {
		const demo = createDemoTransport();
		const external = await demo.fetch(
			previewUrl,
			body({
				kind: "PROBE",
				sources: [{ ...sample, objectKey: "customer-source.mp4" }],
			}),
		);
		expect(external.status).toBe(422);
		const malformed = await demo.fetch(previewUrl, body({ kind: "PROBE" }));
		expect(malformed.status).toBe(400);
		const empty = vodInputFavoritesResponseSchema.parse(
			await (await demo.fetch(favoritesUrl)).json(),
		);
		expect(empty.favorites).toEqual([]);
		const { credentialId, bucket, objectKey } = sample;
		const pin = body({
			credentialId,
			bucket,
			objectKey,
			label: "Sample",
			kind: "VIDEO",
		});
		expect((await demo.fetch(favoritesUrl, pin)).status).toBe(201);
		await demo.fetch(favoritesUrl, pin);
		const {
			favorites: [saved, ...duplicates],
		} = vodInputFavoritesResponseSchema.parse(
			await (await demo.fetch(favoritesUrl)).json(),
		);
		expect(saved).toMatchObject({ availability: "AVAILABLE", inputKind: "S3" });
		expect(duplicates).toEqual([]);
		expect(
			(await demo.fetch(`${favoritesUrl}/${saved?.id}`, { method: "DELETE" }))
				.status,
		).toBe(204);
		expect(await (await demo.fetch(favoritesUrl)).json()).toEqual({
			favorites: [],
		});
		await demo.fetch(favoritesUrl, pin);
		demo.reset();
		expect(await (await demo.fetch(favoritesUrl)).json()).toEqual({
			favorites: [],
		});
	});
});

const output = {
	credentialId: DEMO_STORAGE_ID,
	bucket: DEMO_BUCKET,
	prefix: "encodings/",
};
const sources = DEMO_VOD_SAMPLES.map(({ key }, i) => ({
	...sample,
	key: `src${i}`,
	objectKey: key,
}));
const clip = {
	id: "00000000-0000-4000-8000-000000000091",
	sourceKey: "src0",
	startMs: 0,
	inMs: 500,
	outMs: 4500,
};
const document: VodInputTimelineV2Document = {
	schemaVersion: 2,
	id: "00000000-0000-4000-8000-000000000092",
	durationMs: 10_000,
	audioEnabled: true,
	videoClips: [
		clip,
		{
			id: "00000000-0000-4000-8000-000000000093",
			sourceKey: "src1",
			startMs: 4000,
			inMs: 1000,
			outMs: 7000,
		},
	],
	audioClips: [{ ...clip, sourceKey: "src2", inMs: 0, outMs: 10_000 }],
};
const image = {
	kind: "IMAGE_PREPARE",
	source: sources[3],
	durationMs: 3750,
	output,
};

async function session() {
	let now = Date.parse("2026-12-01T00:00:00Z");
	const storageData = new Map<string, string>();
	const options = {
		now: () => now,
		assetFetch: vi.fn<typeof fetch>(),
		storage: {
			getItem: (key: string) => storageData.get(key) ?? null,
			setItem: (key: string, value: string) => storageData.set(key, value),
			removeItem: (key: string) => storageData.delete(key),
		},
	};
	const demo = createDemoTransport(options);
	const decode = async (response: Response) =>
		vodInputPreviewTaskSchema.parse((await response.json()).task);
	const start = async (input: unknown) => {
		const response = await demo.fetch(previewUrl, body(input));
		expect(response.status).toBe(202);
		return decode(response);
	};
	const poll = async (id: string) =>
		decode(await demo.fetch(`${previewUrl}/${id}`));
	const probe = await decode(
		await demo.fetch(previewUrl, body({ kind: "PROBE", sources })),
	);
	return {
		...demo,
		probe,
		start,
		poll,
		advance(ms: number) {
			now += ms;
		},
		reload: () => createDemoTransport(options),
		assetFetch: options.assetFetch,
		preview: {
			kind: "PREVIEW",
			probeId: probe.id,
			document,
			range: { startMs: 3000, durationMs: 5000 },
		},
		prepare: { kind: "TIMELINE_PREPARE", probeId: probe.id, document, output },
	};
}

describe("VOD demo timeline", () => {
	it("lists four sample inputs and probes both independent tracks, sound and one still frame", async () => {
		const demo = await session();
		const listing = await (
			await demo.fetch(
				`/api/credentials/${DEMO_STORAGE_ID}/storage/objects?bucket=${DEMO_BUCKET}&prefix=samples/`,
			)
		).json();
		expect(listing.objects).toEqual(
			expect.arrayContaining(
				DEMO_VOD_SAMPLES.map(({ key, size }) =>
					expect.objectContaining({ key, size }),
				),
			),
		);
		expect(demo.probe.result?.sources).toMatchObject([
			{
				key: "src0",
				durationMs: 10000,
				video: { width: 1920, height: 1080, frameRate: { num: 24, den: 1 } },
				audio: { sampleRate: 48000 },
			},
			{
				key: "src1",
				durationMs: 8000,
				video: { width: 1920, height: 1080 },
				audio: { sampleRate: 48000 },
			},
			{
				key: "src2",
				durationMs: 10000,
				video: null,
				audio: { streamIndex: 0, channels: 2, sampleRate: 48000 },
			},
			{ key: "src3", video: { width: 1920, height: 1080 }, audio: null },
		]);
		for (const { key: objectKey, kind } of DEMO_VOD_SAMPLES) {
			const response = await demo.fetch(
				favoritesUrl,
				body({
					credentialId: DEMO_STORAGE_ID,
					bucket: DEMO_BUCKET,
					objectKey,
					kind,
					label: objectKey,
				}),
			);
			expect(response.status).toBe(201);
		}
		const stored = await demo.reload().fetch(favoritesUrl);
		expect(
			vodInputFavoritesResponseSchema.parse(await stored.json()).favorites,
		).toHaveLength(4);
		demo.reset();
	});

	it("advances only the simulated clock, persists cut positions on reload and never requests media", async () => {
		const demo = await session();
		const request = vi.spyOn(demo.runtime, "notify");
		const queued = await demo.start(demo.preview);
		expect(request).toHaveBeenCalledWith("vod");
		const path = `${previewUrl}/${queued.id}/illustration`;
		expect(queued).toMatchObject({ status: "PENDING", stage: "QUEUED" });
		expect(queued.result).toBeUndefined();
		demo.advance(799);
		expect((await demo.poll(queued.id)).status).toBe("PENDING");
		demo.advance(1);
		expect((await demo.poll(queued.id)).status).toBe("RUNNING");
		demo.advance(999);
		expect((await demo.fetch(path)).status).toBe(404);
		demo.advance(1);
		expect(await demo.poll(queued.id)).toMatchObject({
			status: "SUCCEEDED",
			requestHash: queued.requestHash,
			result: { preview: demo.preview.range },
		});
		const loaded = await demo.reload().fetch(path);
		expect(loaded.headers.get("content-type")).toMatch(/json/);
		const scene = await loaded.json();
		expect(frameAt(scene, 3999)).toMatchObject({
			video: { name: "bbb-10s-1080p.mp4", sourceMs: 4499 },
			audio: { name: "narration-ja-10s.wav", sourceMs: 3999 },
		});
		expect(frameAt(scene, 4000)).toMatchObject({
			video: { name: "studio-broll-8s-1080p.mp4", sourceMs: 1000 },
		});
		demo.runtime.setFlags({ gpu: false });
		expect((await demo.fetch(path)).status).toBe(409);
		expect(demo.assetFetch).not.toHaveBeenCalled();
		demo.reset();
		expect((await demo.reload().fetch(path)).status).toBe(404);
	});

	it.each([
		true,
		false,
	])("prepares a receipt the unmodified VOD wizard can submit (GPU %s)", async (gpu) => {
		const demo = await session();
		demo.runtime.setFlags({ gpu });
		if (!gpu)
			for (const request of [demo.preview, image]) {
				const refusal = await demo.fetch(previewUrl, body(request));
				expect(refusal.status).toBe(409);
				expect(await refusal.json()).toMatchObject({
					error: "LOCAL_GPU_DISABLED",
				});
			}
		const queued = await demo.start(demo.prepare);
		demo.runtime.setFlags({ gpu: !gpu });
		demo.advance(1800);
		const task = await demo.poll(queued.id);
		expect(task.result?.preparation).toMatchObject({
			durationMs: 10_000,
			profile: gpu ? "H264_CRF12_AAC320_SDR8_V1" : "AV1_CPU_AAC320_SDR8_V1",
		});
		const plan = buildPlan(
			applyPreparedVodInputTimeline(
				{
					...DEFAULT_WIZARD_STATE,
					name: "Timeline test",
					accountId: DEMO_ACCOUNT_ID,
					inputTimeline: document,
					inputFiles: sources
						.slice(0, 3)
						.map(({ key, objectKey, credentialId, bucket }) => ({
							key,
							inputKey: "main",
							kind: "S3",
							credentialId,
							bucket,
							path: objectKey,
						})),
					output: {
						...DEFAULT_WIZARD_STATE.output,
						credentialId: DEMO_STORAGE_ID,
						bucket: DEMO_BUCKET,
						basePath: output.prefix,
					},
				},
				task,
			),
		);
		expect(plan.inputTimelinePreparation).toEqual({
			taskId: task.id,
			requestHash: task.requestHash,
		});
		expect(
			(await demo.fetch("/api/encoding-jobs", body({ plan }))).status,
		).toBe(201);
		expect(demo.assetFetch).not.toHaveBeenCalled();
		demo.reset();
	});

	it("lets the wizard probe a generated still only after an uncanceled preparation", async () => {
		const demo = await session();
		const canceled = await demo.start(image);
		await demo.fetch(`${previewUrl}/${canceled.id}`, { method: "DELETE" });
		const queued = await demo.start(image);
		demo.advance(1800);
		expect((await demo.poll(canceled.id)).status).toBe("CANCELED");
		const result = (await demo.poll(queued.id)).result?.prepared;
		if (!result) throw new Error("Missing prepared still");
		expect(result.requestedDurationMs).toBe(3750);
		expect(result.source.objectKey).toBe(
			`encodings/demo-prepared/${queued.id}.mp4`,
		);
		const probe = async (objectKey: string) =>
			demo.fetch(
				previewUrl,
				body({ kind: "PROBE", sources: [{ ...result.source, objectKey }] }),
			);
		expect(
			(await probe(`encodings/demo-prepared/${canceled.id}.mp4`)).status,
		).toBe(422);
		const ready = await probe(result.source.objectKey);
		expect((await ready.json()).task.result.sources).toEqual([result.facts]);
		demo.advance(86_400_000);
		expect((await probe(result.source.objectKey)).status).toBe(422);
		demo.reset();
	});

	it("respects the core cloud filler contract with gaps", async () => {
		const demo = await session();
		const gap = { ...document, durationMs: 11_000 };
		const requirements = getCloudTimelineRequirements(
			gap,
			demo.probe.result?.sources ?? [],
		);
		const queued = await demo.start({
			...demo.prepare,
			document: gap,
			mode: "CLOUD_CONCATENATION",
		});
		demo.advance(1800);
		const filler = (await demo.poll(queued.id)).result?.cloudConcatenation
			?.filler;
		if (!requirements || !filler)
			throw new Error("Expected a filler for the gap");
		expect(matchesCloudTimelineFiller(requirements, filler)).toBe(true);
		demo.reset();
	});

	it("rejects mismatched probe evidence, invalid cuts, non-image inputs and unknown output storage", async () => {
		const demo = await session();
		for (const invalid of [
			{ ...demo.preview, range: { startMs: 9_000, durationMs: 3000 } },
			{ ...demo.preview, sourcePreviewKey: "src0" },
			{
				...demo.prepare,
				document: { ...document, videoClips: [{ ...clip, sourceKey: "src2" }] },
			},
			{ ...image, source: sources[0] },
			{ ...image, output: { ...output, bucket: "another" } },
		]) {
			expect((await demo.fetch(previewUrl, body(invalid))).status).toBe(422);
		}
		demo.advance(86_400_000);
		expect((await demo.fetch(previewUrl, body(demo.preview))).status).toBe(404);
		demo.reset();
	});
});
