import {
	BANDING_JOB_SCORING_VERSION,
	HDR_VMAF_MODELS,
	HDR_VMAF_SCORING_VERSION,
	hdrMeasurementSchema,
	localVmafExecutionOf,
	VMAF_FRAME_INDEX_SCORING_VERSION,
} from "@bitovp/core";
import { expect, it, vi } from "vitest";
import {
	DEMO_LIVE_CHANNEL_ID,
	DEMO_VMAF_JOB_ID,
	DEMO_VOD_JOB_ID,
} from "./fixtures";
import { createDemoRuntime } from "./runtime";
import { createDemoTransport } from "./transport";
import { createDemoQualityRoutes } from "./vmaf-routes";

const path = "/api/vmaf-jobs";
const post = (input: unknown) => ({
	method: "POST",
	body: JSON.stringify(input),
});
const source = { encodingJobId: DEMO_VOD_JOB_ID };
const auto = { backend: "LOCAL", localMode: "AUTO" };
const cpu = { backend: "LOCAL", localMode: "CPU" };

function lab() {
	let time = Date.UTC(2026, 11, 1);
	const entries = new Map<string, string>();
	const storage = {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => {
			entries.set(key, value);
		},
		removeItem: (key: string) => {
			entries.delete(key);
		},
	};
	const assetFetch = vi.fn<typeof fetch>();
	const options = { now: () => time, assetFetch, storage };
	const demo = createDemoTransport(options);
	const get = async (id: string) => (await demo.fetch(`${path}/${id}`)).json();
	return {
		demo,
		get,
		assetFetch,
		create: (input: object = {}) =>
			demo.fetch(path, post({ ...source, ...input })),
		reload: () => createDemoTransport(options),
		advance: (ms: number) => {
			time += ms;
		},
	};
}

it("gates AUTO, advances the selected measurement on the demo clock and restores only its request", async () => {
	const { demo, create, get, advance, reload, assetFetch } = lab();
	const initial = (await (await demo.fetch(path)).json()).items;
	expect(initial).toHaveLength(2);
	expect(initial[0].id).toBe(DEMO_VMAF_JOB_ID);
	expect(initial[0].renditionMeans).not.toEqual(initial[1].renditionMeans);
	demo.runtime.setFlags({ gpu: false });
	const disabled = await create({ execution: auto });
	expect(disabled.status).toBe(409);
	expect(await disabled.json()).toMatchObject({ code: "LOCAL_GPU_DISABLED" });
	expect((await create({ encodingJobId: crypto.randomUUID() })).status).toBe(
		409,
	);
	demo.runtime.setFlags({ gpu: true });
	const response = await create({ execution: auto, banding: true });
	expect(response.status).toBe(201);
	const { id } = await response.json();
	expect(await get(id)).toMatchObject({ status: "PENDING", results: [] });
	advance(800);
	expect(await get(id)).toMatchObject({ status: "RUNNING", doneUnits: 1 });
	expect((await demo.fetch(`${path}/${id}`, { method: "DELETE" })).status).toBe(
		409,
	);
	advance(1000);
	const report = await get(id);
	expect(report.status).toBe("FINISHED");
	expect(localVmafExecutionOf(report.results[0])).toMatchObject({
		requestedDecode: "auto",
		decode: { distorted: { backend: "cuda" } },
	});
	const restored = reload();
	expect(await (await restored.fetch(`${path}/${id}`)).json()).toEqual(report);
	expect(JSON.stringify(restored.runtime.read("vmaf", []))).not.toContain(
		"frames",
	);
	expect(report.results[0].bandingPreview).not.toHaveProperty("url");
	const download = await demo.fetch(
		`${path}/${id}/export?format=csv&result=demo-quality-1`,
	);
	const csv = (await download.text()).trim().split("\n");
	expect(csv).toHaveLength(242);
	expect(csv[2]).toMatch(/^720,2400000,0,/);
	const json = await get(`${id}/export?format=json&result=demo-quality-0`);
	expect(json.illustrative).toBe(true);
	expect(json.results).toEqual([report.results[0]]);
	demo.reset();
	expect((await reload().fetch(`${path}/${id}`)).status).toBe(404);
	expect(assetFetch).not.toHaveBeenCalled();
});

it("keeps CPU, cloud, HDR and CAMBI-only scores distinct and rejects incompatible inputs", async () => {
	const { demo, create, get, advance } = lab();
	demo.runtime.setFlags({ gpu: false });
	const profile = (
		await (await demo.fetch("/api/vmaf-compute-profiles")).json()
	).items[0];
	const cloud = { backend: "CLOUD", profileId: profile.id, budgetUsd: 2 };
	const hdr = {
		model: HDR_VMAF_MODELS[2].id,
		execution: cpu,
		source: "OUTPUT_HLS",
		hdrReferenceColor: "P3_D65_PQ_RGB_FULL",
	};
	for (const request of [
		{ ...hdr, psnr: true },
		{ ...hdr, execution: cloud },
		{ kind: "BANDING", execution: cloud },
		{ execution: cloud, banding: true },
		{ source: "OUTPUT_HLS" },
	])
		expect((await create(request)).status).toBe(400);
	const plain = await (await create({ execution: cpu, psnr: false })).json();
	const detector = await (
		await create({ execution: cpu, kind: "BANDING" })
	).json();
	const color = await (await create(hdr)).json();
	const remote = await (
		await create({
			execution: cloud,
			source: "OUTPUT_MP4",
			measurementMethod: "FRAME_INDEX_BT709_10BIT",
		})
	).json();
	advance(1800);
	const result = (await get(plain.id)).results[0];
	expect(result.pooled).not.toHaveProperty("banding");
	expect(result.pooled).not.toHaveProperty("psnr");
	expect(result.frames[0]).not.toHaveProperty("psnr");
	const bands = await get(detector.id);
	expect(bands).toMatchObject({
		kind: "BANDING",
		model: null,
		detector: "CAMBI",
		scoringVersion: BANDING_JOB_SCORING_VERSION,
	});
	expect(bands.results[0].bandingFrames).toHaveLength(240);
	expect(bands.results[0]).not.toHaveProperty("frames");
	expect(bands.results[0]).not.toHaveProperty("comparison");
	expect(bands.results[0].pooled).not.toHaveProperty("mean");
	const colorReport = await get(color.id);
	expect(colorReport.scoringVersion).toBe(HDR_VMAF_SCORING_VERSION);
	expect(
		hdrMeasurementSchema.parse(colorReport.results[0].hdrMeasurement),
	).toMatchObject({
		model: hdr.model,
		reference: { frameRate: "60/1", attributeSource: hdr.hdrReferenceColor },
	});
	expect(colorReport.results[0].pooled).not.toHaveProperty("psnr");
	const remoteReport = await get(remote.id);
	expect(remoteReport).toMatchObject({
		execution: cloud,
		scoringVersion: VMAF_FRAME_INDEX_SCORING_VERSION,
	});
	expect(remoteReport.results[0]).not.toHaveProperty("localExecution");
	demo.runtime.setFlags({ qcVmaf: false });
	expect((await demo.fetch(path)).status).toBe(404);
	expect((await create()).status).toBe(404);
	demo.reset();
});

it("supports cancellation, mixed bulk deletion and explicit report removal", async () => {
	const { demo, create, get, advance } = lab();
	const { id } = await (await create()).json();
	const bulk = await demo.fetch(
		`${path}/bulk-delete`,
		post({ ids: [id, DEMO_VMAF_JOB_ID] }),
	);
	expect(await bulk.json()).toMatchObject({
		deleted: [DEMO_VMAF_JOB_ID],
		skipped: [{ id }],
	});
	const cancel = async () =>
		(await demo.fetch(`${path}/${id}/cancel`, post({}))).json();
	expect(await cancel()).toEqual({ id, cancelRequested: true, stopped: false });
	expect(await cancel()).toEqual({
		id,
		cancelRequested: false,
		stopped: false,
	});
	advance(3000);
	expect(await get(id)).toMatchObject({ status: "ERROR", results: [] });
	expect((await demo.fetch(`${path}/${id}/export?format=json`)).status).toBe(
		409,
	);
	expect((await demo.fetch(`${path}/${id}`, { method: "DELETE" })).status).toBe(
		204,
	);
	expect((await demo.fetch(`${path}/${id}`)).status).toBe(404);
	demo.reset();
});

it("turns a Live capture into a report with timing rather than a linked VOD", async () => {
	let time = 0;
	const now = () => time;
	const runtime = createDemoRuntime({ now });
	const routes = createDemoQualityRoutes({
		now,
		runtime,
		json: (value) => Response.json(value),
		readBody: async () => ({}),
		finishedVod: () => false,
	});
	runtime.setFlags({ gpu: false });
	expect(routes.capture(DEMO_LIVE_CHANNEL_ID)).toBe("");
	runtime.setFlags({ gpu: true });
	const id = routes.capture(DEMO_LIVE_CHANNEL_ID);
	time = 1800;
	const url = new URL(`https://demo.invalid${path}/${id}`);
	const report = await (await routes.route(new Request(url), url))?.json();
	expect(report).toMatchObject({
		mode: "LIVE",
		encodingJobId: null,
		status: "FINISHED",
	});
	expect(report.liveResults).toHaveLength(report.results.length);
	const row = report.liveResults[0];
	expect(row.scoring).toMatchObject({
		status: "comparable",
		included: 240,
		missing: 0,
	});
	expect(row.diagnosticFrames[0]).toMatchObject({
		included: true,
		reason: "included",
	});
	const list = new URL(path, url);
	const summary = (
		await (await routes.route(new Request(list), list))?.json()
	)?.items.find((job: { id: string }) => job.id === id);
	expect(summary.liveResults[0]).toEqual({
		...summary.renditionMeans[0],
		scoring: row.scoring,
	});
	const single = new URL(`${url.href}/export?result=${row.id}`);
	const exported = await (
		await routes.route(new Request(single), single)
	)?.json();
	expect(exported.liveResults.map((r: { id: string }) => r.id)).toEqual([
		row.id,
	]);
	expect(report.results[0].comparison.pairs).toEqual({});
	expect(report.results[0].live).toMatchObject({
		fps: 24,
		sourceFrames: 240,
		lowConfidence: false,
	});
});
