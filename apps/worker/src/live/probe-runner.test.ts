import type { AppPrismaClient } from "@bitovp/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const deleteUnderPrefix = vi.fn(async (_input: unknown) => ({
	deleted: 3,
}));
vi.mock("@bitovp/storage", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	probeReaperForCredential: () => ({
		deleteObjectsUnderPrefix: (input: unknown) => deleteUnderPrefix(input),
		verifyDeletePermission: async () => ({ ok: true, detail: "" }),
	}),
}));

import { createTenantDispatcher } from "../tenant/dispatch";
import {
	requireOrganizationId,
	runInOrganization,
	tenantService,
} from "../tenant/scope";
import {
	createAbandonedProbeLoop,
	createAbandonedProbeSweep,
	createProbeBatchProcessor,
	deterministicProbeId,
	PROBE_SETTING_KEY,
	requestProbeStop,
} from "./probe-runner";

/**
 *  PR4 — the batch runner's contracts: serial execution, the
 * abandon deadline's CENSORED record, resume-by-name, reap scope, and the
 * cleanup-failure note. The fake advances its clock ON sleep and mutates
 * channel status per a per-channel SCRIPT — the runner only ever observes
 * what the "worker" did, exactly like production.
 */

const DESIGNATION = {
	credentialId: "00000000-0000-4000-8000-00000000c0de",
	bitmovinAccountId: "00000000-0000-4000-8000-00000000acc7",
	bucket: "probe-bucket",
	prefix: "probes/startup/",
	abandonDeadlineMinutes: 8,
};

type FakeChannel = {
	id: string;
	name: string;
	purpose: string | null;
	status: string;
	createdAtMs: number;
	updatedAtMs: number;
	initialProvisionQueuedAt?: Date;
	runningSinceMs?: number | null;
	bitmovinEncodingId?: string | null;
};

function makeWorld(
	opts: {
		/** status sequence a channel walks through, one step per POLL. */
		script?: string[];
		designation?: Partial<typeof DESIGNATION> | null;
		channels?: FakeChannel[];
		retainedProvisionState?: string;
		stallProvisionRead?: "job" | "state";
	} = {},
) {
	let clock = 1_000_000;
	const channels: FakeChannel[] = opts.channels ?? [];
	const samples = new Map<string, Record<string, unknown>>();
	const enqueued: Array<{
		job: { liveChannelId: string; action: string };
		dedupe: string;
	}> = [];
	const events: string[] = [];
	const runsByChannel = new Map<string, { id: string }>();
	for (const c of channels) {
		if (c.status !== "CREATED") runsByChannel.set(c.id, { id: `run-${c.id}` });
	}
	function project(c: FakeChannel | undefined) {
		if (!c) return null;
		const run = runsByChannel.get(c.id);
		return {
			...c,
			error: null,
			runs: run
				? [
						{
							...run,
							bitmovinEncodingId: c.bitmovinEncodingId ?? null,
							previousProviderEncodingIds: [],
						},
					]
				: [],
		};
	}
	const schedules: Array<Record<string, unknown>> = [];
	const script = opts.script ?? [];
	let scriptIndex = 0;

	const prisma = {
		$transaction: async <T>(work: (db: unknown) => Promise<T>) => work(prisma),
		$queryRaw: vi.fn(async () => []),
		liveEffectClaim: { findFirst: vi.fn(async () => null) },
		liveSchedule: {
			findFirst: vi.fn(
				async ({
					where,
				}: {
					where: { liveChannelId: string; liveChannelRunId: string };
				}) =>
					schedules.find(
						(r) =>
							r.liveChannelId === where.liveChannelId &&
							r.liveChannelRunId === where.liveChannelRunId,
					) ?? null,
			),
			create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
				schedules.push(data);
				return data;
			}),
		},
		appSetting: {
			findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
				where.key === PROBE_SETTING_KEY && opts.designation !== null
					? { key: PROBE_SETTING_KEY, value: opts.designation ?? DESIGNATION }
					: null,
			),
		},
		liveChannel: {
			findFirst: vi.fn(async ({ where }: { where: { name: string } }) =>
				project(channels.find((c) => c.name === where.name)),
			),
			findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
				const hit = channels.find((c) => c.id === where.id);
				return project(hit);
			}),
			findMany: vi.fn(
				async ({
					where,
				}: {
					where: {
						id?: { gt: string };
						status?: string | { in: string[] };
						OR?: unknown[];
						runningSince?: { not: null; lt: Date };
						bitmovinEncodingId?: { not: null };
						updatedAt?: { lt: Date };
					};
				}) =>
					channels
						.filter(
							(c) =>
								c.purpose === "PROBE" &&
								(!where.id || c.id > where.id.gt) &&
								(!where.status ||
									(typeof where.status === "string"
										? c.status === where.status
										: where.status.in.includes(c.status))) &&
								(!where.OR || !!c.bitmovinEncodingId) &&
								(!where.runningSince ||
									(c.runningSinceMs != null &&
										c.runningSinceMs < where.runningSince.lt.getTime())) &&
								(!where.bitmovinEncodingId || c.bitmovinEncodingId != null) &&
								(!where.updatedAt ||
									c.updatedAtMs < where.updatedAt.lt.getTime()),
						)
						.sort((a, b) => a.id.localeCompare(b.id))
						.slice(0, 20)
						.map((c) => project(c)),
			),
			create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
				const created: FakeChannel = {
					id: data.id as string,
					name: data.name as string,
					purpose: data.purpose as string,
					status: data.status as string,
					createdAtMs: clock,
					updatedAtMs: clock,
				};
				channels.push(created);
				runsByChannel.set(created.id, { id: `run-${created.id.slice(0, 4)}` });
				events.push(`create:${created.name}`);
				return { id: created.id };
			}),
			updateMany: vi.fn(
				async ({
					where,
					data,
				}: {
					where: { id: string; status: string };
					data: { status?: string; initialProvisionQueuedAt?: Date };
				}) => {
					const hit = channels.find(
						(c) => c.id === where.id && c.status === where.status,
					);
					if (hit) {
						if (data.status) {
							hit.status = data.status;
							events.push(`claim:${hit.name}:${data.status}`);
						}
						if (data.initialProvisionQueuedAt)
							hit.initialProvisionQueuedAt = data.initialProvisionQueuedAt;
						return { count: 1 };
					}
					return { count: 0 };
				},
			),
		},
		liveChannelRun: {
			findFirst: vi.fn(
				async ({ where }: { where: { liveChannelId: string } }) =>
					runsByChannel.get(where.liveChannelId) ?? null,
			),
			updateMany: vi.fn(async () => ({ count: 1 })),
		},
		startupSample: {
			findFirst: vi.fn(
				async ({ where }: { where: { failedPhase?: string } }) =>
					[...samples.values()].find(
						(row) => row.failedPhase === where.failedPhase,
					) ?? null,
			),
			findUnique: vi.fn(
				async ({ where }: { where: { liveChannelRunId: string } }) =>
					samples.get(where.liveChannelRunId) ?? null,
			),
			create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
				samples.set(
					(data.liveChannelRunId as string) ?? (data.failedPhase as string),
					data,
				);
				events.push(`sample:${data.outcome}`);
				return data;
			}),
			update: vi.fn(
				async ({
					where,
					data,
				}: {
					where: { liveChannelRunId: string };
					data: Record<string, unknown>;
				}) => {
					const row = samples.get(where.liveChannelRunId) ?? {};
					samples.set(where.liveChannelRunId, { ...row, ...data });
					return data;
				},
			),
		},
	};

	const processor = createProbeBatchProcessor({
		prisma: prisma as unknown as AppPrismaClient,
		enqueueLiveJob: async (job, dedupe) => {
			enqueued.push({ job, dedupe });
			events.push(`enqueue:${job.action}`);
		},
		readLiveJob: async (id: string) => {
			if (opts.stallProvisionRead === "job") await new Promise(() => {});
			const entry = enqueued.find(({ dedupe }) => dedupe === id);
			if (!entry) return undefined;
			return {
				name: "live-channel",
				data: entry.job,
				getState: async () => {
					if (opts.stallProvisionRead === "state") await new Promise(() => {});
					return opts.retainedProvisionState ?? "waiting";
				},
			};
		},
		resolveCredential: async () => ({
			provider: "AWS_S3",
			config: {},
			secret: { accessKeyId: "a", secretAccessKey: "s" },
		}),
		now: () => new Date(clock),
		sleep: async (ms) => {
			clock += ms;
			// One script step per poll-sleep: the "worker" advances the newest
			// non-terminal probe.
			const target = channels.findLast(
				(c) => c.status !== "STOPPED" && c.status !== "ERROR",
			);
			if (target && scriptIndex < script.length) {
				const next = script[scriptIndex];
				scriptIndex += 1;
				if (next && next !== "-") {
					target.status = next;
					if (next === "RUNNING")
						target.bitmovinEncodingId = `encoding-${target.id}`;
					target.updatedAtMs = clock;
					events.push(`worker:${target.name}:${next}`);
				}
			}
		},
		pollIntervalMs: 5_000,
	});
	return {
		processor,
		prisma,
		channels,
		samples,
		enqueued,
		events,
		schedules,
		clockMs: () => clock,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

const BATCH = {
	requestId: "11111111-2222-4333-8444-555555555555",
	regions: ["AWS_AP_NORTHEAST_1"] as const,
	perRegion: 1,
};

beforeEach(() => {
	deleteUnderPrefix.mockClear();
});

describe("probe batch runner", () => {
	it("happy path: create → provision → RUNNING → stop claim → reap the probe's OWN subtree", async () => {
		const world = makeWorld({ script: ["RUNNING", "-", "STOPPED"] });
		const result = (await world.processor(BATCH)) as {
			outcomes: Array<Record<string, unknown>>;
		};
		expect(result.outcomes[0]).toMatchObject({ outcome: "RUNNING" });
		expect(world.enqueued.map((e) => e.job.action)).toEqual(["provision"]);
		expect(world.channels[0]?.initialProvisionQueuedAt).toBeInstanceOf(Date);
		const channelId = world.channels[0]?.id as string;
		// The reap scope is the designated area + THIS probe — never wider.
		expect(deleteUnderPrefix).toHaveBeenCalledWith({
			bucket: "probe-bucket",
			prefix: `probes/startup/${channelId}/`,
		});
		// The stop rode a claim, not a bare enqueue.
		expect(world.schedules).toEqual([
			expect.objectContaining({
				liveChannelId: channelId,
				liveChannelRunId: `run-${channelId.slice(0, 4)}`,
				action: "STOP",
				status: "ARMED",
			}),
		]);
	});

	it("abandon deadline: still PROVISIONING past the deadline records CENSORED and moves on", async () => {
		// Script never reaches RUNNING; sleeps advance 5s each — the deadline
		// (8 min) passes after ~96 polls.
		const world = makeWorld({ script: [] });
		const result = (await world.processor(BATCH)) as {
			outcomes: Array<Record<string, unknown>>;
		};
		expect(result.outcomes[0]).toMatchObject({ outcome: "CENSORED" });
		const sample = [...world.samples.values()][0];
		expect(sample).toMatchObject({ source: "PROBE", outcome: "CENSORED" });
		// No stop was enqueued — the in-flight provision is not fought; the
		// fuse + reconciler own the encoder side.
		expect(world.enqueued.map((e) => e.job.action)).toEqual(["provision"]);
	});

	it("a probe that never got a RUN still leaves evidence — no-run CENSORED with a dedupe marker (review-pr34 m2), and a CREATED resume re-enqueues provision", async () => {
		// The channel row exists (a prior attempt crashed between create and
		// enqueue) but no run was ever provisioned. The old recorders
		// returned early on !runId — the batch "finished" with a silent hole
		// in the region's history.
		const id = deterministicProbeId(BATCH.requestId, BATCH.regions[0], 1);
		const world = makeWorld({
			script: [],
			channels: [
				{
					id,
					name: "probe-11111111-AWS_AP_NORTHEAST_1-1",
					purpose: "PROBE",
					status: "CREATED",
					createdAtMs: 0,
					updatedAtMs: 0,
				},
			],
		});
		const result = (await world.processor(BATCH)) as {
			outcomes: Array<Record<string, unknown>>;
		};
		expect(result.outcomes[0]).toMatchObject({ outcome: "CENSORED" });
		const sample = [...world.samples.values()].find(
			(row) => row.failedPhase === `no-run:${id}`,
		);
		expect(sample).toMatchObject({ source: "PROBE", outcome: "CENSORED" });
		// The resume arm re-enqueued provision for the CREATED row — same
		// dedupe id, so a still-queued original makes this a no-op.
		expect(world.enqueued.map((e) => e.job.action)).toEqual(["provision"]);
		expect(world.channels[0]?.initialProvisionQueuedAt).toBeInstanceOf(Date);
	});

	it.each([
		"failed",
		"completed",
		"unknown",
	])("does not report a retained %s probe delivery as queued after a duplicate add", async (retainedProvisionState) => {
		const id = deterministicProbeId(BATCH.requestId, BATCH.regions[0], 1);
		const world = makeWorld({
			retainedProvisionState,
			channels: [
				{
					id,
					name: "probe-11111111-AWS_AP_NORTHEAST_1-1",
					purpose: "PROBE",
					status: "CREATED",
					createdAtMs: 0,
					updatedAtMs: 0,
				},
			],
		});
		const result = await world.processor(BATCH);
		expect(result.outcomes[0]?.outcome).toBe("CENSORED");
		expect(world.enqueued).toEqual([
			{
				job: { liveChannelId: id, action: "provision" },
				dedupe: `probe-${id}`,
			},
		]);
		expect(world.channels[0]?.initialProvisionQueuedAt).toBeUndefined();
	});

	it.each([
		"job",
		"state",
	] as const)("keeps watching the probe if readback stalls at the %s", async (stallProvisionRead) => {
		vi.useFakeTimers();
		try {
			const world = makeWorld({ stallProvisionRead });
			const onFinished = vi.fn();
			void world.processor(BATCH).then(onFinished);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(onFinished).toHaveBeenCalledWith(
				expect.objectContaining({
					outcomes: [expect.objectContaining({ outcome: "CENSORED" })],
				}),
			);
			expect(world.enqueued).toHaveLength(1);
			expect(world.channels[0]?.initialProvisionQueuedAt).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("serial per region: probe 2 is not created until probe 1 is terminal", async () => {
		const world = makeWorld({
			script: ["RUNNING", "STOPPED", "RUNNING", "STOPPED"],
		});
		await world.processor({ ...BATCH, perRegion: 2 });
		const createTwo = world.events.indexOf(
			"create:probe-11111111-AWS_AP_NORTHEAST_1-2",
		);
		const oneStopped = world.events.findIndex((e) =>
			e.includes("probe-11111111-AWS_AP_NORTHEAST_1-1:STOPPED"),
		);
		expect(createTwo).toBeGreaterThan(oneStopped);
	});

	it("resume: a terminal probe of the same batch is SKIPPED — no second billing", async () => {
		const world = makeWorld({
			channels: [
				{
					id: "existing-1",
					name: "probe-11111111-AWS_AP_NORTHEAST_1-1",
					purpose: "PROBE",
					status: "STOPPED",
					createdAtMs: 0,
					updatedAtMs: 0,
				},
			],
		});
		const result = (await world.processor(BATCH)) as {
			outcomes: Array<Record<string, unknown>>;
		};
		expect(result.outcomes[0]).toMatchObject({ outcome: "SKIPPED" });
		expect(world.enqueued).toHaveLength(0);
	});

	it("a cleanup failure is recorded ON the sample — SANITIZED (C20): the class persists, the raw driver text stays in the log", async () => {
		deleteUnderPrefix.mockRejectedValueOnce(
			Object.assign(new Error("Access Denied: arn:aws:iam::12345:user/x"), {
				Code: "AccessDenied",
				$metadata: { httpStatusCode: 403 },
			}),
		);
		const world = makeWorld({ script: ["RUNNING", "-", "STOPPED"] });
		const result = (await world.processor(BATCH)) as {
			outcomes: Array<Record<string, unknown>>;
		};
		expect(result.outcomes[0]).toMatchObject({
			outcome: "RUNNING",
			cleanupError: "Storage request failed: AccessDenied (upstream 403)",
		});
		const sample = [...world.samples.values()][0] as {
			cleanupError?: string;
		};
		expect(sample.cleanupError).toBe(
			"Storage request failed: AccessDenied (upstream 403)",
		);
		// The IAM arn from the raw message must NOT reach the persisted column.
		expect(sample.cleanupError).not.toContain("arn:aws");
	});

	it("refuses to run without a designation — loudly, not silently", async () => {
		const world = makeWorld({ designation: null });
		await expect(world.processor(BATCH)).rejects.toThrow(/designated/);
	});

	it("a LEGACY designation missing the Bitmovin account is treated as no-designation — the loader guard is load-bearing (review-287 M2)", async () => {
		// The row exists but predates the account requirement. loadProbeDesignation
		// must return null (not a half-built plan that dies at provision), so the
		// batch refuses loudly and NO probe channel is created.
		const world = makeWorld({
			designation: {
				credentialId: DESIGNATION.credentialId,
				bucket: DESIGNATION.bucket,
				prefix: DESIGNATION.prefix,
				abandonDeadlineMinutes: DESIGNATION.abandonDeadlineMinutes,
				// bitmovinAccountId deliberately absent (legacy shape).
			},
		});
		await expect(world.processor(BATCH)).rejects.toThrow(/designated/);
		expect(world.events.filter((e) => e.startsWith("create:"))).toEqual([]);
	});
});

describe("abandoned probe recovery", () => {
	it("schedules other tenants' STOPs while a probe lock waits, without overlapping the blocked tenant", async () => {
		const first = "00000000-0000-4000-8000-000000000001";
		const second = "00000000-0000-4000-8000-000000000002";
		const dispatch = createTenantDispatcher({
			organization: { findMany: async () => [{ id: first }, { id: second }] },
		});
		const world = (id: string) =>
			makeWorld({
				channels: [
					{
						id,
						name: id,
						status: "RUNNING",
						purpose: "PROBE",
						bitmovinEncodingId: `encoder-${id}`,
						runningSinceMs: 0,
						createdAtMs: 0,
						updatedAtMs: 0,
					},
				],
			});
		const blocked = world("blocked");
		const ready = world("ready");
		let release!: (error: Error) => void;
		blocked.prisma.$queryRaw.mockReturnValueOnce(
			new Promise<never[]>((_, reject) => {
				release = reject;
			}),
		);
		const failures: string[] = [];
		const loop = tenantService(() => {
			const tenant = requireOrganizationId() === first ? blocked : ready;
			return createAbandonedProbeLoop(
				tenant.prisma as unknown as AppPrismaClient,
				() => failures.push(requireOrganizationId()),
			);
		});
		await dispatch(() => loop.run());
		await runInOrganization(second, () => loop.drain());
		expect(ready.schedules).toMatchObject([{ liveChannelId: "ready" }]);
		expect(blocked.schedules).toEqual([]);
		await dispatch(() => loop.run());
		await runInOrganization(second, () => loop.drain());
		expect(blocked.prisma.$queryRaw).toHaveBeenCalledTimes(1);
		expect(ready.prisma.$queryRaw).toHaveBeenCalledTimes(2);
		release(new Error("channel lock timeout"));
		await runInOrganization(first, () => loop.drain());
		expect(failures).toEqual([first]);
		await dispatch(() => loop.run());
		await dispatch(() => loop.drain());
		expect(blocked.schedules).toMatchObject([{ liveChannelId: "blocked" }]);
		expect(ready.schedules).toHaveLength(1);
	});

	it("reaches a later probe beyond a page of pending stops", async () => {
		const channels = Array.from({ length: 21 }, (_, n) => ({
			id: `probe-${String(n).padStart(2, "0")}`,
			name: `probe-${n}`,
			status: "RUNNING",
			purpose: "PROBE",
			runningSinceMs: 0,
			createdAtMs: 0,
			updatedAtMs: 0,
			bitmovinEncodingId: `encoder-${n}`,
		}));
		const world = makeWorld({ channels });
		const sweep = createAbandonedProbeSweep(
			world.prisma as unknown as AppPrismaClient,
		);
		expect(await sweep(new Date(600_000))).toBe(20);
		expect(await sweep(new Date(600_000))).toBe(1);
		expect(world.schedules.at(-1)?.liveChannelId).toBe("probe-20");
	});
	it("reconstructs an open fired handoff for an old STOPPING probe and never schedules its successor", async () => {
		const channel = {
			id: "old-probe",
			purpose: "PROBE",
			name: "old",
			status: "STOPPING",
			bitmovinEncodingId: "enc",
			createdAtMs: 0,
			updatedAtMs: 0,
		};
		const world = makeWorld({ channels: [channel] });
		const db = world.prisma as unknown as AppPrismaClient;
		expect(await requestProbeStop(db, channel.id, "old-run", new Date())).toBe(
			"unconfirmed",
		);
		expect(
			await requestProbeStop(db, channel.id, "run-old-probe", new Date()),
		).toBe("scheduled");
		expect(
			await requestProbeStop(db, channel.id, "run-old-probe", new Date()),
		).toBe("pending");
		expect(world.schedules).toEqual([
			expect.objectContaining({
				liveChannelRunId: "run-old-probe",
				action: "STOP",
				status: "FIRED",
				firedAt: expect.any(Date),
			}),
		]);
	});
	it("reports an unconfirmed stop after the deadline and retains output while a queued action is refused", async () => {
		const world = makeWorld({ script: ["RUNNING"] });
		const result = await world.processor(BATCH);
		expect(result.outcomes[0]?.cleanupError).toMatch(/stop was not confirmed/);
		expect(deleteUnderPrefix).not.toHaveBeenCalled();
	});

	it("also stops an ERROR probe still holding an encoding pointer (review-pr34 Q3) — and leaves pointer-less ERROR rows alone", async () => {
		const world = makeWorld({
			channels: [
				{
					id: "err-with-encoding",
					name: "probe-err-1",
					purpose: "PROBE",
					status: "ERROR",
					createdAtMs: 0,
					updatedAtMs: 0,
					bitmovinEncodingId: "enc-1",
				},
				{
					// ERROR before an encoding ever existed — nothing to stop.
					id: "err-bare",
					name: "probe-err-2",
					purpose: "PROBE",
					status: "ERROR",
					createdAtMs: 0,
					updatedAtMs: 0,
					bitmovinEncodingId: null,
				},
			],
		});
		const stopped = await createAbandonedProbeSweep(
			world.prisma as unknown as AppPrismaClient,
		)(new Date(10 * 60_000));
		expect(stopped).toBe(1);
		expect(world.schedules).toEqual([
			expect.objectContaining({
				action: "STOP",
				status: "ARMED",
				liveChannelRunId: `run-${world.channels[0]?.id}`,
			}),
		]);
		expect(world.channels[0]?.status).toBe("ERROR");
		expect(world.channels[1]?.status).toBe("ERROR");
	});

	it("stops a RUNNING probe nobody is driving — even while the heartbeat sweep keeps bumping updatedAt (review-pr34 B2)", async () => {
		// updatedAtMs is FRESH on purpose: the heartbeat sweep polls every
		// RUNNING channel every 30s and bumps it, which made an updatedAt
		// cutoff dead code. The reconciler must key on runningSince — the
		// event time the probe owns.
		const world = makeWorld({
			channels: [
				{
					id: "zombie-1",
					name: "probe-dead-runner-1",
					bitmovinEncodingId: "encoder",
					purpose: "PROBE",
					status: "RUNNING",
					createdAtMs: 0,
					updatedAtMs: 10 * 60_000 - 1_000,
					runningSinceMs: 0,
				},
				{
					// runningSince NULL — RUNNING in our row but the event time
					// never landed (mid-transition). The `not: null` half of the
					// filter must leave it for the deadline/caps paths.
					id: "mid-transition",
					name: "probe-dead-runner-2",
					purpose: "PROBE",
					status: "RUNNING",
					createdAtMs: 0,
					updatedAtMs: 0,
					runningSinceMs: null,
				},
			],
		});
		const stopped = await createAbandonedProbeSweep(
			world.prisma as unknown as AppPrismaClient,
		)(new Date(10 * 60_000));
		expect(stopped).toBe(1);
		expect(world.schedules).toEqual([
			expect.objectContaining({
				action: "STOP",
				status: "ARMED",
				liveChannelRunId: `run-${world.channels[0]?.id}`,
			}),
		]);
		expect(world.channels[0]?.status).toBe("RUNNING");
		expect(world.channels[1]?.status).toBe("RUNNING");
	});
});
