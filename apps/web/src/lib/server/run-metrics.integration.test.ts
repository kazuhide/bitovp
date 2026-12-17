import { randomUUID } from "node:crypto";
import {
	type AppPrismaClient,
	createPrismaClient,
	createTenantPrismaClient,
	type Prisma,
} from "@bitovp/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServerContext } from "./context";
import {
	hasRunInput,
	latestMetricObservation,
	readMetricSamples,
	type SampleWindow,
} from "./run-metric-samples";
import { findMetricRun, metricWindowEnd } from "./run-metrics-access";

const adminUrl = process.env.BITOVP_TENANT_TEST_ADMIN_URL;
const runtimeUrl = process.env.BITOVP_TENANT_TEST_APP_URL;
const start = Date.parse("2025-01-01T00:00:00Z");
const instant = (seconds: number) => new Date(start + seconds * 1000);
const iso = (seconds: number) => instant(seconds).toISOString();

describe.runIf(Boolean(adminUrl && runtimeUrl))(
	"run metrics on tenant PostgreSQL",
	() => {
		const organizationId = randomUUID();
		const other = randomUUID();
		const channelId = randomUUID();
		const runId = randomUUID();
		const encodingId = randomUUID();
		const input: SampleWindow = {
			organizationId,
			channelId,
			runId,
			encodingId,
			keys: ["bit", "seg", "key", "fps", "hls", "corrupt"],
			fromMs: start,
			toMs: start + 60_000,
			nowMs: start + 3_600_000,
		};
		let admin: AppPrismaClient;
		let runtime: AppPrismaClient;
		let prisma: AppPrismaClient;
		const poll = (at: number, raw: Prisma.InputJsonObject, delay = 2) => ({
			liveChannelRunId: runId,
			liveChannelId: channelId,
			at: instant(at),
			createdAt: instant(at + delay),
			raw,
			deltas: {},
		});
		const push = (at: number, value: Prisma.InputJsonObject, delay = 1) => ({
			liveChannelRunId: runId,
			receivedAt: instant(at + delay),
			signatureValid: true,
			receiverTokenHash: "0".repeat(64),
			eventType: "LIVE_ENCODING_HEARTBEAT",
			raw: {
				eventType: "LIVE_ENCODING_HEARTBEAT",
				webhookId: randomUUID(),
				encoding: { id: encodingId },
				value: { timestamp: iso(at), ...value },
			},
		});
		function streams(...items: Prisma.InputJsonObject[]) {
			return {
				ingest: { streams: items.map((s) => ({ mediaType: "VIDEO", ...s })) },
			};
		}
		const counter = (n: number) => ({ ingest: { corruptPacketsVideo: n } });
		const at = (n: number) => start + n * 1_000;

		beforeAll(async () => {
			if (
				![adminUrl, runtimeUrl].every(
					(url) => url && new URL(url).hostname === "127.0.0.1",
				)
			)
				throw new Error("Requires dedicated loopback test URLs");
			admin = createPrismaClient(adminUrl);
			runtime = createPrismaClient(runtimeUrl);
			for (const id of [organizationId, other])
				await admin.organization.create({
					data: { id, name: "Run metrics", slug: id },
				});
			prisma = createTenantPrismaClient(runtime, organizationId);
			await prisma.liveChannel.create({
				data: { id: channelId, name: "Metrics", plan: {} },
			});
			await prisma.liveChannelRun.create({
				data: {
					id: runId,
					liveChannelId: channelId,
					bitmovinEncodingId: encodingId,
					seq: 1,
					outputPrefix: "runs/1",
					createdAt: instant(0),
					status: "RUNNING",
				},
			});
			await prisma.liveHeartbeat.createMany({
				data: [
					poll(0, {
						timestamp: iso(0),
						...streams({
							streamId: "3",
							rate: 24,
							keyFrameIntervalAvg: 1000,
							incomingBitrate: 125000,
						}),
						output: {
							segments: { totalProcessingStatsMs: { mean: 18 } },
							manifests: {
								hls: [
									{
										manifestUpdates: [{ manifestUpdateWallClockTime: iso(0) }],
									},
								],
							},
						},
					}),
					poll(5, {
						timestamp: iso(6),
						...streams({
							id: 3,
							rate: 30,
							keyFrameIntervalAvg: 750,
							incomingBitrate: 375000,
						}),
					}),
					poll(7, {
						timestamp: "2025-02-30T00:00:00Z",
						...streams({ streamId: "9" }),
					}),
					poll(8, { timestamp: null, ...streams({ streamId: "9" }) }),
					poll(9, { timestamp: iso(-1), ...streams({ streamId: "9" }) }),
					poll(10, { timestamp: iso(20), ...streams({ streamId: "9" }) }),
					poll(
						11,
						streams(
							{ id: "4", rate: 0 },
							{ id: "3", rate: 60 },
							{ mediaType: "AUDIO", rate: 88 },
						),
					),
					poll(12, streams({ id: "3" }, { id: "3" })),
					poll(13, streams({ id: "sensitive" }, { rate: 27 })),
					poll(14, streams({ rate: 59.94 })),
					poll(15, streams({ id: "3", rate: "garbage", incomingBitrate: -1 })),
					poll(20, counter(100)),
					poll(30, counter(120)),
					poll(40, counter(129)),
					poll(50, counter(131)),
					poll(60, counter(131)),
				],
			});
			const wrong = push(3, streams({ streamId: "9" }));
			await prisma.webhookEvent.createMany({
				data: [
					push(0, {
						...streams({
							streamId: "3",
							incomingBitrate: 0,
							keyFrameIntervalMax: 900,
						}),
						output: { segments: { totalProcessingStatsMs: { max: 88 } } },
					}),
					push(0, streams({ streamId: "3" }), 3),
					{ ...wrong, signatureValid: false },
					{ ...wrong, receiverTokenHash: null },
					{ ...wrong, source: "other" },
					{ ...wrong, raw: { ...wrong.raw, webhookId: "not-a-hook" } },
					{ ...wrong, raw: { ...wrong.raw, encoding: { id: randomUUID() } } },
					{ ...wrong, raw: { ...wrong.raw, eventType: "other" } },
					push(4, {
						timestamp: iso(4),
						output: {
							manifests: {
								hls: [
									{
										manifestUpdates: [
											iso(1),
											iso(2),
											iso(6),
											iso(-1),
											"invalid",
										].map((manifestUpdateWallClockTime) => ({
											manifestUpdateWallClockTime,
										})),
									},
								],
							},
						},
					}),
					push(5, { ingest: { status: "DISCONNECTED", streams: [] } }),
					push(10.5, streams({ mediaType: "AUDIO", rate: 48 })),
					push(10.75, streams({ id: "4", rate: 50 })),
					push(20, counter(10)),
					push(25, counter(13)),
					push(31, counter(0)),
					push(35, {}),
					push(42, counter(5)),
					push(50, counter(12)),
					push(51, counter(0)),
				],
			});
		});
		afterAll(async () => {
			try {
				if (!admin) return;
				const where = { organizationId };
				await admin.webhookEvent.deleteMany({ where });
				await admin.liveHeartbeat.deleteMany({ where });
				await admin.liveChannelRun.deleteMany({ where });
				await admin.liveChannel.deleteMany({ where });
				await admin.organization.deleteMany({
					where: { id: { in: [organizationId, other] } },
				});
			} finally {
				await Promise.allSettled([
					admin?.$disconnect(),
					runtime?.$disconnect(),
				]);
			}
		});

		it("uses verified receiver, valid clocks and panel-specific tie breakers without mixing groups", async () => {
			const result = await readMetricSamples(prisma, {
				...input,
				streamId: "3",
			});
			expect(result.streamIds).toEqual(["3", "4", "single"]);
			const values = (key: string) =>
				result.points
					.filter((p) => p.key === key)
					.map((p) => [(p.at - start) / 1000, p.source, p.value]);
			// Invalid clocks are absent, while every valid observation missing
			// the selected video breaks the line, even inside a 90-second gap.
			const after = [
				[12, "poll", null],
				[13, "poll", null],
				[14, "poll", null],
				[15, "poll", null],
				[20, "push", null],
				[25, "push", null],
				[30, "poll", null],
				[31, "push", null],
				[35, "push", null],
				[40, "poll", null],
				[42, "push", null],
				[50, "push", null],
				[51, "push", null],
				[60, "poll", null],
			];
			expect(values("bit")).toEqual([
				[0, "push", 0],
				[4, "push", null],
				[5, "push", null],
				[6, "poll", 3],
				[10.5, "push", null],
				[10.75, "push", null],
				[11, "poll", null],
				...after,
			]);
			expect(values("fps")).toEqual([
				[0, "poll", 24],
				[4, "push", null],
				[5, "push", null],
				[6, "poll", 30],
				[10.5, "push", null],
				[10.75, "push", null],
				[11, "poll", 60],
				...after,
			]);
			for (const key of ["bit", "fps", "key"]) {
				expect(
					result.points.find((p) => p.key === key && p.at === at(5)),
				).toMatchObject({ value: null, reason: "missing", source: "push" });
			}
			const automatic = await readMetricSamples(prisma, {
				...input,
				toMs: at(6),
				keys: ["bit"],
			});
			expect(automatic.streamIds).toEqual(["3"]);
			expect(automatic.points).toMatchObject([
				{ at: at(0), value: 0 },
				{ at: at(4), value: null },
				{ at: at(5), value: null, reason: "missing" },
				{ at: at(6), value: 3 },
			]);
			expect(values("key")[0]).toEqual([0, "push", null]);
			expect(values("seg")[0]).toEqual([0, "push", null]);
			expect(values("hls").slice(0, 2)).toEqual([
				[0, "poll", 0],
				[4, "push", 2],
			]);
			expect(JSON.stringify(result)).not.toContain("sensitive");
		});
		it("requires selection across distinct videos, preserves a single anonymous stream and validates history", async () => {
			const all = await readMetricSamples(prisma, { ...input, keys: ["fps"] });
			expect(all.points).toEqual([]);
			const narrow = {
				...input,
				fromMs: at(14),
				toMs: at(14),
				keys: ["fps"] as SampleWindow["keys"],
			};
			expect((await readMetricSamples(prisma, narrow)).points).toMatchObject([
				{ at: at(14), value: 59.94 },
			]);
			expect(await hasRunInput(prisma, { ...narrow, streamId: "3" })).toBe(
				true,
			);
			expect(await hasRunInput(prisma, { ...narrow, streamId: "9" })).toBe(
				false,
			);
		});
		it("handles previous Poll, push overlap before and after the requested window, resets, missing counters and zero", async () => {
			const rows = async (lo: number, hi: number) =>
				(
					await readMetricSamples(prisma, {
						...input,
						keys: ["corrupt"],
						fromMs: at(lo),
						toMs: at(hi),
					})
				).points;
			expect(await rows(29, 30)).toMatchObject([
				{ value: null, reason: "overlap" },
			]);
			expect(await rows(31, 40)).toMatchObject([
				{ value: null, reason: "reset" },
				{ value: null, reason: "missing" },
				{ value: 9, intervalMs: 10000 },
			]);
			expect(await rows(42, 60)).toMatchObject([
				{ value: null, reason: "missing" },
				{ value: 7, source: "push", intervalMs: 8000 },
				{ value: null, reason: "reset" },
				{ value: 0, source: "poll", intervalMs: 10000 },
			]);
		});
		it("requires all tenant, run and channel identities and a current encoding binding", async () => {
			// The historical staleness migration used its own clock for runs
			// without an at field. That synthetic clock cannot hide earlier data.
			const ctx = { prisma, tenant: { organizationId } } as ServerContext;
			await prisma.liveChannelRun.update({
				where: { id: runId },
				data: {
					status: "STOPPED",
					lastHeartbeatAt: instant(120),
					lastHeartbeat: { raw: {} },
				},
			});
			const legacy = await findMetricRun(ctx, channelId, runId);
			if (!legacy) throw new Error("Missing legacy fixture");
			expect(await metricWindowEnd(ctx, legacy, at(180))).toEqual(instant(60));
			expect(
				await latestMetricObservation(prisma, {
					...input,
					fromMs: at(5),
					nowMs: at(7),
				}),
			).toEqual(instant(6));
			expect(
				await latestMetricObservation(prisma, { ...input, nowMs: at(63) }),
			).toEqual(instant(60));
			expect(
				await latestMetricObservation(prisma, { ...input, nowMs: at(53) }),
			).toEqual(instant(51));
			expect(
				await latestMetricObservation(prisma, { ...input, nowMs: at(0) }),
			).toBeNull();
			expect(
				await latestMetricObservation(
					createTenantPrismaClient(runtime, other),
					input,
				),
			).toBeNull();
			for (const change of [
				{ organizationId: other },
				{ runId: randomUUID() },
				{ channelId: randomUUID() },
				{ encodingId: randomUUID() },
			]) {
				expect(
					await latestMetricObservation(prisma, { ...input, ...change }),
				).toBeNull();
				expect(
					await readMetricSamples(prisma, { ...input, ...change }),
				).toEqual({ streamIds: [], points: [] });
			}
			expect(
				await readMetricSamples(
					createTenantPrismaClient(runtime, other),
					input,
				),
			).toEqual({ streamIds: [], points: [] });
		});
		it("uses the first Push after the upper boundary for overlap but never returns out-of-window points", async () => {
			await prisma.webhookEvent.create({
				data: push(64, {
					timestamp: "2025-01-01T00:01:04.000123Z",
					...streams({ id: "3", rate: 24 }),
				}),
			});
			const tail = { ...input, fromMs: at(64), toMs: at(66), nowMs: at(66) };
			const latest = await latestMetricObservation(prisma, tail);
			expect(latest).toEqual(new Date(at(64) + 1));
			const sample = await readMetricSamples(prisma, {
				...tail,
				keys: ["fps"],
				toMs: latest?.getTime() ?? at(64),
			});
			expect(sample.points).toMatchObject([
				{ at: at(64) + 0.123, source: "push", value: 24 },
			]);
			await prisma.liveHeartbeat.create({ data: poll(80, counter(136)) });
			await prisma.webhookEvent.createMany({
				data: [push(70, counter(0)), push(83, counter(1))],
			});
			const query = {
				...input,
				keys: ["corrupt"] as SampleWindow["keys"],
				fromMs: at(79),
				toMs: at(80),
			};
			expect((await readMetricSamples(prisma, query)).points).toMatchObject([
				{ at: at(80), value: null, reason: "overlap" },
			]);
			// A legacy Poll may have returned a provider observation earlier
			// than the actual timeline point. Both must be selectable.
			await prisma.liveHeartbeat.create({
				data: poll(90, {
					timestamp: iso(86),
					...streams({ id: "3", rate: 24 }),
				}),
			});
			expect(
				await latestMetricObservation(prisma, { ...input, nowMs: at(92) }),
			).toEqual(instant(90));
		});
	},
);
