import { stepLogSchema } from "@bitovp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkBindings } from "@/app/live/[id]/stream-key-metadata";
import { buildLiveChannelPlan } from "@/app/live/new/build-live-plan";
import { newLiveState } from "@/app/live/new/live-presets";
import {
	DEMO_ACCOUNT_ID,
	DEMO_BUCKET,
	DEMO_LIVE_CHANNEL_ID,
	DEMO_STORAGE_ID,
	demoLivePlan,
} from "./fixtures";
import { createDemoTransport } from "./transport";

const channels = "/api/live-channels";
const channel = `${channels}/${DEMO_LIVE_CHANNEL_ID}`;
const content = `${channel}/insertable-content`;
const account = { bitmovinAccountId: DEMO_ACCOUNT_ID };
const source = {
	credentialId: DEMO_STORAGE_ID,
	bucket: DEMO_BUCKET,
	key: "samples/bbb-10s-1080p.mp4",
};
const start = Date.parse("2026-12-20T00:00:00Z");
const time = (seconds: number) =>
	new Date(start + seconds * 1000).toISOString();
function fixture() {
	let now = start;
	const memory = new Map<string, string>();
	const assetFetch = vi.fn<typeof fetch>();
	const open = () =>
		createDemoTransport({
			now: () => now,
			assetFetch,
			storage: {
				getItem: (key) => memory.get(key) ?? null,
				setItem: (key, value) => {
					memory.set(key, value);
				},
				removeItem: (key) => {
					memory.delete(key);
				},
			},
		});
	const demo = open();
	return {
		demo,
		open,
		assetFetch,
		memory,
		advance: (ms: number) => {
			now += ms;
		},
		get: async (path: string) => (await demo.fetch(path)).json(),
		post: (path: string, data: unknown, key?: string) =>
			demo.fetch(path, {
				method: "POST",
				headers: key ? { "Idempotency-Key": key } : {},
				body: JSON.stringify(data),
			}),
	};
}
afterEach(() => vi.unstubAllGlobals());

describe("browser-only Live operations", () => {
	it("derives program and pre-air slate rows, preserves the original idempotency key and cancels a reservation", async () => {
		const { post, get, demo, open } = fixture();
		const plan = demoLivePlan();
		const schedule = {
			streamUpAt: time(60),
			programStartAt: time(180),
			programEndAt: time(3600),
			slate: { source: { ...source, key: "samples/demo-slate.ts" } },
		};
		const { id } = await (
			await post(channels, { plan, schedule }, "slot")
		).json();
		const path = `${channels}/${id}`;
		const next = await get(path);
		expect(next).toMatchObject({
			streamUpAt: time(60),
			programStartAt: time(180),
			programEndAt: time(3600),
			maxRunMinutes: 90,
			nextSchedule: { action: "SLATE_IN" },
		});
		expect(
			await (await post(channels, { plan, schedule }, "slot")).json(),
		).toEqual({ id });
		expect((await post(channels, { plan }, "slot")).status).toBe(409);
		const list = `${path}/schedules`;
		const rows = await get(list);
		expect(rows).toMatchObject([
			{
				action: "SLATE_IN",
				status: "ARMED",
				fireAt: time(60),
				slateDurationSeconds: 120,
			},
			{ action: "STOP", fireAt: time(3600) },
		]);
		expect(
			(await demo.fetch(`${list}/${rows[0].id}`, { method: "DELETE" })).ok,
		).toBe(true);
		expect((await (await open().fetch(list)).json())[0].status).toBe(
			"CANCELED",
		);
		expect((await get(path)).nextSchedule.action).toBe("STOP");
		const auto = await post(list, {
			action: "START",
			autoLeadTime: true,
			airAt: time(7200),
		});
		expect(await auto.json()).toMatchObject({
			fireAt: time(6900),
			autoLead: { source: "DEFAULT", leadSeconds: 300 },
		});
		demo.runtime.setFlags({ gpu: false });
		const fed = { ...schedule, programFeed: { source } };
		expect((await post(channels, { plan, schedule: fed })).status).toBe(409);
		demo.runtime.setFlags({ gpu: true });
		const second = await (await post(channels, { plan, schedule: fed })).json();
		expect(await get(`${channels}/${second.id}/schedules`)).toMatchObject([
			{ action: "FEEDER_START" },
			{ action: "FEEDER_SWITCH" },
			{ action: "STOP" },
		]);
	});

	it("binds manual cues, RTMP and ESAM to the current run and keeps payloads out of session storage", async () => {
		const { post, get, memory, open, assetFetch } = fixture();
		const actions = `${channel}/actions`;
		const row = await get(channel);
		const runId = row.currentRun.id;
		const hls = stepLogSchema
			.parse(row.stepLog)
			.find((s) => s.kind === "CREATE_MANIFEST_HLS")?.resourceId;
		expect(hls).toBeDefined();
		const cue = {
			action: "scte35",
			expectedRunId: runId,
			requestId: crypto.randomUUID(),
			manifestIds: [hls],
			cueDuration: 32,
		};
		expect((await post(actions, cue)).ok).toBe(true);
		expect((await post(actions, cue)).ok).toBe(true);
		expect((await post(actions, { ...cue, cueDuration: 12 })).status).toBe(409);
		expect(
			(await post(actions, { ...cue, manifestIds: ["missing"] })).status,
		).toBe(400);
		const points = {
			action: "update-rtmp-ingest",
			runId,
			requestId: crypto.randomUUID(),
			pointIndexes: [1],
		};
		expect((await post(actions, points)).ok).toBe(true);
		expect((await post(actions, { ...points, pointIndexes: [5] })).status).toBe(
			400,
		);
		const esam = `${channel}/esam-media-point`;
		const point = {
			...account,
			expectedRunId: runId,
			mediaPoint: { signals: [{ binary: "RHVtbXlQYXlsb2Fk" }] },
		};
		expect((await post(esam, point)).ok).toBe(true);
		const result = await (await open().fetch(channel)).json();
		expect(result.demoOperations).toMatchObject({
			hlsSelected: true,
			cue: { cueDuration: 32 },
			pointIndexes: [1],
			esamSignals: 1,
		});
		const log = stepLogSchema.parse(result.currentRun.stepLog);
		expect(log.filter((step) => step.kind === "SCTE35_CUE")).toHaveLength(1);
		expect(log.at(-1)).toMatchObject({
			kind: "ESAM_MEDIA_POINT",
			payload: { signalCount: 1 },
		});
		expect([...memory.values()].join("")).not.toContain("RHVtbXlQYXlsb2Fk");
		await post(actions, { action: "stop" });
		await post(actions, { action: "start" });
		expect((await post(actions, cue)).status).toBe(409);
		expect((await post(esam, point)).status).toBe(409);
		expect((await get(channel)).demoOperations.cue).toBeUndefined();
		expect((await get(`${channel}/runs`)).runs[1].stepLog.at(-1).kind).toBe(
			"ESAM_MEDIA_POINT",
		);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("checks the DVR fence and saves update receipts with a server-clock timer", async () => {
		const { get, post, advance } = fixture();
		const row = await get(channel);
		const runId = row.currentRun.id;
		const path = `${channel}/auto-shutdown`;
		const requestId = crypto.randomUUID();
		const timer = {
			runId,
			requestId,
			expectedRevision: null,
			configuration: { streamTimeoutMinutes: 20 },
		};
		expect((await post(path, timer)).ok).toBe(true);
		expect(
			(await post(path, { ...timer, requestId: crypto.randomUUID() })).status,
		).toBe(409);
		expect(
			await get(`${path}?runId=${runId}&requestId=${requestId}`),
		).toMatchObject({
			configuration: timer.configuration,
			receipt: { scheduledShutdownAt: time(1200) },
			request: {
				state: "ACKED",
				key: `manual:auto-shutdown:${DEMO_LIVE_CHANNEL_ID}:${requestId}`,
			},
		});
		const target = {
			runId,
			encodingId: row.bitmovinEncodingId,
			generation: row.liveEffectFenceVersion,
		};
		const reset = { action: "reset-timeshift", target, offsetInSeconds: 2 };
		const actions = `${channel}/actions`;
		expect((await post(actions, reset)).ok).toBe(true);
		expect(
			(await post(actions, { ...reset, target: { ...target, generation: 2 } }))
				.status,
		).toBe(409);
		expect((await get(channel)).demoOperations.resets).toMatchObject({
			archive: false,
			count: 1,
		});
		const state = newLiveState("live-archive-mp4", "live/demo");
		state.accountId = DEMO_ACCOUNT_ID;
		state.output.credentialId = DEMO_STORAGE_ID;
		state.output.bucket = DEMO_BUCKET;
		const created = await post(channels, { plan: buildLiveChannelPlan(state) });
		expect(created.status).toBe(201);
		const path2 = `${channels}/${(await created.json()).id}`;
		advance(2000);
		const next = await get(path2);
		const archive = await post(`${path2}/actions`, {
			...reset,
			target: {
				runId: next.currentRun.id,
				encodingId: next.bitmovinEncodingId,
				generation: next.liveEffectFenceVersion,
			},
			shiftProgressiveMuxingStartPosition: true,
		});
		expect(archive.status).toBe(202);
		expect((await get(path2)).demoOperations.resets.archive).toBe(true);
	});

	it("keeps direct image and TS registration on CPU, and makes normalized MP4 available only after asynchronous completion", async () => {
		const { demo, get, post, advance, open } = fixture();
		demo.runtime.setFlags({ gpu: false });
		const register = (key: string) =>
			post(content, { ...account, content: { source: { ...source, key } } });
		const image = await (await register("samples/demo-slate.jpg")).json();
		const clip = await (await register("samples/demo-slate.ts")).json();
		expect([image.status, clip.status]).toEqual(["READY", "READY"]);
		expect(
			await (await post(`${content}/preflight`, { ...account, source })).json(),
		).toMatchObject({ preparation: { action: "NORMALIZE" } });
		expect((await register(source.key)).status).toBe(409);
		expect((await get(`${content}/normalizations`)).items).toEqual([]);
		demo.runtime.setFlags({ gpu: true });
		const accepted = await register(source.key);
		expect(accepted.status).toBe(202);
		expect((await accepted.json()).normalization.status).toBe("QUEUED");
		advance(900);
		expect((await get(`${content}/normalizations`)).items[0].status).toBe(
			"NORMALIZING",
		);
		expect((await get(content)).items).toHaveLength(2);
		advance(900);
		const done = await (await open().fetch(`${content}/normalizations`)).json();
		expect(done.items[0]).toMatchObject({ status: "READY", normalized: true });
		const [converted] = (await get(content)).items;
		expect(converted.id).toBe(done.items[0].insertableContentId);
		const schedule = (
			contentId: string,
			durationInSeconds?: number,
			runAt?: string,
		) =>
			post(`${content}/schedule`, {
				...account,
				requestId: crypto.randomUUID(),
				schedule: { contentId, durationInSeconds, runAt },
			});
		expect((await schedule(image.id)).status).toBe(400);
		expect((await schedule(image.id, 5)).ok).toBe(true);
		const future = await (await schedule(clip.id, 10, time(100))).json();
		expect((await post(`${content}/stop`, account)).ok).toBe(true);
		expect((await get(`${content}/scheduled`)).items).toMatchObject([
			{ status: "SCHEDULED" },
			{ status: "DESCHEDULED" },
		]);
		expect(
			(
				await demo.fetch(
					`${content}/schedule/${future.id}?contentId=${clip.id}&bitmovinAccountId=${DEMO_ACCOUNT_ID}`,
					{ method: "DELETE" },
				)
			).ok,
		).toBe(true);
		const manual = await post(`${channel}/schedules`, {
			...account,
			action: "SLATE_IN",
			fireAt: time(600),
			insertableContentId: converted.id,
			slateDurationSeconds: 30,
		});
		expect(await manual.json()).toMatchObject({
			action: "SLATE_IN",
			status: "ARMED",
		});
		demo.reset();
		expect((await get(content)).items).toEqual([]);
	});

	it("separates generated and reserved push keys, rejecting stale feeds after a switch of channel or airing", async () => {
		const { get, post, demo, memory, advance, assetFetch } = fixture();
		vi.stubGlobal("fetch", demo.fetch);
		const keys = "/api/live/stream-keys";
		const reservedId = (
			await get(
				`${keys}?bitmovinAccountId=${DEMO_ACCOUNT_ID}&status=UNASSIGNED`,
			)
		).items[0].id;
		const points = [
			{
				name: "Primary",
				streamKeyConfiguration: {
					type: "ASSIGN" as const,
					streamKeyId: reservedId,
				},
			},
			{ name: "Backup", streamKeyConfiguration: { type: "GENERATE" as const } },
		];
		const plan = demoLivePlan();
		const fixed = {
			...plan,
			liveInput: {
				key: plan.liveInput.key,
				kind: "REDUNDANT_RTMP",
				staticIngestPoints: points,
			},
		};
		const { id } = await (await post(channels, { plan: fixed })).json();
		advance(2000);
		const path = `${channels}/${id}`;
		const encodingId = (await get(path)).bitmovinEncodingId;
		const bindings = await checkBindings(
			DEMO_ACCOUNT_ID,
			encodingId,
			points,
			new AbortController().signal,
		);
		expect(bindings.state).toBe("ready");
		const list = await get(
			`${keys}?bitmovinAccountId=${DEMO_ACCOUNT_ID}&assignedEncodingId=${encodingId}`,
		);
		expect(list.items).toHaveLength(2);
		const temporary = list.items.find(
			(item: { type: string }) => item.type === "TEMPORARY",
		);
		expect(temporary).not.toHaveProperty("value");
		const revealed = await get(
			`${keys}/${temporary.id}?bitmovinAccountId=${DEMO_ACCOUNT_ID}`,
		);
		const feed = (liveChannelId: string) =>
			post("/api/feeder-sessions", {
				liveChannelId,
				source,
				protocol: "RTMP",
				target: {
					url: "rtmps://ingest.example.invalid/live",
					streamKey: revealed.value,
				},
			});
		expect((await feed(id)).status).toBe(201);
		expect((await feed(DEMO_LIVE_CHANNEL_ID)).ok).toBe(false);
		await post(`${path}/actions`, { action: "stop" });
		await post(`${path}/actions`, { action: "start" });
		expect((await feed(id)).ok).toBe(false);
		expect(
			(
				await get(
					`${keys}?bitmovinAccountId=${DEMO_ACCOUNT_ID}&assignedEncodingId=${encodingId}`,
				)
			).items,
		).toEqual([]);
		expect([...memory.values()].join("")).not.toContain(revealed.value);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("gates VMAF by capability and file input, and publishes just one stopped Live-to-VOD job", async () => {
		const { post, get, demo, advance, assetFetch } = fixture();
		const capture = () =>
			post(`${channel}/capture-vmaf`, { windowSeconds: 20 });
		demo.runtime.setFlags({ gpu: false });
		expect((await capture()).status).toBe(409);
		demo.runtime.setFlags({ gpu: true, qcVmaf: false });
		expect((await capture()).status).toBe(409);
		demo.runtime.setFlags({ qcVmaf: true });
		const report = await (await capture()).json();
		advance(1800);
		expect(await get(`/api/vmaf-jobs/${report.id}`)).toMatchObject({
			mode: "LIVE",
			status: "FINISHED",
		});
		const published = () =>
			post(`${channel}/live-to-vod`, { manifests: ["HLS"] });
		expect((await published()).status).toBe(409);
		await post(`${channel}/actions`, { action: "stop" });
		expect((await capture()).status).toBe(409);
		const result = await published();
		expect(result.status).toBe(202);
		expect((await published()).status).toBe(409);
		const { id } = await result.json();
		expect((await get(channel)).liveToVod).toMatchObject({
			status: "RUNNING",
			families: [{ type: "HLS", status: "PENDING" }],
		});
		advance(800);
		expect((await get(channel)).liveToVod.families[0].status).toBe("RUNNING");
		advance(1000);
		expect((await get(channel)).liveToVod).toMatchObject({
			status: "FINISHED",
			families: [{ type: "HLS", status: "FINISHED" }],
		});
		expect((await get(`/api/encoding-jobs/${id}`)).name).toContain(
			"Live-to-VOD",
		);
		expect(assetFetch).not.toHaveBeenCalled();
	});
});
