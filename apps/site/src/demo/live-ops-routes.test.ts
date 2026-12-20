import { readFileSync } from "node:fs";
import { stepLogSchema } from "@bitovp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkBindings } from "@/app/live/[id]/stream-key-metadata";
import { readChannelHealth } from "@/app/live/channel-health";
import { buildLiveChannelPlan } from "@/app/live/new/build-live-plan";
import { newLiveState } from "@/app/live/new/live-presets";
import { hasCurrentScheduleOutcomeEvidence } from "@/lib/live-runtime/schemas";
import { sampleOnly } from "./admin-plugin";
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

	it("rejects a conflicting second reservation before saving a new channel or assigning the first key", async () => {
		const { get, post, memory, demo } = fixture();
		const path = `/api/live/stream-keys?bitmovinAccountId=${DEMO_ACCOUNT_ID}`;
		const keys = await get(path);
		const initial = await get(channels);
		const plan = demoLivePlan();
		const input = (ids: string[]) => ({
			...plan,
			liveInput: {
				key: plan.liveInput.key,
				kind: "REDUNDANT_RTMP",
				staticIngestPoints: ids.map((streamKeyId, index) => ({
					name: index ? "Backup" : "Primary",
					streamKeyConfiguration: { type: "ASSIGN", streamKeyId },
				})),
			},
		});
		const before = new Map(memory);
		const failed = await post(
			channels,
			{ plan: input([keys.items[0].id, keys.items[2].id]) },
			"failed",
		);
		expect(failed.status).toBe(409);
		expect(await failed.json()).toMatchObject({
			details: { code: "LIVE_STREAM_KEY_IN_USE" },
		});
		expect(await get(channels)).toEqual(initial);
		expect(await get(path)).toEqual(keys);
		expect(memory).toEqual(before);
		const fixed = input([keys.items[0].id, keys.items[1].id]);
		const response = await post(channels, { plan: fixed }, "failed");
		expect(response.status).toBe(201);
		expect(
			await (await post(channels, { plan: fixed }, "failed")).json(),
		).toEqual(await response.json());
		demo.reset();
	});

	it.each([
		"deleted",
		"reassigned",
	])("keeps the prior run stopped and all keys unchanged if its second reservation was %s", async (reason) => {
		const { demo, post, get, open, advance, memory } = fixture();
		const keys = "/api/live/stream-keys";
		const params = `?bitmovinAccountId=${DEMO_ACCOUNT_ID}`;
		const second = (await get(keys + params)).items[1].id;
		const plan = demoLivePlan();
		const fixed = {
			...plan,
			liveInput: {
				key: plan.liveInput.key,
				kind: "REDUNDANT_RTMP",
				staticIngestPoints: [
					{ name: "Primary", streamKeyConfiguration: { type: "GENERATE" } },
					{
						name: "Backup",
						streamKeyConfiguration: { type: "ASSIGN", streamKeyId: second },
					},
				],
			},
		};
		const { id } = await (await post(channels, { plan: fixed })).json();
		const path = `${channels}/${id}`;
		const actions = `${path}/actions`;
		advance(2000);
		expect((await post(actions, { action: "stop" })).ok).toBe(true);
		if (reason === "deleted")
			expect(
				(await demo.fetch(`${keys}/${second}${params}`, { method: "DELETE" }))
					.ok,
			).toBe(true);
		else expect((await post(channels, { plan: fixed })).status).toBe(201);
		const inventory = await get(keys + params);
		const prior = await get(path);
		const before = new Map(memory);
		const start = await post(actions, { action: "start" });
		expect(start.status).toBe(409);
		expect(await start.json()).toMatchObject({
			details: {
				code:
					reason === "deleted"
						? "LIVE_STREAM_KEY_RESELECT"
						: "LIVE_STREAM_KEY_IN_USE",
			},
		});
		expect(await get(keys + params)).toEqual(inventory);
		expect(await get(path)).toEqual(prior);
		expect(memory).toEqual(before);
		expect(await (await open().fetch(path)).json()).toMatchObject({
			status: "STOPPED",
			currentRun: { id: prior.currentRun.id },
		});
		demo.reset();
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

describe("Live demo clock", () => {
	const list = `${channel}/schedules`;
	const program = {
		streamUpAt: time(60),
		programStartAt: time(180),
		programEndAt: time(3600),
		slate: { source: { ...source, key: "samples/demo-slate.ts" } },
	};
	it("fires the next action on the open activity stream without polling, ignoring canceled actions", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		try {
			const { demo, post, advance, open } = fixture();
			await demo.fetch("/api/activity", { signal: controller.signal });
			const cancel = await (
				await post(list, { action: "STOP", fireAt: time(5) })
			).json();
			await demo.fetch(`${list}/${cancel.id}`, { method: "DELETE" });
			await post(list, { action: "STOP", fireAt: time(10) });
			advance(9999);
			vi.advanceTimersByTime(9999);
			expect((await (await open().fetch(channel)).json()).status).toBe(
				"RUNNING",
			);
			advance(1);
			vi.advanceTimersByTime(1);
			// Inspect saved data before any request can perform lazy catch-up.
			expect(
				demo.runtime.read(`live-ops.${DEMO_LIVE_CHANNEL_ID}`, {}),
			).toMatchObject({
				schedules: [
					{ status: "CANCELED" },
					{ status: "FIRED", outcome: "DELIVERED" },
				],
			});
		} finally {
			controller.abort();
			vi.useRealTimers();
		}
	});
	it("publishes a schedule event and a matching channel snapshot when a feeder starts, switches and stops", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		try {
			const { demo, post, advance, get } = fixture();
			const { id } = await (
				await post(channels, {
					plan: demoLivePlan(),
					schedule: { ...program, programFeed: { source } },
				})
			).json();
			const path = `${channels}/${id}`;
			const events = await demo.fetch("/api/activity", {
				signal: controller.signal,
			});
			const [, switchRow, stop] = await get(`${path}/schedules`);
			for (const [elapsed, active, nextId] of [
				[60000, 1, switchRow.id],
				[120000, 1, stop.id],
				[3420000, 0, undefined],
			] as const) {
				advance(elapsed);
				vi.advanceTimersByTime(elapsed);
				const row = await get(path);
				expect(row.health.activeFeeders).toBe(active);
				expect(row.nextSchedule?.id).toBe(nextId);
			}
			controller.abort();
			const frames = (await events.text())
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => JSON.parse(line.slice(6)));
			expect(frames.filter(({ kind }) => kind === "schedule")).toEqual(
				Array(3).fill({ area: "live", kind: "schedule", channelId: id }),
			);
		} finally {
			controller.abort();
			vi.useRealTimers();
		}
	});
	it("replays START and STOP in deadline order once after reload with matching evidence", async () => {
		const { post, advance, open } = fixture();
		await post(`${channel}/actions`, { action: "stop" });
		await post(list, { action: "STOP", fireAt: time(42) });
		await post(list, { action: "START", fireAt: time(20) });
		advance(50000);
		const resumed = open();
		const rows = await (await resumed.fetch(list)).json();
		expect(rows).toMatchObject([
			{
				status: "FIRED",
				firedAt: time(20),
				outcomeEvidenceKind: "PROVIDER_RUNNING",
			},
			{
				status: "FIRED",
				firedAt: time(42),
				outcomeEvidenceKind: "PROVIDER_TERMINAL",
			},
		]);
		expect(rows.every(hasCurrentScheduleOutcomeEvidence)).toBe(true);
		const result = await (await resumed.fetch(channel)).json();
		expect(result).toMatchObject({
			status: "STOPPED",
			nextSchedule: null,
			currentRun: { createdAt: time(20), endedAt: time(42) },
		});
		expect((await (await open().fetch(channel)).json()).currentRun.id).toBe(
			result.currentRun.id,
		);
	});
	it.each([
		true,
		false,
	])("binds program actions at dispatch after a pre-air stop and new airing (file-fed %s)", async (fileFed) => {
		const { post, advance, get, open } = fixture();
		const schedule = fileFed
			? { ...program, programFeed: { source } }
			: program;
		const { id } = await (
			await post(channels, { plan: demoLivePlan(), schedule })
		).json();
		const path = `${channels}/${id}`;
		const rows = `${path}/schedules`;
		const initialSlate = (await get(rows))[0].insertableContentId;
		// An operator STOP targets the live airing, unlike the program's own STOP.
		await post(rows, { action: "STOP", fireAt: time(120) });
		advance(500);
		await post(`${path}/actions`, { action: "stop" });
		advance(9500);
		await post(`${path}/actions`, { action: "start" });
		const run = (await get(path)).currentRun;
		advance(3590000);
		const resumed = open();
		const result = await (await resumed.fetch(path)).json();
		expect(result).toMatchObject({
			status: "STOPPED",
			currentRun: { id: run.id, endedAt: time(3600), programEndAt: time(3600) },
		});
		expect(run.programEndAt).toBe(time(3600));
		const fired = await (await resumed.fetch(rows)).json();
		expect(fired).toMatchObject([
			{
				action: fileFed ? "FEEDER_START" : "SLATE_IN",
				status: "FIRED",
				targetRunId: run.id,
			},
			{ action: "STOP", status: "SKIPPED_STALE_GENERATION" },
			...(fileFed
				? [{ action: "FEEDER_SWITCH", status: "FIRED", targetRunId: run.id }]
				: []),
			{ action: "STOP", status: "FIRED", targetRunId: run.id },
		]);
		if (!fileFed) {
			expect(fired[0].insertableContentId).not.toBe(initialSlate);
			expect(
				(
					await (
						await resumed.fetch(`${path}/insertable-content/scheduled`)
					).json()
				).items,
			).toMatchObject([{ contentId: fired[0].insertableContentId }]);
		}
	});
	it("does not apply an old STOP or timer to the replacement airing", async () => {
		const { get, post, advance } = fixture();
		await post(list, { action: "STOP", fireAt: time(5) });
		await post(`${channel}/auto-shutdown`, {
			runId: (await get(channel)).currentRun.id,
			requestId: crypto.randomUUID(),
			expectedRevision: null,
			configuration: { streamTimeoutMinutes: 20 },
		});
		await post(`${channel}/actions`, { action: "stop" });
		await post(`${channel}/actions`, { action: "start" });
		advance(1200000);
		expect(await get(list)).toMatchObject([
			{
				status: "SKIPPED_STALE_GENERATION",
				outcomeEvidenceKind: "STALE_GENERATION_REFUSAL",
			},
		]);
		expect((await get(channel)).status).toBe("RUNNING");
	});
	it("uses the persisted runtime anchor, honors clearing a cap and applies the configured shutdown", async () => {
		const { demo, post, advance, get, open } = fixture();
		const cap = (maxRunMinutes: number | null) =>
			demo.fetch(channel, {
				method: "PATCH",
				body: JSON.stringify({ maxRunMinutes }),
			});
		const run = (await get(channel)).currentRun;
		const deadline = Date.parse(run.runningSince) + 19 * 60000;
		await cap(19);
		advance(deadline - start - 1);
		expect((await get(channel)).status).toBe("RUNNING");
		await cap(null);
		advance(1);
		expect((await get(channel)).status).toBe("RUNNING");
		await cap(20);
		await post(`${channel}/auto-shutdown`, {
			runId: run.id,
			requestId: crypto.randomUUID(),
			expectedRevision: null,
			configuration: { streamTimeoutMinutes: 20 },
		});
		advance(1200000);
		expect(await (await open().fetch(channel)).json()).toMatchObject({
			status: "STOPPED",
			currentRun: { endedAt: new Date(deadline + 60000).toISOString() },
		});
	});
	it("counts the initial plan timeout once per airing, including across same-run restart and reload", async () => {
		const { post, get, advance, open } = fixture();
		const plan = demoLivePlan();
		plan.start.autoShutdown = { streamTimeoutMinutes: 5 };
		const path = `${channels}/${(await (await post(channels, { plan })).json()).id}`;
		advance(180000);
		const initial = await get(path);
		expect((await post(`${path}/actions`, { action: "restart" })).ok).toBe(
			true,
		);
		advance(119999);
		expect((await get(path)).status).toBe("RUNNING");
		advance(1);
		expect(await get(path)).toMatchObject({
			status: "STOPPED",
			currentRun: { id: initial.currentRun.id, endedAt: time(300) },
		});
		advance(60000);
		expect((await post(`${path}/actions`, { action: "start" })).ok).toBe(true);
		advance(299999);
		expect((await get(path)).status).toBe("RUNNING");
		advance(1);
		expect(await (await open().fetch(path)).json()).toMatchObject({
			status: "STOPPED",
			currentRun: { endedAt: time(660) },
		});
		expect((await get(channel)).status).toBe("RUNNING");
	});
	it("uses the list cap clock only for the demo detail strip, retaining restart identity for ingest", async () => {
		const path = new URL(
			"../../../web/src/app/live/[id]/channel-detail.tsx",
			import.meta.url,
		);
		const source = readFileSync(path, "utf8");
		const { transform } = sampleOnly();
		if (typeof transform !== "function")
			throw new Error("Missing demo transform");
		const result = await Reflect.apply(transform, {}, [
			source,
			path.pathname,
			{},
		]);
		expect(result).toBe(
			source.replace(
				"runStartedAt={run?.runningSince ?? null}",
				"runStartedAt={row.health?.runningSince ?? run?.runningSince ?? null}",
			),
		);
	});
	it("keeps the first RUNNING timestamp for the separate operator cap through restart", async () => {
		const { demo, post, advance, get, open } = fixture();
		const path = `${channels}/${(await (await post(channels, { plan: demoLivePlan() })).json()).id}`;
		advance(2000);
		const initial = await get(path);
		expect(
			(
				await demo.fetch(path, {
					method: "PATCH",
					body: JSON.stringify({ maxRunMinutes: 1 }),
				})
			).ok,
		).toBe(true);
		advance(30000);
		expect((await post(`${path}/actions`, { action: "restart" })).ok).toBe(
			true,
		);
		const end = Date.parse(initial.currentRun.runningSince) + 60000;
		const restored = open();
		const list = (await (await restored.fetch(channels)).json()).items;
		const detail = await (await restored.fetch(path)).json();
		for (const row of [
			detail,
			list.find((item: { id: string }) => item.id === detail.id),
		]) {
			expect(row.currentRun.runningSince).toBe(time(32));
			expect(readChannelHealth(row, start + 32000).remainingMs).toBe(
				end - start - 32000,
			);
		}
		advance(end - start - 32000);
		expect(await get(path)).toMatchObject({
			status: "STOPPED",
			currentRun: { endedAt: new Date(end).toISOString() },
		});
	});
	it("applies only the latest explicit shutdown time and binds it to this run", async () => {
		const { get, post, open, advance } = fixture();
		const runId = (await get(channel)).currentRun.id;
		const update = (
			streamTimeoutMinutes: number,
			expectedRevision: string | null,
		) =>
			post(`${channel}/auto-shutdown`, {
				runId,
				requestId: crypto.randomUUID(),
				expectedRevision,
				configuration: { streamTimeoutMinutes },
			});
		expect((await update(5, null)).ok).toBe(true);
		advance(60000);
		const revision = (await get(`${channel}/auto-shutdown?runId=${runId}`))
			.revision;
		expect((await update(10, revision)).ok).toBe(true);
		advance(240000);
		expect((await get(channel)).status).toBe("RUNNING");
		advance(360000);
		expect(await (await open().fetch(channel)).json()).toMatchObject({
			status: "STOPPED",
			currentRun: { endedAt: time(660) },
		});
	});

	function withReservedKey(key: string) {
		const plan = demoLivePlan();
		return {
			plan: {
				...plan,
				liveInput: {
					key: plan.liveInput.key,
					kind: "REDUNDANT_RTMP",
					staticIngestPoints: [
						{
							name: "Primary",
							streamKeyConfiguration: { type: "ASSIGN", streamKeyId: key },
						},
						{ name: "Backup", streamKeyConfiguration: { type: "GENERATE" } },
					],
				},
			},
		};
	}
	it("hands the same key to another channel when its START coincides with the owner's runtime cap", async () => {
		const { demo, post, advance, get, open } = fixture();
		const keys = `/api/live/stream-keys?bitmovinAccountId=${DEMO_ACCOUNT_ID}`;
		const key = (await get(keys)).items[0].id;
		const create = async () =>
			`${channels}/${(await (await post(channels, withReservedKey(key))).json()).id}`;
		const owner = await create();
		await post(`${owner}/actions`, { action: "stop" });
		const next = await create();
		await post(`${next}/actions`, { action: "stop" });
		advance(2000);
		await post(`${owner}/actions`, { action: "start" });
		expect(
			(
				await demo.fetch(owner, {
					method: "PATCH",
					body: JSON.stringify({ maxRunMinutes: 1 }),
				})
			).ok,
		).toBe(true);
		await post(`${next}/schedules`, { action: "START", fireAt: time(62) });
		advance(60000);
		const resumed = open();
		const inventory = await (await resumed.fetch(keys)).json();
		const row = await (await resumed.fetch(next)).json();
		expect(row.status).toBe("RUNNING");
		expect((await (await resumed.fetch(owner)).json()).status).toBe("STOPPED");
		expect(inventory.items[0]).toMatchObject({
			id: key,
			assignedEncodingId: row.bitmovinEncodingId,
		});
		expect(
			inventory.items.filter((k: { type: string }) => k.type === "TEMPORARY"),
		).toMatchObject([{ assignedEncodingId: row.bitmovinEncodingId }]);
	});
	it("releases static assignments at scheduled stop, and refuses a conflicting scheduled start", async () => {
		const { post, advance, get, open } = fixture();
		const keys = `/api/live/stream-keys?bitmovinAccountId=${DEMO_ACCOUNT_ID}`;
		const key = (await get(keys)).items[0].id;
		const input = withReservedKey(key);
		const path = `${channels}/${(await (await post(channels, input)).json()).id}`;
		await post(`${path}/schedules`, { action: "STOP", fireAt: time(10) });
		await post(`${path}/schedules`, { action: "START", fireAt: time(20) });
		advance(10000);
		expect((await get(keys)).items[0]).toMatchObject({
			id: key,
			status: "UNASSIGNED",
		});
		expect((await post(channels, input)).status).toBe(201);
		const before = await get(keys);
		advance(10000);
		const resumed = open();
		expect(await (await resumed.fetch(keys)).json()).toEqual(before);
		expect(
			await (await resumed.fetch(`${path}/schedules`)).json(),
		).toMatchObject([
			{ status: "FIRED" },
			{ status: "ERROR", outcome: "FAILED", error: "LIVE_STREAM_KEY_IN_USE" },
		]);
		expect((await (await resumed.fetch(path)).json()).status).toBe("STOPPED");
	});
	it("inserts both pre-air and operator slates without claiming playback", async () => {
		const { get, post, advance } = fixture();
		const { id } = await (
			await post(channels, { plan: demoLivePlan(), schedule: program })
		).json();
		const path = `${channels}/${id}`;
		const media = await (
			await post(content, { ...account, content: program.slate })
		).json();
		await post(list, {
			action: "SLATE_IN",
			...account,
			insertableContentId: media.id,
			slateDurationSeconds: 10,
			fireAt: time(15),
		});
		advance(60000);
		for (const [target, seconds] of [
			[channel, 10],
			[path, 120],
		] as const) {
			const [item] = await get(`${target}/schedules`);
			expect(item).toMatchObject({ status: "FIRED", outcome: "SLATE_ARMED" });
			expect(
				(await get(`${target}/insertable-content/scheduled`)).items,
			).toMatchObject([
				{ contentId: item.insertableContentId, durationInSeconds: seconds },
			]);
		}
	});
	it.each([
		true,
		false,
	])("switches from the slate into program and stops at end (GPU %s)", async (gpu) => {
		const { demo, post, advance, open } = fixture();
		const { id } = await (
			await post(channels, {
				plan: demoLivePlan(),
				schedule: { ...program, programFeed: { source } },
			})
		).json();
		demo.runtime.setFlags({ gpu });
		advance(3600000);
		const resumed = open();
		const sessions = await (
			await resumed.fetch(`/api/feeder-sessions?liveChannelId=${id}`)
		).json();
		expect(sessions.items).toMatchObject(
			gpu
				? [
						{
							sourceKey: source.key,
							startedAt: time(180),
							stoppedAt: time(3600),
						},
						{
							sourceKey: program.slate.source.key,
							startedAt: time(60),
							stoppedAt: time(180),
						},
					]
				: [],
		);
		const expected = gpu
			? { status: "FIRED", outcome: "PROCESS_PUSHING" }
			: { status: "ERROR", error: "LOCAL_GPU_DISABLED" };
		expect(
			await (await resumed.fetch(`${channels}/${id}/schedules`)).json(),
		).toMatchObject([
			expected,
			expected,
			{ status: "FIRED", outcome: "DELIVERED" },
		]);
	});
});

describe("Demo program deadlines", () => {
	const schedule = {
		streamUpAt: time(600),
		programStartAt: time(600),
		programEndAt: time(720),
	};
	it.each([
		5, 12,
	])("refuses a %i-minute stream window ending before or at the scheduled end without persisting a channel", async (minutes) => {
		const { post, get, open } = fixture();
		const plan = demoLivePlan();
		const before = (await get(channels)).items.length;
		plan.start.autoShutdown = { streamTimeoutMinutes: minutes };
		expect((await post(channels, { plan, schedule })).status).toBe(422);
		expect((await (await open().fetch(channels)).json()).items).toHaveLength(
			before,
		);
	});
	it("protects the saved programme end even after canceling the automatic STOP", async () => {
		const { post, get, demo, advance } = fixture();
		const created = await post(channels, { plan: demoLivePlan(), schedule });
		const path = `${channels}/${(await created.json()).id}`;
		advance(5000);
		const list = `${path}/schedules`;
		const stop = (await get(list)).find(
			(s: { action: string }) => s.action === "STOP",
		);
		expect(
			(await demo.fetch(`${list}/${stop.id}`, { method: "DELETE" })).ok,
		).toBe(true);
		const before = await get(path);
		expect(before.programEndAt).toBe(schedule.programEndAt);
		const cap = (maxRunMinutes: number) =>
			demo.fetch(path, {
				method: "PATCH",
				body: JSON.stringify({ maxRunMinutes }),
			});
		expect((await cap(10)).status).toBe(422);
		expect((await get(path)).maxRunMinutes).toBe(before.maxRunMinutes);
		expect((await cap(15)).ok).toBe(true);
	});
	it("ends an airing before dispatching a fresh START at its exact deadline", async () => {
		const { post, get, advance, open } = fixture();
		const plan = demoLivePlan();
		plan.start.autoShutdown = { streamTimeoutMinutes: 5 };
		const path = `${channels}/${(await (await post(channels, { plan })).json()).id}`;
		advance(300000);
		expect((await get(path)).status).toBe("STOPPED");
		const list = `${path}/schedules`;
		const arm = (action: string, seconds: number) =>
			post(list, { action, fireAt: time(seconds) });
		expect((await arm("START", 600)).status).toBe(201);
		expect((await arm("START", 900)).status).toBe(201);
		// A duplicate START inside the second airing cannot extend its window.
		expect((await arm("START", 1020)).status).toBe(201);
		expect((await arm("STOP", 1260)).status).toBe(422);
		expect((await arm("STOP", 1080)).status).toBe(201);
		advance(780000);
		const resumed = open();
		expect(await (await resumed.fetch(path)).json()).toMatchObject({
			status: "STOPPED",
			currentRun: { createdAt: time(900), endedAt: time(1080) },
		});
		expect(await (await resumed.fetch(list)).json()).toMatchObject([
			{ status: "FIRED" },
			{ status: "FIRED" },
			{ status: "COMPLETED" },
			{ status: "FIRED" },
		]);
	});
	it("evaluates a future STOP against its own scheduled START after a timeout", async () => {
		const { post, get, demo, advance, open } = fixture();
		const plan = demoLivePlan();
		plan.start.autoShutdown = { streamTimeoutMinutes: 5 };
		const path = `${channels}/${(await (await post(channels, { plan })).json()).id}`;
		advance(300000);
		expect((await get(path)).status).toBe("STOPPED");
		expect(
			(
				await demo.fetch(path, {
					method: "PATCH",
					body: JSON.stringify({ maxRunMinutes: 4 }),
				})
			).ok,
		).toBe(true);
		const arm = (action: string, seconds: number) =>
			post(`${path}/schedules`, { action, fireAt: time(seconds) });
		expect((await arm("START", 600)).status).toBe(201);
		expect((await arm("STOP", 840)).status).toBe(422);
		expect((await arm("STOP", 720)).status).toBe(201);
		advance(420000);
		expect(await (await open().fetch(path)).json()).toMatchObject({
			status: "STOPPED",
			currentRun: { endedAt: time(720) },
		});
	});
	it("accepts a conditional timeout, protects the programme on edits and rejects impossible manual actions only for this airing", async () => {
		const { post, get, demo, advance } = fixture();
		const plan = demoLivePlan();
		plan.start.autoShutdown = {
			streamTimeoutMinutes: 15,
			waitingForFirstConnectTimeoutMinutes: 5,
		};
		const created = await post(channels, { plan, schedule });
		expect(created.status).toBe(201);
		const path = `${channels}/${(await created.json()).id}`;
		advance(5000);
		const before = await get(path);
		expect(
			(
				await demo.fetch(path, {
					method: "PATCH",
					body: JSON.stringify({ maxRunMinutes: 10 }),
				})
			).status,
		).toBe(422);
		expect((await get(path)).maxRunMinutes).toBe(before.maxRunMinutes);
		const list = `${path}/schedules`;
		expect(
			(await post(list, { action: "STOP", fireAt: time(900) })).status,
		).toBe(422);
		expect(
			(await post(list, { action: "START", fireAt: time(960) })).status,
		).toBe(201);
		expect(
			(await get(list)).filter((x: { action: string }) => x.action === "STOP"),
		).toHaveLength(1);
	});
});
