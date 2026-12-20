import { readFileSync } from "node:fs";
import {
	experimentNvencSdkVersion,
	experimentQualityRequestSchema,
	experimentResultSchema,
	experimentVmafV1Profile,
} from "@bitovp/core/encoding-experiments";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PlaybackSurface as AliasedPlayer } from "@/app/vod/jobs/[id]/playback-surface";
import { LocaleProvider } from "@/lib/i18n/context";
import { outputLinks } from "../shims/output-selection";
import {
	AisaMomentPreview,
	PlaybackSurface,
	requestAisaThumbnail,
	requestThumbnail,
} from "../shims/playback-surface";
import {
	capabilityId,
	sampleTrial,
	sdkBindings,
	selectTrial,
	trialResult,
} from "./experiment-fixtures";
import { createDemoTransport } from "./transport";

const root = "/api/encoding-experiments/v1";
const campaigns = `${root}/campaigns`;
const campaign = { schemaVersion: 1, name: "HD / 30 fps", capabilityId };
const input = sampleTrial("HEVC", 2500000);
const batch = { schemaVersion: 1, trials: [input] };
const select = {
	schemaVersion: 1,
	sourceId: input.sourceId,
	window: input.window,
	constraints: {},
};
const post = (body: unknown, key?: string) => ({
	method: "POST",
	body: JSON.stringify(body),
	headers: key ? { "Idempotency-Key": key } : undefined,
});

function setup() {
	const assetFetch = vi.fn<typeof fetch>();
	const values = new Map<string, string>();
	const storage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
		},
		removeItem: (key: string) => {
			values.delete(key);
		},
	};
	let now = 100000;
	const create = () =>
		createDemoTransport({ storage, assetFetch, now: () => now });
	let demo = create();
	const request = async (path: string, init?: RequestInit, status = 200) => {
		const response = await demo.fetch(path, init);
		expect(response.status).toBe(status);
		return response.json();
	};
	return {
		request,
		assetFetch,
		values,
		advance(ms: number) {
			now += ms;
		},
		reopen() {
			demo = create();
		},
		setGpu(gpu: boolean) {
			demo.runtime.setFlags({ gpu });
		},
		reset() {
			demo.reset();
		},
	};
}

it("keeps finished trials inspectable and selectable on CPU, without allowing new GPU jobs", async () => {
	const { request, setGpu, assetFetch, reset } = setup();
	const id = (await request(campaigns, post(campaign), 201)).id;
	setGpu(false);
	expect(await request(`${root}/capabilities`)).toMatchObject({
		available: false,
	});
	const seeded = (await request(campaigns)).items[1].id;
	const results = await request(`${campaigns}/${seeded}/results`);
	expect(results.items).toHaveLength(3);
	for (const row of results.items)
		expect(experimentResultSchema.safeParse(row.result).success).toBe(true);
	const selection = await request(
		`${campaigns}/${seeded}/select`,
		post({ ...select, constraints: { codec: "HEVC" } }),
	);
	expect(selection).toMatchObject({
		status: "selected",
		eligibleCount: 1,
		trialId: results.items[1].id,
	});
	await request(campaigns, post(campaign), 409);
	await request(`${campaigns}/${id}/trials`, post(batch, "first"), 409);
	expect((await request(`${campaigns}/${id}/trials`)).items).toEqual([]);
	reset();
	expect((await request(campaigns)).items).toHaveLength(1);
	expect(assetFetch).not.toHaveBeenCalled();
});

it("queues once per canonical trial, freezes pending work, seals and restores without leaking the retry key", async () => {
	const { request, advance, reopen, reset, values, setGpu } = setup();
	const path = `${campaigns}/${(await request(campaigns, post(campaign), 201)).id}`;
	const change = (action: string) =>
		request(path, { ...post({ action }), method: "PATCH" });
	const trials = `${path}/trials`;
	const retryKey = "never-store-my-key-in-plain-text";
	await change("pause");
	const accepted = await request(trials, post(batch, retryKey), 202);
	expect(accepted.items).toMatchObject([{ status: "PENDING" }]);
	expect(
		await request(
			trials,
			post(
				{
					...batch,
					trials: [
						{
							...input,
							window: {
								timeBase: { num: 1, den: 1 },
								startPts: "0",
								endPtsExclusive: "2",
							},
						},
					],
				},
				"repeat",
			),
			202,
		),
	).toEqual(accepted);
	expect([...values.values()].join("")).not.toContain(retryKey);
	reopen();
	advance(3000);
	expect((await request(trials)).items).toMatchObject([
		{ status: "PENDING", result: null },
	]);
	setGpu(false);
	expect(
		await request(
			path,
			{ ...post({ action: "resume" }), method: "PATCH" },
			409,
		),
	).toMatchObject({ code: "LOCAL_GPU_DISABLED" });
	advance(3000);
	expect((await request(trials)).items[0].status).toBe("PENDING");
	setGpu(true);
	await change("resume");
	advance(800);
	expect((await request(trials)).items).toMatchObject([{ status: "RUNNING" }]);
	await change("pause");
	await change("seal");
	advance(1000);
	expect((await request(trials)).items).toMatchObject([
		{ status: "SUCCEEDED", result: { frameCount: 60 } },
	]);
	expect(await request(trials, post(batch, retryKey), 202)).toEqual(accepted);
	await request(
		trials,
		post(
			{ schemaVersion: 1, trials: [{ ...input, replicateId: "two" }] },
			retryKey,
		),
		409,
	);
	await request(trials, post(batch, "other"), 409);
	reset();
	reopen();
	await request(path, undefined, 404);
});

it("cancel preserves completed measurements and prevents queued trials from finishing", async () => {
	const { request, advance, reset } = setup();
	const path = `${campaigns}/${(await request(campaigns, post(campaign), 201)).id}`;
	await request(`${path}/trials`, post(batch, "a"), 202);
	advance(2000);
	await request(
		`${path}/trials`,
		post({ ...batch, trials: [{ ...input, replicateId: "repeat" }] }, "b"),
		202,
	);
	await request(`${path}/cancel`, post({}));
	advance(2000);
	expect((await request(`${path}/results`)).items).toMatchObject([
		{ status: "SUCCEEDED" },
		{ status: "CANCELED", result: null },
	]);
	await request(path, { ...post({ action: "resume" }), method: "PATCH" }, 409);
	reset();
});

it("exposes only real SDK fields and ranges from the pinned NVENC catalog", () => {
	const sdk = JSON.parse(
		readFileSync(
			new URL(
				"../../../../native/nvenc-experiments/catalog/sdk-13.0.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	for (const binding of sdkBindings) {
		expect(sdk.sdkBindings).toContainEqual(expect.objectContaining(binding));
	}
});

it("validates the sample source, frame range and SDK catalog without accepting binary payloads or arbitrary paths", async () => {
	const { request, values, assetFetch, reset } = setup();
	const sdk = {
		version: experimentNvencSdkVersion,
		session: { "NV_ENC_RC_PARAMS.enableAQ": true },
		pictures: [
			{ frameIndex: 5, fields: { "NV_ENC_PIC_PARAMS.encodePicFlags": 1 } },
		],
	};
	const validate = `${root}/validate`;
	const valid = await request(validate, post({ ...input, sdk }));
	expect(trialResult(valid.trial).nvencSdkApplied?.fieldCount).toBe(2);
	expect((await request(`${root}/sources`)).items).toHaveLength(2);
	expect((await request(`${root}/catalog`)).sdkBindings).toHaveLength(3);
	for (const override of [
		{ sourceId: "unregistered" },
		{
			sourceId: "demo-studio",
			window: { ...input.window, endPtsExclusive: "241" },
		},
		{ sdk: { ...sdk, session: { "NV_ENC_RC_PARAMS.unknown": true } } },
		{
			sdk: {
				...sdk,
				pictures: [{ frameIndex: 0, metadata: [{ type: 1, payload: "ff" }] }],
			},
		},
	])
		await request(validate, post({ ...input, ...override }), 422);
	await request(
		campaigns,
		post({ ...campaign, name: "Bearer PLACEHOLDER" }),
		422,
	);
	await request(
		campaigns,
		post({ ...campaign, capabilityId: "1".repeat(64) }),
		409,
	);
	expect([...values.values()].join("")).not.toContain("PLACEHOLDER");
	expect(assetFetch).not.toHaveBeenCalled();
	reset();
});

it("uses exact bitrate bounds, missing evidence, matching windows and stable ID tie breaks", () => {
	const row = { id: "a", input, result: trialResult(input) };
	const candidates = [
		{ ...row, id: "b" },
		row,
		{ ...row, id: "c", input: { ...input, sourceId: "demo-studio" } },
		{
			...row,
			id: "d",
			input: { ...input, window: { ...input.window, startPts: "1" } },
		},
	];
	const pick = (bitrateLimitBps: number) =>
		selectTrial(
			experimentQualityRequestSchema.parse({
				...select,
				constraints: { bitrateLimitBps },
			}),
			candidates,
		);
	expect(pick(2400000)).toMatchObject({
		trialId: "a",
		candidateCount: 2,
		eligibleCount: 2,
	});
	expect(pick(2399999)).toMatchObject({
		status: "no_feasible_candidate",
		ineligibleCount: 2,
	});
	const request = experimentQualityRequestSchema.parse({
		...select,
		scoringProfileId: experimentVmafV1Profile,
	});
	const rowWithoutV1 = {
		...row,
		result: { ...row.result, additionalScores: undefined },
	};
	expect(selectTrial(request, [rowWithoutV1])).toMatchObject({
		status: "insufficient_evidence",
		incompleteCount: 1,
	});
	expect(
		selectTrial({ ...request, constraints: { codec: "AV1" } }, [rowWithoutV1]),
	).toMatchObject({ status: "no_feasible_candidate", ineligibleCount: 1 });
});

it("routes the real VOD surface to a local still and never forwards manifest locations", () => {
	expect(AliasedPlayer).toBe(PlaybackSurface);
	const html = renderToStaticMarkup(
		createElement(LocaleProvider, {
			locale: "en",
			messages: {},
			children: createElement(PlaybackSurface),
		}),
	);
	expect(html).toContain("demo-stills/bunny-3-1080.jpg");
	expect(html).not.toMatch(/<(video|audio|iframe)\b/i);
	const job = {
		id: "demo",
		name: "Demo",
		status: "FINISHED",
		plan: {
			manifests: [
				{
					kind: "HLS",
					key: "hls",
					name: "index.m3u8",
					url: "https://example.invalid/index.m3u8",
				},
			],
		},
	};
	expect(outputLinks(job)).toMatchObject([
		{ url: "#demo-stills", via: "none", path: "" },
	]);
	expect(outputLinks({ ...job, status: "RUNNING" })).toEqual([]);
});

it("uses the same static scenes for catalog and AISA thumbnails, and respects cancellation", async () => {
	const controller = new AbortController();
	const source = { time: 7, url: "https://example.invalid/recording.m3u8" };
	for (const lookup of [requestThumbnail, requestAisaThumbnail]) {
		expect(await lookup(source, controller.signal)).toMatch(
			/demo-stills\/bunny-5-360\.jpg$/,
		);
		expect(await lookup(source, AbortSignal.abort())).toBeNull();
	}
	const html = renderToStaticMarkup(
		createElement(LocaleProvider, {
			locale: "ja",
			messages: {},
			children: createElement(AisaMomentPreview, {
				moment: { anchorInSeconds: source.time },
			}),
		}),
	);
	expect(html).toContain("demo-stills/bunny-5-1080.jpg");
	expect(html).not.toContain(source.url);
});
