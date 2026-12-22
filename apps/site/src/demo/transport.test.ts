import { encodingPlanSchema, VMAF_SCORING_VERSION } from "@bitovp/core";
import { buildPlan, tryImportPresetIntoWizard } from "@bitovp/core/wizard";
import { describe, expect, it, vi } from "vitest";
import type { HeartbeatHistoryResponse } from "@/app/api/live-channels/[id]/heartbeats/route";
import type { RunHealthResponse } from "@/app/api/live-channels/[id]/runs/[runId]/health/route";
import type { HeartbeatLogResponse } from "@/app/api/live-channels/[id]/runs/[runId]/heartbeats/route";
import { buildLiveChannelPlan } from "@/app/live/new/build-live-plan";
import {
	LIVE_PRESETS,
	newLiveState,
	PRESET_PROVIDER,
} from "@/app/live/new/live-presets";
import { canonicalCreateRequestJson } from "@/lib/creation-submission-contract";
import { sha256 } from "@/lib/creation-submission-digest";
import { relaySourcePrefix } from "@/lib/live-delivery";
import {
	DEMO_ACCOUNT_ID,
	DEMO_BUCKET,
	DEMO_GENERIC_S3_ID,
	DEMO_LIVE_CHANNEL_ID,
	DEMO_STORAGE_ID,
	DEMO_VMAF_JOB_ID,
	DEMO_VOD_JOB_ID,
	demoHeartbeatHistory,
	demoLivePlan,
	demoVodPlan,
} from "./fixtures";
import { createDemoTransport, DEMO_STORAGE_KEY } from "./transport";

function memoryStorage(initial?: string) {
	const entries = new Map<string, string>();
	if (initial !== undefined) entries.set(DEMO_STORAGE_KEY, initial);
	return {
		getItem: (key: string) => entries.get(key) ?? null,
		setItem: (key: string, value: string) => {
			entries.set(key, value);
		},
		removeItem: (key: string) => {
			entries.delete(key);
		},
	};
}

const origin = "https://example.github.io";
const initialTime = Date.parse("2026-10-19T06:00:00.000Z");

function fixture(initial?: string) {
	let time = initialTime;
	const storage = memoryStorage(initial);
	const assetFetch = vi
		.fn<typeof fetch>()
		.mockResolvedValue(new Response("asset"));
	const options = {
		storage,
		now: () => time,
		origin,
		assetBase: "/bitovp/",
		assetFetch,
	};
	return {
		storage,
		assetFetch,
		options,
		transport: createDemoTransport(options),
		advance(milliseconds: number) {
			time += milliseconds;
		},
	};
}

const post = (value: unknown, requestKey?: string): RequestInit => ({
	method: "POST",
	body: JSON.stringify(value),
	headers: requestKey ? { "Idempotency-Key": requestKey } : undefined,
});

describe("isolated demo transport", () => {
	it("inspects a Live receipt after a reload without creating another channel", async () => {
		const { transport, storage, options, assetFetch } = fixture();
		const path = "/api/live-channels";
		const body = { plan: demoLivePlan() };
		const requestDigest = await sha256(canonicalCreateRequestJson(body));
		const lookup = { mode: "inspectLiveCreation", requestDigest };
		const key = "saved-demo-creation";
		const created = await (await transport.fetch(path, post(body, key))).json();
		const reload = createDemoTransport(options);
		const saved = storage.getItem(DEMO_STORAGE_KEY);
		expect((await reload.fetch(path, post(lookup, "other"))).status).toBe(404);
		expect(
			(
				await reload.fetch(
					path,
					post({ ...lookup, requestDigest: "b".repeat(64) }, key),
				)
			).status,
		).toBe(409);
		expect(
			(await reload.fetch(path, post({ ...lookup, ...body }, key))).status,
		).toBe(400);
		expect(await (await reload.fetch(path, post(lookup, key))).json()).toEqual({
			id: created.id,
		});
		expect(storage.getItem(DEMO_STORAGE_KEY)).toBe(saved);
		expect(assetFetch).not.toHaveBeenCalled();
	});
	it("paginates fictitious reserved keys and inspects or adds metadata only in this demo session", async () => {
		const { transport, assetFetch, storage } = fixture();
		const path = "/api/live/stream-keys";
		const list = async (offset = 0, limit = 20) => {
			const query = new URLSearchParams({
				bitmovinAccountId: DEMO_ACCOUNT_ID,
				type: "RESERVED",
				offset: String(offset),
				limit: String(limit),
			});
			return (await transport.fetch([path, query].join("?"))).json();
		};
		const send = (data: Record<string, unknown>) =>
			transport.fetch(
				path,
				post({ bitmovinAccountId: DEMO_ACCOUNT_ID, ...data }),
			);
		const initial = await list();
		expect(
			initial.items.map((item: { status: string }) => item.status),
		).toEqual(["UNASSIGNED", "UNASSIGNED", "ASSIGNED"]);
		expect((await list(1, 1)).items).toEqual([initial.items[1]]);
		expect(initial.items[2].assignedEncodingId).toBeTruthy();
		const reserve = { mode: "reserveForLive", name: "Preview only" };
		expect((await send({ ...reserve, value: "forbidden" })).status).toBe(400);
		expect(
			(await send({ ...reserve, bitmovinAccountId: crypto.randomUUID() }))
				.status,
		).toBe(400);
		const made = await send(reserve);
		expect(made.status).toBe(201);
		const added = await made.json();
		expect(added).toMatchObject({ name: "Preview only", status: "UNASSIGNED" });
		expect((await list()).items).toEqual([added, ...initial.items]);
		for (const key of [added, ...initial.items]) {
			expect(key.type).toBe("RESERVED");
			expect(key).not.toHaveProperty("value");
			expect(
				await (
					await send({ mode: "inspectForLive", streamKeyId: key.id })
				).json(),
			).toEqual(key);
		}
		expect(
			(await send({ mode: "inspectForLive", streamKeyId: crypto.randomUUID() }))
				.status,
		).toBe(404);
		expect(storage.getItem(DEMO_STORAGE_KEY)).toBeNull();
		transport.reset();
		expect(await list()).toEqual(initial);
		expect(assetFetch).not.toHaveBeenCalled();
	});
	it.each(
		LIVE_PRESETS,
	)("runs %s with the sample parent and demo credentials without contacting a provider", async (preset) => {
		const { transport, assetFetch } = fixture();
		const state = newLiveState(preset, "live/sample");
		state.accountId = DEMO_ACCOUNT_ID;
		const credentials = await (
			await transport.fetch("/api/credentials")
		).json();
		const provider = PRESET_PROVIDER[preset] ?? "AWS_S3";
		const chosen = credentials.find(
			(c: { provider: string }) => c.provider === provider,
		);
		expect(chosen).toBeTruthy();
		state.output.credentialId = chosen.id;
		state.output.bucket = DEMO_BUCKET;
		if (state.inputKind === "RTMP" || state.inputKind === "SRT")
			state.start.streamKey = "demo";
		if (!PRESET_PROVIDER[preset])
			expect(state.output.basePath).toBe(["live/sample", preset].join("/"));
		const created = await transport.fetch(
			"/api/live-channels",
			post({ plan: buildLiveChannelPlan(state) }),
		);
		expect(created.status).toBe(201);
		expect(assetFetch).not.toHaveBeenCalled();
	});
	it("delivers simulated job transitions through the activity stream without contacting a provider", async () => {
		vi.useFakeTimers();
		const { transport, assetFetch, advance } = fixture();
		const abort = new AbortController();
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		try {
			const created = await transport.fetch(
				"/api/encoding-jobs",
				post({ plan: demoVodPlan() }),
			);
			const { id } = await created.json();
			const response = await transport.fetch("/api/activity", {
				signal: abort.signal,
			});
			expect(response.headers.get("Content-Type")).toBe("text/event-stream");
			reader = response.body?.getReader();
			if (!reader) throw new Error("Missing demo stream");
			const decode = (value: Uint8Array | undefined) =>
				new TextDecoder().decode(value);
			expect(decode((await reader.read()).value)).toContain("event: ready");
			for (const [delay, status] of [
				[1_200, "RUNNING"],
				[6_800, "FINISHED"],
			] as const) {
				advance(delay);
				await vi.advanceTimersByTimeAsync(delay);
				expect(decode((await reader.read()).value)).toContain('"area":"vod"');
				expect(
					await (await transport.fetch(`/api/encoding-jobs/${id}`)).json(),
				).toMatchObject({ status });
			}
			expect(assetFetch).not.toHaveBeenCalled();
		} finally {
			abort.abort();
			await reader?.cancel();
			vi.useRealTimers();
		}
	});

	it("keeps the sample's account and storage selectable through the real copy mapper", async () => {
		const { transport } = fixture();
		const row = await (
			await transport.fetch(`/api/encoding-jobs/${DEMO_VOD_JOB_ID}`)
		).json();
		const mapped = tryImportPresetIntoWizard(row.plan);
		expect(mapped.ok).toBe(true);
		if (!mapped.ok)
			throw new Error("The demo sample must open in the production copy form");
		expect(mapped.state.accountId).toBe(DEMO_ACCOUNT_ID);
		expect(mapped.state.inputFiles[0]?.credentialId).toBe(DEMO_STORAGE_ID);
		expect(mapped.state.output.credentialId).toBe(DEMO_STORAGE_ID);
		expect(encodingPlanSchema.parse(buildPlan(mapped.state))).toEqual(row.plan);
		const created = await transport.fetch(
			"/api/encoding-jobs",
			post({ plan: buildPlan(mapped.state) }),
		);
		expect(created.status).toBe(201);
	});

	it("adds Heartbeat observations while subscribed and freezes the log at the simulated stop", async () => {
		vi.useFakeTimers();
		const { transport, assetFetch, advance } = fixture();
		const abort = new AbortController();
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		const channelPath = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`;
		try {
			expect(vi.getTimerCount()).toBe(0);
			const response = await transport.fetch("/api/activity", {
				signal: abort.signal,
			});
			reader = response.body?.getReader();
			if (!reader) throw new Error("Missing demo stream");
			const decode = (data: Uint8Array | undefined) =>
				new TextDecoder().decode(data);
			expect(decode((await reader.read()).value)).toContain("event: ready");
			expect(vi.getTimerCount()).toBe(1);
			const initial = await (await transport.fetch(channelPath)).json();
			const logPath = `${channelPath}/runs/${initial.currentRun.id}/heartbeats?limit=200`;
			const readLog = async (): Promise<HeartbeatLogResponse> =>
				(await transport.fetch(logPath)).json();
			let prior = await readLog();
			for (let index = 0; index < 2; index += 1) {
				advance(30_000);
				await vi.advanceTimersByTimeAsync(30_000);
				const message = decode((await reader.read()).value);
				expect(message).toContain('"kind":"heartbeat"');
				expect(message).toContain(DEMO_LIVE_CHANNEL_ID);
				const row = await (await transport.fetch(channelPath)).json();
				expect(row.currentRun.lastHeartbeatAt).toBe(
					new Date(initialTime + (index + 1) * 30_000).toISOString(),
				);
				const current = await readLog();
				expect(current.rows).toHaveLength(prior.rows.length + 1);
				expect(current.rows.slice(0, -1)).toEqual(prior.rows);
				expect(current.rows.at(-1)?.at).toBe(row.currentRun.lastHeartbeatAt);
				prior = current;
			}
			await transport.fetch(`${channelPath}/actions`, post({ action: "stop" }));
			expect(vi.getTimerCount()).toBe(0);
			const stoppedNotice = await Promise.race([
				reader.read(),
				Promise.resolve({ value: undefined }),
			]);
			expect(decode(stoppedNotice.value)).toContain('"kind":"channel"');
			const final = await readLog();
			expect(final.run.summary?.sampleCount).toBe(final.rows.length);
			expect(final.run.endedAt).toBe(
				new Date(initialTime + 60_000).toISOString(),
			);
			advance(120_000);
			await vi.advanceTimersByTimeAsync(120_000);
			expect(await readLog()).toEqual(final);
			await transport.fetch(
				`${channelPath}/actions`,
				post({ action: "start" }),
			);
			expect(vi.getTimerCount()).toBe(1);
			abort.abort();
			expect(vi.getTimerCount()).toBe(0);
			expect(assetFetch).not.toHaveBeenCalled();
		} finally {
			abort.abort();
			await reader?.cancel();
			vi.useRealTimers();
		}
	});
	it("keeps stopped trend and health reads anchored to the exact run's end", async () => {
		const { transport, advance, assetFetch, options } = fixture();
		const channelPath = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`;
		const channel = await (await transport.fetch(channelPath)).json();
		const runId: string = channel.currentRun.id;
		const trendPath = `${channelPath}/heartbeats?runId=${runId}`;
		const healthPath = `${channelPath}/runs/${runId}/health`;
		const logPath = `${channelPath}/runs/${runId}/heartbeats`;
		const receiptsPath = `${channelPath}/runs/${runId}/heartbeat-receipts`;
		const trend = async (): Promise<HeartbeatHistoryResponse> =>
			(await transport.fetch(trendPath)).json();
		const health = async (): Promise<RunHealthResponse> =>
			(await transport.fetch(healthPath)).json();

		advance(60_000);
		const endMs = initialTime + 60_000;
		expect(
			(
				await transport.fetch(
					`${channelPath}/actions`,
					post({ action: "stop" }),
				)
			).ok,
		).toBe(true);
		const stoppedTrend = await trend();
		const stoppedHealth = await health();
		const stoppedLog = await (await transport.fetch(logPath)).json();
		expect(stoppedTrend.points.at(-1)?.at).toBe(new Date(endMs).toISOString());
		expect(stoppedHealth.latest?.atMs).toBe(endMs);
		expect(stoppedHealth.timeline.window.endMs).toBe(endMs);

		advance(180_000);
		expect(await trend()).toEqual(stoppedTrend);
		expect(await health()).toEqual(stoppedHealth);
		expect(
			await (await transport.fetch(`${channelPath}/heartbeats`)).json(),
		).toEqual(stoppedTrend);
		expect(stoppedHealth.points.every((point) => point.atMs <= endMs)).toBe(
			true,
		);
		expect(
			stoppedHealth.timeline.events.every((event) => event.atMs <= endMs),
		).toBe(true);
		expect(
			stoppedTrend.points.every((point) => Date.parse(point.at) <= endMs),
		).toBe(true);
		const otherRun = "00000000-0000-4000-8000-000000000999";
		const unowned = await transport.fetch(
			`${channelPath}/heartbeats?runId=${otherRun}`,
		);
		expect(await unowned.json()).toMatchObject({ points: [] });
		expect(
			(await transport.fetch(`${channelPath}/runs/${otherRun}/health`)).status,
		).toBe(404);

		expect(
			(
				await transport.fetch(
					`${channelPath}/actions`,
					post({ action: "start" }),
				)
			).ok,
		).toBe(true);
		advance(30_000);
		const started = await (await transport.fetch(channelPath)).json();
		expect(started.currentRun.id).not.toBe(runId);
		expect(started.currentRun.seq).toBe(channel.currentRun.seq + 1);
		expect(started.currentRun.bitmovinEncodingId).not.toBe(
			channel.currentRun.bitmovinEncodingId,
		);
		const startedTrend: HeartbeatHistoryResponse = await (
			await transport.fetch(
				`${channelPath}/heartbeats?runId=${started.currentRun.id}`,
			)
		).json();
		expect(startedTrend.points).toHaveLength(2);
		expect(startedTrend.points[0]?.at).toBe(started.currentRun.createdAt);

		const restored = createDemoTransport(options);
		const { runs } = await (await restored.fetch(`${channelPath}/runs`)).json();
		expect(runs).toMatchObject([
			{ id: started.currentRun.id, seq: 2, status: "RUNNING", endedAt: null },
			{
				id: runId,
				seq: 1,
				status: "STOPPED",
				endedAt: new Date(endMs).toISOString(),
			},
		]);
		expect(await (await restored.fetch(trendPath)).json()).toEqual(
			stoppedTrend,
		);
		expect(await (await restored.fetch(healthPath)).json()).toEqual(
			stoppedHealth,
		);
		expect(await (await restored.fetch(logPath)).json()).toEqual(stoppedLog);
		expect(await (await restored.fetch(receiptsPath)).json()).toEqual({
			run: { id: runId, status: "STOPPED" },
			rows: [],
		});
		const currentLogPath = `${channelPath}/runs/${started.currentRun.id}/heartbeats`;
		expect(
			(
				await restored.fetch(
					`${currentLogPath}?cursor=${stoppedLog.rows[0]?.id}`,
				)
			).status,
		).toBe(400);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("keeps a legacy saved stopped run stable across reloads without writes", async () => {
		const id = "e77efb7c-5f32-40ad-873b-5cc6deeea504";
		const saved = {
			version: 2,
			entries: [
				{
					id,
					kind: "live",
					plan: demoLivePlan(),
					status: "STOPPED",
					createdAt: initialTime - 120_000,
					runCreatedAt: initialTime - 90_000,
				},
			],
		};
		const { transport, advance, options } = fixture(JSON.stringify(saved));
		const channelPath = `/api/live-channels/${id}`;
		const healthPath = `${channelPath}/runs/${id}/health`;
		const trendPath = `${channelPath}/heartbeats?runId=${id}`;
		const first = await (await transport.fetch(healthPath)).json();
		const firstTrend = await (await transport.fetch(trendPath)).json();
		const firstChannel = await (await transport.fetch(channelPath)).json();
		expect(first.timeline.window.endMs).toBe(
			Date.parse(firstChannel.currentRun.endedAt),
		);

		advance(180_000);
		const restored = createDemoTransport(options);
		expect(await (await restored.fetch(healthPath)).json()).toEqual(first);
		expect(await (await restored.fetch(trendPath)).json()).toEqual(firstTrend);
		const restoredChannel = await (await restored.fetch(channelPath)).json();
		expect(restoredChannel.currentRun.endedAt).toBe(
			firstChannel.currentRun.endedAt,
		);
		expect(
			(
				await restored.fetch(
					`${channelPath}/actions`,
					post({ action: "start" }),
				)
			).status,
		).toBe(200);
		const reloadedAfterStart = createDemoTransport(options);
		const { runs } = await (
			await reloadedAfterStart.fetch(`${channelPath}/runs`)
		).json();
		expect(runs).toMatchObject([
			{ seq: 2, status: "RUNNING" },
			{
				id,
				seq: 1,
				status: "STOPPED",
				endedAt: firstChannel.currentRun.endedAt,
			},
		]);
		expect(await (await reloadedAfterStart.fetch(healthPath)).json()).toEqual(
			first,
		);
	});

	it.each([
		0, 8_000,
	])("bounds health and trend to a demo run stopped after %i ms", async (elapsed) => {
		const { transport, advance, options } = fixture();
		const created = await transport.fetch(
			"/api/live-channels",
			post({ plan: demoLivePlan() }),
		);
		expect(created.status).toBe(201);
		const { id } = await created.json();
		const channelPath = `/api/live-channels/${id}`;
		const healthPath = `${channelPath}/runs/${id}/health`;
		const trendPath = `${channelPath}/heartbeats?runId=${id}`;
		const endMs = initialTime + elapsed;
		const endAt = new Date(endMs).toISOString();
		function expectRunSpan(health: RunHealthResponse) {
			expect(health.timeline.window.startMs).toBe(initialTime);
			expect(health.latest?.atMs).toBe(endMs);
			for (const point of [...health.points, ...health.timeline.events]) {
				expect(point.atMs).toBeGreaterThanOrEqual(initialTime);
				expect(point.atMs).toBeLessThanOrEqual(endMs);
			}
			for (const lane of Object.values(health.lanes).flat()) {
				expect(lane.fromMs).toBeGreaterThanOrEqual(initialTime);
				expect(lane.toMs).toBeGreaterThanOrEqual(lane.fromMs);
				expect(lane.toMs).toBeLessThanOrEqual(endMs);
			}
		}
		advance(elapsed);
		const active = await (await transport.fetch(healthPath)).json();
		expectRunSpan(active);
		expect(active.timeline.window.endMs).toBeUndefined();
		const channel = await (await transport.fetch(channelPath)).json();
		expect(channel.currentRun.endedAt).toBeNull();
		expect(channel.heartbeatReception.previousReceivedAt).toBeNull();
		for (const step of channel.currentRun.stepLog) {
			expect(Date.parse(step.startedAt)).toBeGreaterThanOrEqual(initialTime);
			expect(Date.parse(step.finishedAt)).toBeLessThanOrEqual(endMs);
		}

		expect(
			(
				await transport.fetch(
					`${channelPath}/actions`,
					post({ action: "stop" }),
				)
			).ok,
		).toBe(true);
		advance(120_000);
		const restored = createDemoTransport(options);
		const stopped = await (await restored.fetch(healthPath)).json();
		expectRunSpan(stopped);
		expect(stopped.timeline.window.endMs).toBe(endMs);
		const trend: HeartbeatHistoryResponse = await (
			await restored.fetch(trendPath)
		).json();
		expect(trend.points.map((point) => point.at)).toEqual([endAt]);
		expect(
			await (await restored.fetch(`${channelPath}/heartbeats`)).json(),
		).toEqual(trend);
		const stoppedChannel = await (await restored.fetch(channelPath)).json();
		expect(stoppedChannel.currentRun.endedAt).toBe(endAt);
		expect(stoppedChannel.currentRun.runningSince).toBe(
			elapsed === 0 ? null : new Date(initialTime + 1_200).toISOString(),
		);
		advance(180_000);
		expect(await (await restored.fetch(healthPath)).json()).toEqual(stopped);
		expect(await (await restored.fetch(trendPath)).json()).toEqual(trend);
	});

	it("serves populated production-shaped sample screens without a network request", async () => {
		const { transport, assetFetch } = fixture();
		const session = await (await transport.fetch("/api/auth/session")).json();
		expect(session).toMatchObject({
			authenticated: true,
			role: "ADMIN",
			platformOwner: false,
			displayName: "Demo user",
		});
		const job = await (
			await transport.fetch(`/api/encoding-jobs/${DEMO_VOD_JOB_ID}`)
		).json();
		expect(job).toMatchObject({
			id: DEMO_VOD_JOB_ID,
			status: "FINISHED",
			bitmovinEncodingId: null,
		});
		expect(job.plan.renditions.length).toBeGreaterThan(1);
		expect(job.stepLog.length).toBeGreaterThan(10);
		const channel = await (
			await transport.fetch(`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`)
		).json();
		expect(channel.heartbeatReception).toMatchObject({
			state: "available",
			configuredIntervalS: 20,
		});
		expect(channel.bitmovinEncodingId).toMatch(/^demo-encoding-/);
		const health = await (
			await transport.fetch(
				`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}/runs/${channel.currentRun.id}/health`,
			)
		).json();
		expect(health.latest).toMatchObject({
			ingest: true,
			encoder: true,
			output: true,
		});
		const usage = await (
			await transport.fetch(
				"/api/dashboard/usage?from=2026-10-01&to=2026-10-19",
			)
		).json();
		expect(usage.days).toHaveLength(19);
		expect(usage.totals.VOD.bytesEncoded).toBeGreaterThan(0);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("browses the v1 credential without exposing storage routes for streaming destinations", async () => {
		const { transport, assetFetch } = fixture();
		const credentials: { id: string; provider: string }[] = await (
			await transport.fetch("/api/credentials")
		).json();
		const generic = credentials.find((row) => row.provider === "GENERIC_S3");
		expect(generic?.id).toBe("de000000-0000-4000-8000-000000000403");
		for (const { id, provider } of credentials) {
			const path = `/api/credentials/${id}/storage`;
			const buckets = await transport.fetch(`${path}/buckets`);
			const objects = await transport.fetch(
				`${path}/objects?bucket=${DEMO_BUCKET}&prefix=live%2F`,
			);
			if (provider === "GENERIC_S3" || provider === "AWS_S3") {
				expect(await buckets.json()).toEqual({ buckets: [DEMO_BUCKET] });
				expect(await objects.json()).toMatchObject({
					prefixes: ["live/studio/"],
				});
			} else {
				expect(buckets.status).toBe(501);
				expect(objects.status).toBe(501);
			}
		}
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("keeps the v1 copyable prefix aligned with the simulated steps on first air and re-air", async () => {
		const { transport, assetFetch, advance } = fixture();
		const base = "live/sample";
		const state = newLiveState("mediapackage-v1", base);
		state.accountId = DEMO_ACCOUNT_ID;
		state.output.credentialId = DEMO_GENERIC_S3_ID;
		state.output.bucket = DEMO_BUCKET;
		const created = await transport.fetch(
			"/api/live-channels",
			post({ plan: buildLiveChannelPlan(state) }),
		);
		expect(created.status).toBe(201);
		const { id } = await created.json();
		const path = `/api/live-channels/${id}`;
		advance(1_200);
		const first = await (await transport.fetch(path)).json();
		expect(relaySourcePrefix(first.plan, first.currentRun)).toBe(base);
		for (const action of ["stop", "start"]) {
			expect(
				(await transport.fetch(`${path}/actions`, post({ action }))).ok,
			).toBe(true);
		}
		const second = await (await transport.fetch(path)).json();
		const prefix = `${base}/runs/2-${second.currentRun.id.slice(0, 8)}`;
		expect(relaySourcePrefix(second.plan, second.currentRun)).toBe(prefix);
		const { runs } = await (await transport.fetch(`${path}/runs`)).json();
		expect(runs).toMatchObject([
			{
				seq: 2,
				outputPrefix: prefix,
				stepLog: expect.arrayContaining([
					expect.objectContaining({
						kind: "CREATE_MUXING_TS",
						request: expect.objectContaining({ outputPath: prefix }),
					}),
					expect.objectContaining({
						kind: "CREATE_MANIFEST_HLS",
						request: expect.objectContaining({ outputPath: prefix }),
					}),
				]),
			},
			{ seq: 1, outputPrefix: "", stepLog: first.currentRun.stepLog },
		]);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("keeps delivery selection and incoming rate consistent with the operator console", async () => {
		const { transport } = fixture();
		for (const key of ["v1", "ingest", "msl5", "moq", "manifests"]) {
			const result = await transport.fetch(
				`/api/live-channels?delivery=${key}`,
			);
			const page = await result.json();
			expect(
				page.items.some(
					(item: { id: string }) => item.id === DEMO_LIVE_CHANNEL_ID,
				),
			).toBe(key === "manifests");
		}
		const points = demoHeartbeatHistory(initialTime, initialTime).points;
		expect(points[0]?.incomingBitrate).toBe(725000);
	});
	it("serves the normal run Heartbeat log with the actual monitoring DTO", async () => {
		const { transport, assetFetch } = fixture();
		const channel = await (
			await transport.fetch(`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`)
		).json();
		const response = await transport.fetch(
			`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}/runs/${channel.currentRun.id}/heartbeats?limit=200`,
		);
		expect(response.status).toBe(200);
		const log: HeartbeatLogResponse = await response.json();
		expect(log.run).toEqual({
			id: channel.currentRun.id,
			seq: channel.currentRun.seq,
			status: channel.currentRun.status,
			createdAt: channel.currentRun.createdAt,
			endedAt: channel.currentRun.endedAt,
			summary: null,
		});
		expect(log.rows.length).toBeGreaterThan(0);
		expect(log.rows.length).toBeLessThanOrEqual(200);
		for (const row of log.rows) {
			expect(row.id).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
			expect(Number.isFinite(Date.parse(row.at))).toBe(true);
			expect(row.raw).toMatchObject({ ingest: { streams: expect.any(Array) } });
			expect(row.deltas).toMatchObject({
				droppedPacketsVideo: expect.any(Number),
			});
		}
		expect(log.rows.map((row) => row.at)).toEqual(
			log.rows.map((row) => row.at).toSorted(),
		);
		expect(log.nextCursor).toBeUndefined();
		expect(log.latestEvents).toEqual(expect.any(Array));
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("pages the same run without duplicate rows and respects inclusive Heartbeat time windows", async () => {
		const { transport } = fixture();
		const path = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}/runs/00000000-0000-4000-8000-000000000211/heartbeats`;
		const all: HeartbeatLogResponse = await (
			await transport.fetch(`${path}?limit=200`)
		).json();
		const firstResponse = await transport.fetch(`${path}?limit=2`);
		expect(firstResponse.status).toBe(200);
		const first: HeartbeatLogResponse = await firstResponse.json();
		expect(first.rows).toEqual(all.rows.slice(0, 2));
		expect(first.nextCursor).toBe(first.rows[1]?.id);
		const second: HeartbeatLogResponse = await (
			await transport.fetch(`${path}?limit=2&cursor=${first.nextCursor}`)
		).json();
		expect(second.rows).toEqual(all.rows.slice(2, 4));
		expect(second.latestEvents).toBeUndefined();
		const from = all.rows[1]?.at;
		const to = all.rows[3]?.at;
		if (!from || !to)
			throw new Error("Expected enough synthetic samples for paging");
		const window: HeartbeatLogResponse = await (
			await transport.fetch(
				`${path}?${new URLSearchParams({ from, to, limit: "200" })}`,
			)
		).json();
		expect(window.rows).toEqual(all.rows.slice(1, 4));
		expect(window.nextCursor).toBeUndefined();
		expect((await transport.fetch(`${path}?limit=501`)).status).toBe(400);
		expect((await transport.fetch(`${path}?from=not-a-date`)).status).toBe(400);
		expect(
			(
				await transport.fetch(
					`${path}?cursor=00000000-0000-4000-8000-000000000999`,
				)
			).status,
		).toBe(400);
	});

	it("never returns another channel's current run for unknown Heartbeat log identities", async () => {
		const { transport, assetFetch } = fixture();
		const run = "00000000-0000-4000-8000-000000000211";
		const missing = "00000000-0000-4000-8000-000000000999";
		expect(
			(
				await transport.fetch(
					`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}/runs/${missing}/heartbeats?limit=200`,
				)
			).status,
		).toBe(404);
		expect(
			(
				await transport.fetch(
					`/api/live-channels/00000000-0000-4000-8000-000000000202/runs/${run}/heartbeats?limit=200`,
				)
			).status,
		).toBe(404);
		expect(
			(
				await transport.fetch(
					`/api/live-channels/${missing}/runs/${run}/heartbeats?limit=200`,
				)
			).status,
		).toBe(404);
		expect(
			(
				await transport.fetch(
					`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}/runs/${run}/heartbeats`,
					post({}),
				)
			).status,
		).toBe(501);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("does not dispatch an unsupported-operation notice for normal mounted Live monitoring", async () => {
		vi.resetModules();
		const assetFetch = vi.fn<typeof fetch>();
		const dispatchEvent = vi.fn();
		const browser = {
			location: new URL(`${origin}/bitovp/#/demo/live/${DEMO_LIVE_CHANNEL_ID}`),
			sessionStorage: memoryStorage(),
			fetch: assetFetch,
			dispatchEvent,
		};
		vi.stubGlobal("window", browser);
		try {
			const { installDemoTransport, DEMO_LIMITATION_EVENT } = await import(
				"./transport"
			);
			installDemoTransport();
			const path = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}/runs/00000000-0000-4000-8000-000000000211/heartbeats?limit=200`;
			expect((await browser.fetch(path)).status).toBe(200);
			expect(dispatchEvent).not.toHaveBeenCalled();
			expect((await browser.fetch(path, post({}))).status).toBe(501);
			expect(dispatchEvent).toHaveBeenCalledWith(
				expect.objectContaining({ type: DEMO_LIMITATION_EVENT }),
			);
			expect(assetFetch).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("rejects unknown APIs, external origins, and non-assets without fallback", async () => {
		const { transport, assetFetch } = fixture();
		for (const path of [
			"/api/settings/startup-probes/run",
			"/api/encodings",
			"/api/missing",
			"https://api.bitmovin.com/v1/encoding/encodings",
			"https://storage.example.com/clip.mp4",
			"/bitovp/account/export",
			"/other/application.json",
		]) {
			const response = await transport.fetch(path, post({}));
			expect(response.ok).toBe(false);
			expect((await response.json()).error).toMatch(/demo|simulated/i);
		}
		expect(assetFetch).not.toHaveBeenCalled();
		const allowed = await transport.fetch("/bitovp/assets/screenshot.png");
		expect(await allowed.text()).toBe("asset");
		expect(assetFetch).toHaveBeenCalledTimes(1);
	});

	it("refuses QC-bearing VOD submissions when QC is disabled but keeps plain plans and confirmed receipts", async () => {
		const { transport, advance, storage, assetFetch } = fixture();
		const path = "/api/encoding-jobs";
		const plan = demoVodPlan();
		const measured = { ...plan, qc: { vmaf: true } };
		const replay = () =>
			transport.fetch(path, post({ plan: measured }, "measured"));
		const initial = await replay();
		expect(initial.status).toBe(201);
		const { id } = await initial.json();
		advance(9_000);
		transport.runtime.setFlags({ qcVmaf: false, gpu: false });
		const saved = storage.getItem(DEMO_STORAGE_KEY);
		expect(await (await replay()).json()).toEqual({ id });
		const gate = {
			rules: [{ metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 }],
			onFail: "MARK_ONLY",
		};
		for (const fields of [
			{ qc: { vmaf: true } },
			{ qc: { vmaf: false, psnr: true } },
			{ qc: { vmaf: false, banding: true } },
			{ qc: { vmaf: false, gate } },
			{ qc: { vmaf: false, fileQc: {} } },
			{
				intakeQc: {
					reportId: crypto.randomUUID(),
					targetDigest: "a".repeat(64),
				},
			},
		]) {
			const blocked = await transport.fetch(
				path,
				post({ plan: { ...plan, ...fields } }),
			);
			expect(blocked.status, JSON.stringify(fields)).toBe(422);
			expect((await blocked.json()).error).toMatch(/Settings.*qc/);
		}
		const rerun = () =>
			transport.fetch(`${path}/${id}/re-run-as-new`, post({}));
		expect((await rerun()).status).toBe(400);
		expect(storage.getItem(DEMO_STORAGE_KEY)).toBe(saved);
		expect((await transport.fetch(path, post({ plan }))).status).toBe(201);
		const automatic = { backend: "LOCAL", localMode: "AUTO" };
		const dormant = { ...plan, qc: { vmaf: false, execution: automatic } };
		expect((await transport.fetch(path, post({ plan: dormant }))).status).toBe(
			201,
		);
		transport.runtime.setFlags({ qcVmaf: true });
		expect((await rerun()).status).toBe(201);
		expect(
			(
				await transport.fetch(
					path,
					post({ plan: { ...plan, qc: { vmaf: true, execution: automatic } } }),
				)
			).status,
		).toBe(409);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("holds Watch arrivals and work order previews that use QC after it is switched off", async () => {
		const { transport, storage, assetFetch } = fixture();
		const get = async (url: string) => (await transport.fetch(url)).json();
		const [rule] = await get("/api/watch-rules");
		const path = `/api/presets/${rule.presetId}`;
		const template = await get(path);
		const updated = await transport.fetch(path, {
			method: "PATCH",
			body: JSON.stringify({
				expectedUpdatedAt: template.updatedAt,
				plan: { ...template.body, qc: { vmaf: true } },
			}),
		});
		expect(updated.status).toBe(200);
		transport.runtime.setFlags({ qcVmaf: false });
		const saved = storage.getItem(DEMO_STORAGE_KEY);
		const simulate = () =>
			transport.fetch(`/api/watch-rules/${rule.id}/simulate`, post({}));
		expect((await simulate()).status).toBe(422);
		expect(storage.getItem(DEMO_STORAGE_KEY)).toBe(saved);
		expect((await get("/api/watch-rules"))[0].objects).toEqual(rule.objects);
		const order = await transport.fetch(
			"/api/work-orders",
			post({
				format: "JSON",
				document: JSON.stringify([
					{ id: "one", source: "samples/bbb-10s-1080p.mp4" },
				]),
				defaultTemplateId: rule.presetId,
				aisaSelection: "OFF",
				seed: "a".repeat(32),
				pricing: {
					monthlyRepeats: 1,
					aisaBilling: "CONTRACT",
					paygAisaAllowanceMinutes: 0,
				},
			}),
		);
		const [row] = (await order.json()).rows;
		expect(row.errors).toContain("QC_DISABLED");
		expect(row.launchDigest).toBeUndefined();
		transport.runtime.setFlags({ qcVmaf: true });
		expect((await simulate()).ok).toBe(true);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("creates, progresses, replays, and reloads a VOD job entirely in local storage", async () => {
		const context = fixture();
		const plan = demoVodPlan();
		const first = await (
			await context.transport.fetch(
				"/api/encoding-jobs",
				post({ plan }, "same-intent"),
			)
		).json();
		expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(
			(
				await (
					await context.transport.fetch(`/api/encoding-jobs/${first.id}`)
				).json()
			).status,
		).toBe("QUEUED");
		context.advance(2_000);
		expect(
			(
				await (
					await context.transport.fetch(`/api/encoding-jobs/${first.id}`)
				).json()
			).status,
		).toBe("RUNNING");
		context.advance(7_000);
		const reloaded = createDemoTransport(context.options);
		expect(
			(await (await reloaded.fetch(`/api/encoding-jobs/${first.id}`)).json())
				.status,
		).toBe("FINISHED");
		const replay = await (
			await reloaded.fetch("/api/encoding-jobs", post({ plan }, "same-intent"))
		).json();
		expect(replay.id).toBe(first.id);
		const changed = await reloaded.fetch(
			"/api/encoding-jobs",
			post({ plan: { ...plan, name: "Changed intent" } }, "same-intent"),
		);
		expect(changed.status).toBe(409);
		expect(context.assetFetch).not.toHaveBeenCalled();
	});

	it("simulates Live create, stop, fresh start, and deletion without provisioning", async () => {
		const context = fixture();
		const created = await (
			await context.transport.fetch(
				"/api/live-channels",
				post({ plan: demoLivePlan() }),
			)
		).json();
		context.advance(2_000);
		const active = await (
			await context.transport.fetch(`/api/live-channels/${created.id}`)
		).json();
		expect(active.status).toBe("RUNNING");
		expect(active.bitmovinEncodingId).toMatch(/^demo-encoding-/);
		expect(
			(
				await context.transport.fetch(`/api/live-channels/${created.id}`, {
					method: "DELETE",
				})
			).status,
		).toBe(409);
		await context.transport.fetch(
			`/api/live-channels/${created.id}/actions`,
			post({ action: "stop" }),
		);
		expect(
			(
				await (
					await context.transport.fetch(`/api/live-channels/${created.id}`)
				).json()
			).status,
		).toBe("STOPPED");
		const actionPath = `/api/live-channels/${created.id}/actions`;
		expect(
			(await context.transport.fetch(actionPath, post({ action: "restart" })))
				.status,
		).toBe(409);
		expect(
			(await context.transport.fetch(actionPath, post({ action: "start" })))
				.status,
		).toBe(200);
		expect(
			(await context.transport.fetch(actionPath, post({ action: "start" })))
				.status,
		).toBe(409);
		expect(
			(
				await (
					await context.transport.fetch(`/api/live-channels/${created.id}`)
				).json()
			).status,
		).toBe("RUNNING");
		await context.transport.fetch(
			`/api/live-channels/${created.id}/actions`,
			post({ action: "stop" }),
		);
		expect(
			(
				await context.transport.fetch(`/api/live-channels/${created.id}`, {
					method: "DELETE",
				})
			).status,
		).toBe(204);
		expect(
			(await context.transport.fetch(`/api/live-channels/${created.id}`))
				.status,
		).toBe(404);
		expect(context.assetFetch).not.toHaveBeenCalled();
	});

	it("restarts a demo run without changing the channel's creation order", async () => {
		const context = fixture();
		const channelPath = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`;
		const older = await (await context.transport.fetch(channelPath)).json();
		const logPath = `${channelPath}/runs/${older.currentRun.id}/heartbeats`;
		const before: HeartbeatLogResponse = await (
			await context.transport.fetch(logPath)
		).json();
		const newer = await (
			await context.transport.fetch(
				"/api/live-channels",
				post({ plan: demoLivePlan() }),
			)
		).json();
		context.advance(10_000);
		expect(
			(
				await context.transport.fetch(
					`/api/live-channels/${older.id}/actions`,
					post({ action: "restart" }),
				)
			).status,
		).toBe(200);

		const restored = createDemoTransport(context.options);
		const { items } = await (await restored.fetch("/api/live-channels")).json();
		expect(items[0]?.id).toBe(newer.id);
		const restarted = items.find((row: { id: string }) => row.id === older.id);
		expect(restarted).toBeDefined();
		expect(restarted.createdAt).toBe(older.createdAt);
		expect(restarted.currentRun).toMatchObject({
			id: older.currentRun.id,
			seq: older.currentRun.seq,
			createdAt: older.currentRun.createdAt,
			bitmovinEncodingId: older.currentRun.bitmovinEncodingId,
			runningSince: new Date(initialTime + 10_000).toISOString(),
		});
		const { runs } = await (await restored.fetch(`${channelPath}/runs`)).json();
		expect(runs).toHaveLength(1);
		const after: HeartbeatLogResponse = await (
			await restored.fetch(logPath)
		).json();
		expect(after.rows.slice(0, before.rows.length)).toEqual(before.rows);
	});

	it("binds demo Push receipts to the run on a Webhook registration after another airing starts", async () => {
		const { transport, advance } = fixture();
		const { rows } = await (
			await transport.fetch("/api/webhook-registrations")
		).json();
		const { id, channelId } = rows.find(
			(row: { subject?: { kind: string } }) => row.subject?.kind === "run",
		).subject;
		const channelPath = `/api/live-channels/${channelId}`;
		for (const action of ["stop", "start"]) {
			advance(30_000);
			expect(
				(await transport.fetch(`${channelPath}/actions`, post({ action })))
					.status,
			).toBe(200);
		}
		const receipts = await (
			await transport.fetch(
				`${channelPath}/runs/${id}/heartbeat-receipts?limit=100`,
			)
		).json();
		expect(receipts).toEqual({ run: { id, status: "STOPPED" }, rows: [] });
	});

	it("retains the five latest stopped runs and keeps their sequence after reload", async () => {
		const { transport, advance, options } = fixture();
		const channelPath = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`;
		const first = await (await transport.fetch(channelPath)).json();
		for (let round = 0; round < 7; round += 1) {
			for (const action of ["stop", "start"]) {
				advance(30_000);
				expect(
					(await transport.fetch(`${channelPath}/actions`, post({ action })))
						.status,
				).toBe(200);
			}
		}
		const restored = createDemoTransport(options);
		const { runs } = await (await restored.fetch(`${channelPath}/runs`)).json();
		expect(runs.map((run: { seq: number }) => run.seq)).toEqual([
			8, 7, 6, 5, 4, 3,
		]);
		const evicted = `${channelPath}/runs/${first.currentRun.id}`;
		for (const suffix of ["health", "heartbeats", "heartbeat-receipts"])
			expect((await restored.fetch(`${evicted}/${suffix}`)).status).toBe(404);
	});

	it("does not accept or persist credentials, malformed JSON, or oversized plans", async () => {
		const { transport, storage } = fixture();
		const attempts = [
			post({ plan: { ...demoVodPlan(), apiKey: "test-private-value" } }),
			post({
				plan: {
					...demoVodPlan(),
					notes: "https://example.com/asset?X-Amz-Signature=private",
				},
			}),
			post({ plan: { name: "Not a plan" } }),
			post({ plan: { ...demoVodPlan(), name: "x".repeat(170_000) } }),
			{ method: "POST", body: "{invalid" },
		];
		for (const attempt of attempts)
			expect((await transport.fetch("/api/encoding-jobs", attempt)).ok).toBe(
				false,
			);
		expect(storage.getItem(DEMO_STORAGE_KEY)).toBeNull();
	});

	it("edits, restores and clears public origin settings without loading external media", async () => {
		const { transport, options, storage, assetFetch } = fixture();
		const path = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`;
		const hls = "https://cdn.example.com/hls";
		const dash = "https://cdn.example.com/mpd";
		const patch = (
			previousOriginPlayback: unknown,
			originPlayback: unknown,
		) => ({
			method: "PATCH",
			body: JSON.stringify({ previousOriginPlayback, originPlayback }),
		});
		expect((await transport.fetch(path, patch({}, { hls, dash }))).status).toBe(
			200,
		);
		expect((await transport.fetch(path, patch({}, { dash }))).status).toBe(409);
		expect(
			(
				await transport.fetch(
					path,
					patch({ hls, dash }, { hls: `${hls}?token=private` }),
				)
			).status,
		).toBe(400);
		expect(storage.getItem(DEMO_STORAGE_KEY)).not.toContain("private");
		const restored = createDemoTransport(options);
		expect(await (await restored.fetch(path)).json()).toMatchObject({
			plan: { originPlayback: { hls, dash } },
			playbackLinks: [],
		});
		expect((await restored.fetch(path, patch({ hls, dash }, {}))).status).toBe(
			200,
		);
		expect(await (await restored.fetch(path)).json()).toMatchObject({
			plan: { originPlayback: {} },
			playbackLinks: [],
		});
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("retains a live create's idempotency key when its viewing endpoints change", async () => {
		const { transport } = fixture();
		const input = post({ plan: demoLivePlan() }, "demo-edit-origin");
		const created = await (
			await transport.fetch("/api/live-channels", input)
		).json();
		expect(
			(
				await transport.fetch(`/api/live-channels/${created.id}`, {
					method: "PATCH",
					body: JSON.stringify({
						previousOriginPlayback: {},
						originPlayback: { hls: "https://view.example.com/master.m3u8" },
					}),
				})
			).status,
		).toBe(200);
		expect(
			(await (await transport.fetch("/api/live-channels", input)).json()).id,
		).toEqual(created.id);
	});

	it("persists simulated runtime cap edits on the demo channel", async () => {
		const { transport, assetFetch } = fixture();
		const response = await transport.fetch(
			`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`,
			{
				method: "PATCH",
				body: JSON.stringify({ maxRunMinutes: 5 }),
			},
		);
		expect(response.status).toBe(200);
		expect((await response.json()).maxRunMinutes).toBe(5);
		const channel = await (
			await transport.fetch(`/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`)
		).json();
		expect(channel.maxRunMinutes).toBe(5);
		expect(channel.health.maxRunMinutes).toBe(5);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("rejects invalid schedule mutations and keeps the Live schedule list safe to render", async () => {
		const { transport, assetFetch } = fixture();
		const path = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}/schedules`;
		const responses = [];
		for (const autoLeadTime of [30, 60]) {
			responses.push(
				await transport.fetch(path, post({ action: "START", autoLeadTime })),
			);
		}
		expect(responses.map((response) => response.status)).toEqual([400, 400]);
		for (const response of responses)
			expect((await response.json()).error).toMatch(/schedul/i);
		expect(await (await transport.fetch(path)).json()).toEqual([]);
		const deleted = await transport.fetch(`${path}/demo-schedule`, {
			method: "DELETE",
		});
		expect(deleted.status).toBe(404);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("rejects incomplete scheduled Live creation without creating a channel or ignoring the schedule", async () => {
		const { transport, storage, assetFetch } = fixture();
		const before = await (await transport.fetch("/api/live-channels")).json();
		const response = await transport.fetch(
			"/api/live-channels",
			post({
				plan: demoLivePlan(),
				schedule: { streamUpAt: "2026-10-20T06:00:00.000Z" },
			}),
		);
		expect(response.status).toBe(400);
		expect((await response.json()).error).toMatch(/schedule/);
		const after = await (await transport.fetch("/api/live-channels")).json();
		expect(after.items.map((row: { id: string }) => row.id)).toEqual(
			before.items.map((row: { id: string }) => row.id),
		);
		expect(storage.getItem(DEMO_STORAGE_KEY)).toBeNull();
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it.each([
		"not-json",
		JSON.stringify({ version: 99, entries: [] }),
		"x".repeat(800_001),
	])("discards invalid persisted state instead of rendering it", async (raw) => {
		const { transport, storage } = fixture(raw);
		const list = await (await transport.fetch("/api/encoding-jobs")).json();
		expect(list.items).toHaveLength(3);
		expect(storage.getItem(DEMO_STORAGE_KEY)).toBeNull();
	});

	it("revalidates stored plans, rejects future/duplicate entries, and caps new records", async () => {
		const context = fixture();
		await context.transport.fetch(
			"/api/encoding-jobs",
			post({ plan: demoVodPlan() }),
		);
		const goodState = JSON.parse(
			context.storage.getItem(DEMO_STORAGE_KEY) ?? "{}",
		);
		for (const mutate of [
			(state: typeof goodState) => {
				state.entries[0].plan.apiKey = "private";
			},
			(state: typeof goodState) => {
				state.entries[0].createdAt = initialTime + 120_000;
			},
			(state: typeof goodState) => {
				state.entries[1].id = state.entries[0].id;
			},
		]) {
			const invalid = structuredClone(goodState);
			mutate(invalid);
			context.storage.setItem(DEMO_STORAGE_KEY, JSON.stringify(invalid));
			const recovered = createDemoTransport(context.options);
			expect(
				(await (await recovered.fetch("/api/encoding-jobs")).json()).items,
			).toHaveLength(3);
		}
		const bounded = createDemoTransport(context.options);
		for (let index = 0; index < 20; index += 1)
			expect(
				(
					await bounded.fetch(
						"/api/encoding-jobs",
						post({ plan: demoVodPlan() }),
					)
				).status,
			).toBe(201);
		expect(
			(await bounded.fetch("/api/encoding-jobs", post({ plan: demoVodPlan() })))
				.status,
		).toBe(409);
		bounded.reset();
		expect(
			(await (await bounded.fetch("/api/encoding-jobs")).json()).items,
		).toHaveLength(3);
		expect(context.storage.getItem(DEMO_STORAGE_KEY)).toBeNull();
	});

	it("still supports exploration when browser storage is unavailable", async () => {
		const denied = () => {
			throw new DOMException("Storage unavailable", "SecurityError");
		};
		const transport = createDemoTransport({
			origin,
			now: () => initialTime,
			storage: { getItem: denied, setItem: denied, removeItem: denied },
		});
		const created = await transport.fetch(
			"/api/encoding-jobs",
			post({ plan: demoVodPlan() }),
		);
		expect(created.status).toBe(201);
		transport.reset();
		expect(
			(await (await transport.fetch("/api/encoding-jobs")).json()).items,
		).toHaveLength(3);
	});

	it("exports only clearly illustrative quality scores", async () => {
		const { transport, assetFetch } = fixture();
		const report = await (
			await transport.fetch(`/api/vmaf-jobs/${DEMO_VMAF_JOB_ID}`)
		).json();
		expect(report.encodingName).toMatch(/Illustrative/);
		expect(report.scoringVersion).toBe(VMAF_SCORING_VERSION);
		expect(report.results).toHaveLength(3);
		const exported = await (
			await transport.fetch(
				`/api/vmaf-jobs/${DEMO_VMAF_JOB_ID}/export?format=json`,
			)
		).json();
		expect(exported.illustrative).toBe(true);
		expect(
			await (
				await transport.fetch(
					`/api/vmaf-jobs/${DEMO_VMAF_JOB_ID}/export?format=csv`,
				)
			).text(),
		).toMatch(/not measured results/);
		expect(assetFetch).not.toHaveBeenCalled();
	});
});
