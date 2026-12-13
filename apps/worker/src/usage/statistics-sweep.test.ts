import type BitmovinApi from "@bitmovin/api-sdk";
import type { AppPrismaClient } from "@bitovp/db";
import { describe, expect, it, vi } from "vitest";
import { runInOrganization } from "../tenant/scope";
import { createSweepCoordinator } from "../tenant/sweep-coordinator";
import {
	completeUsageWindow,
	createUsageStatisticsProvider,
	localCalendarDay,
	runScheduledUsageSweep,
	scheduleUsageSweep,
	sweepUsageStatistics,
	USAGE_SWEEP_CHUNK_DAYS,
	USAGE_SWEEP_FIRST_DELAY_MS,
	USAGE_SWEEP_INTERVAL_MS,
	type UsageStatisticsProvider,
	usageSweepFrom,
} from "./statistics-sweep";

/**
 *  / rev426. The sweep backfills the retention window for every
 * account × kind that has no cursor, re-reads the trailing days behind the
 * cursor otherwise, chunks every date-range call to ≤25 days, upserts on
 * account × date × kind, advances the cursor only after a chunk is stored
 * (R1: a failed live read never hides behind a stored VOD day), skips a
 * provider row without a date, and stops the tick on a 429 while a plain
 * failure only skips that account × kind. The provider seam hands the SDK
 * local-calendar dates (R3) and refuses a truncated page (O1).
 */
const resourceScopeVersion = "33333333-3333-4333-8333-333333333333";
type Row = Record<string, unknown>;
function fakePrisma(
	accounts: string[],
	stored: Row[] = [],
	cursors: Row[] = [],
) {
	const rows: Row[] = [...stored];
	let nextId = 0;
	const cursorRows: Row[] = cursors.map((cursor) => ({
		id: String(++nextId),
		...cursor,
	}));
	const upserts: Row[] = [];
	const cursorOf = (accountId: string, kind: string) =>
		cursorRows.find(
			(c) => c.bitmovinAccountId === accountId && c.kind === kind,
		);
	const dbNow = vi.fn(() => NOW);
	const owners = new Map(
		accounts.map((id) => [
			id,
			{ id, resourceScopeVersion, resourceScopeSince: new Date("2022-05-01") },
		]),
	);
	const fixture = {
		owners,
		afterCommit: vi.fn(),
		rows,
		cursorRows,
		upserts,
		dbNow,
		prisma: {
			$queryRaw: async (sql: TemplateStringsArray, id?: string) =>
				id && !owners.has(id)
					? []
					: [
							{
								...(id && owners.get(id)),
								...(sql.join("").includes("clock_timestamp()")
									? { now: dbNow() }
									: {}),
							},
						],
			$transaction: async (fn: (tx: AppPrismaClient) => Promise<unknown>) => {
				const outcome = await fn(fixture.prisma);
				fixture.afterCommit();
				return outcome;
			},
			bitmovinAccount: {
				findMany: async () =>
					[...owners.values()].map((account) => ({ ...account })),
			},
			usageSweepCursor: {
				updateMany: async (args: {
					where: {
						bitmovinAccountId: string;
						kind: string;
						sweptThrough: { lte: Date };
						sweptAt: { lte: Date };
					};
					data: Row;
				}) => {
					const c = cursorOf(args.where.bitmovinAccountId, args.where.kind);
					if (
						!c ||
						(c.sweptThrough as Date).getTime() >
							args.where.sweptThrough.lte.getTime() ||
						(c.sweptAt as Date).getTime() > args.where.sweptAt.lte.getTime()
					)
						return { count: 0 };
					Object.assign(c, args.data);
					return { count: 1 };
				},
				findUnique: async (args: {
					where: {
						bitmovinAccountId_kind: { bitmovinAccountId: string; kind: string };
					};
				}) => {
					const k = args.where.bitmovinAccountId_kind;
					const c = cursorOf(k.bitmovinAccountId, k.kind);
					return c
						? { id: c.id, sweptThrough: c.sweptThrough, sweptAt: c.sweptAt }
						: null;
				},
				upsert: async (args: {
					where: {
						bitmovinAccountId_kind: { bitmovinAccountId: string; kind: string };
					};
					create: Row;
					update: Row;
				}) => {
					const k = args.where.bitmovinAccountId_kind;
					const c = cursorOf(k.bitmovinAccountId, k.kind);
					if (c) return Object.assign(c, args.update);
					const cursor = { id: String(++nextId), ...args.create };
					cursorRows.push(cursor);
					return cursor;
				},
			},
			usageDailyStatistic: {
				findMany: async ({
					where,
				}: {
					where: {
						bitmovinAccountId: string;
						kind: string;
						date: { in: Date[] };
						fetchedAt: { gte: Date };
					};
				}) =>
					rows.filter(
						(r) =>
							r.bitmovinAccountId === where.bitmovinAccountId &&
							r.kind === where.kind &&
							where.date.in.some(
								(d) => d.getTime() === (r.date as Date).getTime(),
							) &&
							(r.fetchedAt as Date) >= where.fetchedAt.gte,
					),
				upsert: async (args: {
					where: { bitmovinAccountId_date_kind: Row };
					create: Row;
					update: Row;
				}) => {
					upserts.push(args.create);
					const key = args.where.bitmovinAccountId_date_kind;
					const existing = rows.find(
						(r) =>
							r.bitmovinAccountId === key.bitmovinAccountId &&
							(r.date as Date).getTime() === (key.date as Date).getTime() &&
							r.kind === key.kind,
					);
					if (existing) Object.assign(existing, args.update);
					else rows.push({ ...args.create });
					return existing ?? args.create;
				},
			},
		} as unknown as AppPrismaClient,
	};
	return fixture;
}
const NOW = new Date("2026-09-06T12:00:00Z");
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);
const keyOf = (d: unknown) => (d as Date).toISOString().slice(0, 10);

it.each([
	0,
	USAGE_SWEEP_INTERVAL_MS - 5 * 60_000,
])("resumes six-hour usage refreshes after a boot at %d without refreshing early", async (bootAt) => {
	vi.useFakeTimers();
	try {
		const org = "10000000-0000-4000-8000-000000000001";
		let expires = bootAt ? USAGE_SWEEP_INTERVAL_MS : 0;
		const redis = {
			set: async () => {
				if (performance.now() < expires) return null;
				expires = Infinity;
				return "OK";
			},
			eval: async (
				script: string,
				_n: number,
				_key: string,
				_owner: string,
				ms: number,
			) => {
				if (script.includes("'idle'")) expires = performance.now() + ms;
				return 1;
			},
		};
		const work = vi.fn(async () => true);
		const run = createSweepCoordinator(redis, () => false)(
			"usage",
			USAGE_SWEEP_INTERVAL_MS,
			work,
		);
		await vi.advanceTimersByTimeAsync(bootAt);
		scheduleUsageSweep(() => runInOrganization(org, run));
		const firstDue =
			USAGE_SWEEP_FIRST_DELAY_MS +
			(bootAt ? USAGE_SWEEP_INTERVAL_MS - bootAt : 0);
		await vi.advanceTimersByTimeAsync(firstDue - 1);
		expect(work).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(work).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(USAGE_SWEEP_INTERVAL_MS - 1);
		expect(work).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(work).toHaveBeenCalledTimes(2);
	} finally {
		vi.clearAllTimers();
		vi.useRealTimers();
	}
});

it("propagates enumeration failures and requests a bounded retry for partial provider failures", async () => {
	const { prisma } = fakePrisma(["account"]);
	const providerFor = vi.fn(async () => ({
		listDaily: async () => {
			throw Object.assign(new Error("limited"), { httpStatusCode: 429 });
		},
	}));
	const log = vi.fn();
	const refresh = () =>
		runScheduledUsageSweep({ prisma, providerFor, log, now: () => NOW });
	vi.spyOn(prisma.bitmovinAccount, "findMany").mockRejectedValueOnce(
		new Error("query failed"),
	);
	await expect(refresh()).rejects.toThrow("query failed");
	expect(providerFor).not.toHaveBeenCalled();
	await expect(refresh()).resolves.toEqual({ retryAfterMs: 300_000 });
	expect(providerFor).toHaveBeenCalledOnce();
	await expect(
		runScheduledUsageSweep({
			prisma,
			providerFor: async () => ({ listDaily: async () => [] }),
			log,
			now: () => NOW,
		}),
	).resolves.toBe(true);
});

it("retries only failed account/kind pairs across midnight and keeps the earliest six-hour refresh after recovery", async () => {
	const db = fakePrisma(["healthy", "partial"]);
	const first = new Date("2026-09-06T23:58:00Z").getTime();
	let elapsed = 0;
	const calls = new Set<string>();
	const providers: string[] = [];
	let fail = true;
	const tick = () =>
		runScheduledUsageSweep({
			prisma: db.prisma,
			log: () => {},
			now: () => new Date(first + elapsed),
			providerFor: async (id) => {
				providers.push(id);
				return {
					listDaily: async (kind, from) => {
						calls.add(`${id}/${kind}`);
						if (fail && id === "partial" && kind === "LIVE")
							throw new Error("offline");
						return [{ date: from }];
					},
				};
			},
		});
	expect(await tick()).toEqual({ retryAfterMs: 300_000 });
	const saved = db.upserts.length;
	providers.length = 0;
	calls.clear();
	elapsed = 300_000;
	expect(await tick()).toEqual({ retryAfterMs: 300_000 });
	expect(providers).toEqual(["partial"]);
	expect([...calls]).toEqual(["partial/LIVE"]);
	expect(db.upserts).toHaveLength(saved);
	fail = false;
	elapsed = 600_000;
	expect(await tick()).toEqual({
		retryAfterMs: USAGE_SWEEP_INTERVAL_MS - elapsed,
	});
	expect([...calls]).toEqual(["partial/LIVE"]);
	calls.clear();
	elapsed = USAGE_SWEEP_INTERVAL_MS;
	expect(await tick()).toEqual({ retryAfterMs: 600_000 });
	expect([...calls]).toEqual(["healthy/VOD", "healthy/LIVE", "partial/VOD"]);
});

it("keeps a partially stored historical chunk eligible on the five-minute retry", async () => {
	const db = fakePrisma(["acct"]);
	const calls: string[] = [];
	const tick = () =>
		runScheduledUsageSweep({
			prisma: db.prisma,
			log: () => {},
			providerFor: async () => ({
				listDaily: async (kind, from) => {
					calls.push(`${kind}/${from}`);
					if (calls.length === 2) throw new Error("interrupted");
					return [];
				},
			}),
		});
	expect(await tick()).toEqual({ retryAfterMs: 300_000 });
	const initial = calls.length;
	db.dbNow.mockReturnValue(new Date(NOW.getTime() + 300_000));
	expect(await tick()).toEqual({
		retryAfterMs: USAGE_SWEEP_INTERVAL_MS - 300_000,
	});
	expect(calls.slice(initial)).toEqual([
		"VOD/2026-06-30",
		"VOD/2026-07-25",
		"VOD/2026-08-19",
	]);
});

it.each([
	["incremental", "2026-09-02"],
	["second window", "2026-07-04"],
	["first window", "2026-06-09"],
	["replacement", "2026-09-02"],
] as const)("requires continuous coverage when usage is reset during the %s read", async (mode, delayedStart) => {
	const pair = { bitmovinAccountId: "acct", kind: "VOD" };
	const warm = mode === "incremental" || mode === "replacement";
	const db = fakePrisma(
		["acct"],
		[{ ...pair, date: day("2026-06-09"), fetchedAt: day("2026-09-05") }],
		warm
			? [
					{
						...pair,
						sweptAt: day("2026-09-05"),
						sweptThrough: day("2026-09-05"),
					},
				]
			: [],
	);
	const calls: string[] = [];
	let suspend!: () => void;
	let resume!: () => void;
	const outstanding = new Promise<void>((resolve) => {
		suspend = resolve;
	});
	const release = new Promise<void>((resolve) => {
		resume = resolve;
	});
	let reset = false;
	const tick = () =>
		runScheduledUsageSweep({
			prisma: db.prisma,
			log: () => {},
			providerFor: async () => ({
				listDaily: async (kind, from, to) => {
					calls.push(`${kind}/${from}`);
					if (!reset && kind === "VOD" && from === delayedStart) {
						suspend();
						await release;
					}
					if (
						mode === "first window" &&
						kind === "VOD" &&
						from === "2026-07-04"
					)
						throw new Error("Stopped after the first stored window");
					return completeUsageWindow(
						[{ date: from, bytesEncoded: 1 }],
						from,
						to,
					);
				},
			}),
		});
	const delayed = tick();
	await outstanding;
	reset = true;
	db.rows.length = 0;
	db.cursorRows.length = 0;
	if (mode === "replacement") {
		// The replacement can carry an older observation timestamp. Its
		// identity, not ordering by time, distinguishes the new history.
		const fetchedAt = new Date(NOW.getTime() - 1000);
		db.cursorRows.push({
			...pair,
			id: "replacement",
			sweptAt: fetchedAt,
			sweptThrough: day("2026-07-03"),
		});
		for (const { date } of completeUsageWindow([], "2026-06-09", "2026-07-03"))
			db.rows.push({
				...pair,
				date: day(String(date)),
				fetchedAt,
				bytesEncoded: 42,
			});
	}
	resume();
	expect(await delayed).toEqual({ retryAfterMs: 300_000 });
	const vod = () => db.rows.filter((r) => r.kind === "VOD");
	const cursor = () => db.cursorRows.find((r) => r.kind === "VOD");
	const partial = mode === "first window" || mode === "replacement";
	expect(vod()).toHaveLength(partial ? 25 : 0);
	if (partial) expect(cursor()?.sweptThrough).toEqual(day("2026-07-03"));
	else expect(cursor()).toBeUndefined();
	if (mode === "replacement") {
		expect(cursor()?.id).toBe("replacement");
		expect(vod().every((row) => row.bytesEncoded === 42)).toBe(true);
	}
	calls.length = 0;
	db.dbNow.mockReturnValue(new Date(NOW.getTime() + 300_000));
	await tick();
	expect(calls[0]).toBe(partial ? "VOD/2026-06-30" : "VOD/2026-06-09");
	expect(calls.every((call) => call.startsWith("VOD/"))).toBe(true);
	expect(cursor()?.sweptThrough).toEqual(day("2026-09-06"));
	expect(
		vod()
			.map((row) => keyOf(row.date))
			.sort(),
	).toEqual(
		completeUsageWindow([], "2026-06-09", "2026-09-06").map(({ date }) => date),
	);
});

it("orders each window against manual imports before and during its provider request", async () => {
	const db = fakePrisma(["acct"]);
	const time = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
	const manual = (date: string, fetchedAt: Date) => {
		db.rows.push({
			bitmovinAccountId: "acct",
			kind: "VOD",
			date: day(date),
			fetchedAt,
			bytesEncoded: 7,
		});
	};
	const result = await runScheduledUsageSweep({
		prisma: db.prisma,
		log: () => {},
		providerFor: async () => ({
			listDaily: async (kind, from) => {
				if (kind === "VOD" && from === "2026-06-09") {
					manual("2026-07-04", time(1));
					db.dbNow.mockReturnValue(time(2));
				}
				if (kind === "VOD" && from === "2026-07-04") {
					manual("2026-07-05", time(3));
					db.dbNow.mockReturnValue(time(4));
					return [
						{ date: from, bytesEncoded: 42 },
						{ date: "2026-07-05", bytesEncoded: 42 },
					];
				}
				if (kind === "VOD" && from === "2026-08-23")
					db.dbNow.mockReturnValue(time(6));
				return [];
			},
		}),
	});
	expect(db.rows).toMatchObject([
		{ bytesEncoded: 42, fetchedAt: time(2) },
		{ bytesEncoded: 7, fetchedAt: time(3) },
	]);
	expect(db.cursorRows).toMatchObject([
		{ kind: "VOD", sweptAt: time(4), sweptThrough: day("2026-09-06") },
		{ kind: "LIVE", sweptAt: time(6), sweptThrough: day("2026-09-06") },
	]);
	expect(result).toEqual({ retryAfterMs: USAGE_SWEEP_INTERVAL_MS - 2000 });
});

it.each([
	["2026-07-03", 300_000],
	["2026-09-06", USAGE_SWEEP_INTERVAL_MS - 60_000],
] as const)("uses the winning refresh coverage through %s to schedule the next pass", async (through, retryAfterMs) => {
	const db = fakePrisma(["acct"]);
	const winner = new Date(NOW.getTime() + 1000);
	const calls: string[] = [];
	const tick = () =>
		runScheduledUsageSweep({
			prisma: db.prisma,
			log: () => {},
			providerFor: async () => ({
				listDaily: async (kind, from) => {
					calls.push(`${kind}/${from}`);
					if (calls.length === 1) {
						// Automatic import can finish one chunk, then fail independently.
						db.cursorRows.push({
							bitmovinAccountId: "acct",
							kind,
							sweptAt: winner,
							sweptThrough: day(through),
						});
						db.dbNow.mockReturnValue(new Date(winner.getTime() + 60_000));
					}
					return [{ date: from, bytesEncoded: 1 }];
				},
			}),
		});
	expect(await tick()).toEqual({ retryAfterMs });
	expect(db.upserts.every((row) => row.kind === "LIVE")).toBe(true);
	expect(db.cursorRows[0]).toMatchObject({
		kind: "VOD",
		sweptAt: winner,
		sweptThrough: day(through),
	});
	const previous = calls.length;
	db.dbNow.mockReturnValue(new Date(winner.getTime() + 360_000));
	await tick();
	expect(calls.slice(previous)).toEqual(
		through === "2026-09-06"
			? []
			: ["VOD/2026-06-30", "VOD/2026-07-25", "VOD/2026-08-19"],
	);
});

it("retries only the kind that started reading the previous day after UTC midnight", async () => {
	const db = fakePrisma(["acct"]);
	db.dbNow.mockReturnValue(new Date("2026-09-06T23:59:59Z"));
	const calls: string[] = [];
	const tick = () =>
		runScheduledUsageSweep({
			prisma: db.prisma,
			log: () => {},
			providerFor: async () => ({
				listDaily: async (kind, _, to) => {
					calls.push(kind);
					if (kind === "VOD" && to === "2026-09-06")
						db.dbNow.mockReturnValue(new Date("2026-09-07T00:00:01Z"));
					return [];
				},
			}),
		});
	expect(await tick()).toEqual({ retryAfterMs: 300_000 });
	calls.length = 0;
	db.dbNow.mockReturnValue(new Date("2026-09-07T00:05:01Z"));
	expect(await tick()).toEqual({
		retryAfterMs: USAGE_SWEEP_INTERVAL_MS - 302_000,
	});
	expect(calls).toEqual(["LIVE"]);
	expect(db.cursorRows).toMatchObject([
		{ kind: "VOD", sweptThrough: day("2026-09-06") },
		{ kind: "LIVE", sweptThrough: day("2026-09-07") },
	]);
});

it("respects a complete refresh committed while the provider was being prepared", async () => {
	const db = fakePrisma(["acct"]);
	const winner = new Date(NOW.getTime() + 1000);
	const result = await runScheduledUsageSweep({
		prisma: db.prisma,
		log: () => {},
		providerFor: async () => {
			db.cursorRows.push({
				bitmovinAccountId: "acct",
				kind: "VOD",
				sweptAt: winner,
				sweptThrough: day("2026-09-06"),
			});
			db.dbNow.mockReturnValue(new Date(winner.getTime() + 60_000));
			return { listDaily: async (_, from) => [{ date: from }] };
		},
	});
	expect(db.cursorRows[0]?.sweptAt).toEqual(winner);
	expect(db.upserts.every((row) => row.kind === "LIVE")).toBe(true);
	expect(result).toEqual({ retryAfterMs: USAGE_SWEEP_INTERVAL_MS - 60_000 });
});

it.each([
	0, 60_000,
])("keeps the committed answer when another replica returns after %d ms", async (elapsed) => {
	const db = fakePrisma(["acct"]);
	const later = new Date(NOW.getTime() + elapsed);
	let signalRead!: () => void;
	let resume!: () => void;
	const reading = new Promise<void>((resolve) => {
		signalRead = resolve;
	});
	const released = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const tick = (stale: boolean) =>
		runScheduledUsageSweep({
			prisma: db.prisma,
			log: () => {},
			providerFor: async () => ({
				listDaily: async (kind, from) => {
					if (stale && kind === "VOD") {
						signalRead();
						await released;
					}
					return [{ date: from, bytesEncoded: stale ? 1 : 42 }];
				},
			}),
		});
	const old = tick(true);
	await reading;
	db.dbNow.mockReturnValue(later);
	await tick(false);
	const writes = db.upserts.length;
	resume();
	await old;
	expect(writes).toBeGreaterThan(0);
	expect(db.upserts).toHaveLength(writes);
	expect(
		db.rows.every((r) => r.bytesEncoded === 42 && r.fetchedAt === later),
	).toBe(true);
	expect(
		db.cursorRows.every(
			(r) => (r.sweptAt as Date).getTime() === later.getTime(),
		),
	).toBe(true);
});

describe("usageSweepFrom", () => {
	it("backfills the retention window without a cursor and re-reads the trailing days behind one, never before the edge", () => {
		expect(usageSweepFrom("2026-09-06", null)).toBe("2026-06-09");
		expect(usageSweepFrom("2026-09-06", "2026-09-05")).toBe("2026-09-02");
		expect(usageSweepFrom("2026-09-06", "2026-06-10")).toBe("2026-06-09");
	});
});

describe("sweepUsageStatistics", () => {
	it("maintenance rereads the bounded retention window for all accounts/kinds despite current cursors", async () => {
		const accounts = ["acct", "second"];
		const db = fakePrisma(
			accounts,
			[],
			accounts.flatMap((bitmovinAccountId) =>
				["VOD", "LIVE"].map((kind) => ({
					bitmovinAccountId,
					kind,
					sweptThrough: day("2026-09-06"),
					sweptAt: NOW,
				})),
			),
		);
		const calls: { account: string; kind: string; from: string; to: string }[] =
			[];
		const result = await sweepUsageStatistics({
			prisma: db.prisma,
			rereadRetentionWindow: true,
			now: () => NOW,
			log: () => {},
			providerFor: async (account) => ({
				listDaily: async (kind, from, to) => {
					calls.push({ account, kind, from, to });
					return [
						{
							date: from,
							billableEncodingMinutes: [
								{ codec: "H264", billableMinutes: { HD: 2 } },
							],
						},
					];
				},
			}),
		});
		expect(result).toMatchObject({ accounts: 2, rowsUpserted: 16, errors: [] });
		for (const account of accounts)
			for (const kind of ["VOD", "LIVE"]) {
				const windows = calls.filter(
					(call) => call.account === account && call.kind === kind,
				);
				expect(windows.map(({ from, to }) => [from, to])).toEqual([
					["2026-06-09", "2026-07-03"],
					["2026-07-04", "2026-07-28"],
					["2026-07-29", "2026-08-22"],
					["2026-08-23", "2026-09-06"],
				]);
			}
		for (const row of db.rows)
			expect(row.breakdown).toHaveProperty("encodingClasses", [
				{ codec: "H264", resolution: "HD", billableMinutes: 2 },
			]);
		expect(db.cursorRows.map((row) => keyOf(row.sweptThrough))).toEqual([
			"2026-09-06",
			"2026-09-06",
			"2026-09-06",
			"2026-09-06",
		]);
	});
	it("maintenance stops on 429 without regressing an existing later cursor", async () => {
		const db = fakePrisma(
			["acct", "later"],
			[],
			[
				{
					bitmovinAccountId: "acct",
					kind: "VOD",
					sweptThrough: day("2026-09-06"),
					sweptAt: NOW,
				},
			],
		);
		const calls: string[] = [];
		const result = await sweepUsageStatistics({
			prisma: db.prisma,
			rereadRetentionWindow: true,
			now: () => NOW,
			log: () => {},
			providerFor: async (account) => ({
				listDaily: async (kind, from) => {
					calls.push(`${account}/${kind}/${from}`);
					if (calls.length === 2)
						throw Object.assign(new Error("rate limited"), {
							httpStatusCode: 429,
						});
					return [];
				},
			}),
		});
		expect(result.errors).toEqual(["acct/VOD: rate limited"]);
		expect(calls).toEqual(["acct/VOD/2026-06-09", "acct/VOD/2026-07-04"]);
		expect(db.cursorRows.map((row) => keyOf(row.sweptThrough))).toEqual([
			"2026-09-06",
		]);
	});
	it("maintenance does not claim a later cursor when a cursor write fails", async () => {
		const db = fakePrisma(["acct"]);
		vi.spyOn(db.prisma.usageSweepCursor, "upsert").mockRejectedValueOnce(
			new Error("cursor write failed"),
		);
		const calls: string[] = [];
		const result = await sweepUsageStatistics({
			prisma: db.prisma,
			rereadRetentionWindow: true,
			now: () => NOW,
			log: () => {},
			providerFor: async () => ({
				listDaily: async (kind, from) => {
					calls.push(`${kind}/${from}`);
					return [];
				},
			}),
		});
		expect(result.errors).toEqual(["acct/VOD: cursor write failed"]);
		expect(calls.filter((call) => call.startsWith("VOD"))).toHaveLength(1);
		expect(
			db.cursorRows.map((row) => [row.kind, keyOf(row.sweptThrough)]),
		).toEqual([["LIVE", "2026-09-06"]]);
	});
	it("chunks the backfill into ≤25-day calls per kind, upserts one row per provider day, skips a row without a date, and leaves both cursors at today", async () => {
		const calls: { kind: string; from: string; to: string }[] = [];
		const provider: UsageStatisticsProvider = {
			listDaily: async (kind, from, to) => {
				calls.push({ kind, from, to });
				const covers = from <= "2026-09-04" && to >= "2026-09-04";
				return kind === "VOD" && covers
					? [
							{
								date: day("2026-09-04"),
								bytesEncoded: 10,
								billableEncodingMinutes: [{ billableMinutes: { HD: 2 } }],
							},
							{ bytesEncoded: 5 }, // no date
						]
					: [];
			},
		};
		const db = fakePrisma(["acct"]);
		const stats = await sweepUsageStatistics({
			prisma: db.prisma,
			providerFor: async () => provider,
			now: () => NOW,
			log: () => {},
		});
		expect(stats).toEqual({
			accounts: 1,
			rowsUpserted: 1,
			skippedNoDate: 1,
			errors: [],
		});
		const vodCalls = calls.filter((c) => c.kind === "VOD");
		expect(vodCalls[0]).toEqual({
			kind: "VOD",
			from: "2026-06-09",
			to: "2026-07-03",
		});
		expect(vodCalls[vodCalls.length - 1]).toEqual({
			kind: "VOD",
			from: "2026-08-23",
			to: "2026-09-06",
		});
		for (const c of calls) {
			const span =
				(day(c.to).getTime() - day(c.from).getTime()) / 86_400_000 + 1;
			expect(span).toBeLessThanOrEqual(USAGE_SWEEP_CHUNK_DAYS);
		}
		expect(calls.filter((c) => c.kind === "LIVE")).toHaveLength(
			vodCalls.length,
		);
		expect(db.rows[0]).toMatchObject({
			bitmovinAccountId: "acct",
			kind: "VOD",
			billableMinutes: 2,
			bytesEncoded: 10,
			fetchedAt: NOW,
		});
		expect(
			db.cursorRows.map((c) => [c.kind, keyOf(c.sweptThrough), c.sweptAt]),
		).toEqual([
			["VOD", "2026-09-06", NOW],
			["LIVE", "2026-09-06", NOW],
		]);
	});

	it.each([
		undefined,
		false,
	])("with maintenance=%s, only trailing days are re-read and an existing day is updated in place", async (rereadRetentionWindow) => {
		const db = fakePrisma(
			["acct"],
			[
				{
					bitmovinAccountId: "acct",
					date: day("2026-09-05"),
					kind: "VOD",
					billableMinutes: 1,
					fetchedAt: new Date("2026-09-05T00:00:00Z"),
				},
			],
			[
				{
					bitmovinAccountId: "acct",
					kind: "VOD",
					sweptThrough: day("2026-09-05"),
					sweptAt: day("2026-09-05"),
				},
				{
					bitmovinAccountId: "acct",
					kind: "LIVE",
					sweptThrough: day("2026-09-05"),
					sweptAt: day("2026-09-05"),
				},
			],
		);
		const calls: string[] = [];
		const provider: UsageStatisticsProvider = {
			listDaily: async (kind, from, to) => {
				calls.push(`${kind} ${from}..${to}`);
				return kind === "VOD"
					? [
							// descending provider order is stored all the same (O2)
							{
								date: day("2026-09-06"),
								billableEncodingMinutes: [{ billableMinutes: { SD: 1 } }],
							},
							{
								date: day("2026-09-05"),
								billableEncodingMinutes: [{ billableMinutes: { SD: 7 } }],
							},
						]
					: [];
			},
		};
		await sweepUsageStatistics({
			prisma: db.prisma,
			rereadRetentionWindow,
			providerFor: async () => provider,
			now: () => NOW,
			log: () => {},
		});
		expect(calls).toEqual([
			"VOD 2026-09-02..2026-09-06",
			"LIVE 2026-09-02..2026-09-06",
		]);
		expect(db.rows).toHaveLength(2);
		expect(db.rows[0]).toMatchObject({ billableMinutes: 7, fetchedAt: NOW });
		expect(
			db.cursorRows.map((c) => [c.kind, keyOf(c.sweptThrough), c.sweptAt]),
		).toEqual([
			["VOD", "2026-09-06", NOW],
			["LIVE", "2026-09-06", NOW],
		]);
	});

	it("rev426 R1: a live read that fails after the VOD read stored today does not hide the live days — the next tick still backfills LIVE from the edge", async () => {
		const db = fakePrisma(["acct"]);
		let liveFails = true;
		const calls: string[] = [];
		const provider: UsageStatisticsProvider = {
			listDaily: async (kind, from, to) => {
				calls.push(`${kind} ${from}..${to}`);
				if (kind === "LIVE" && liveFails)
					throw Object.assign(new Error("Too Many Requests"), {
						httpStatusCode: 429,
					});
				return [
					{
						date: day(to),
						billableEncodingMinutes: [{ billableMinutes: { HD: 1 } }],
					},
				];
			},
		};
		const tick = () =>
			sweepUsageStatistics({
				prisma: db.prisma,
				providerFor: async () => provider,
				now: () => NOW,
				log: () => {},
			});
		const first = await tick();
		expect(first.errors).toEqual(["acct/LIVE: Too Many Requests"]);
		// VOD stored through today; LIVE has no cursor at all
		expect(db.cursorRows.map((c) => [c.kind, keyOf(c.sweptThrough)])).toEqual([
			["VOD", "2026-09-06"],
		]);
		calls.length = 0;
		liveFails = false;
		const second = await tick();
		expect(second.errors).toEqual([]);
		expect(calls.filter((c) => c.startsWith("VOD"))).toEqual([
			"VOD 2026-09-03..2026-09-06",
		]);
		const live = calls.filter((c) => c.startsWith("LIVE"));
		expect(live[0]).toBe("LIVE 2026-06-09..2026-07-03");
		expect(live[live.length - 1]).toBe("LIVE 2026-08-23..2026-09-06");
		const liveDays = db.rows.filter((r) => r.kind === "LIVE").length;
		expect(liveDays).toBe(live.length);
		expect(db.cursorRows.map((c) => [c.kind, keyOf(c.sweptThrough)])).toEqual([
			["VOD", "2026-09-06"],
			["LIVE", "2026-09-06"],
		]);
	});

	it("a failure mid-backfill leaves the cursor at the last STORED chunk, and a 429 stops the whole tick", async () => {
		const db = fakePrisma(["acct", "later"]);
		let vodCalls = 0;
		const provider: UsageStatisticsProvider = {
			listDaily: async (kind) => {
				if (kind === "VOD" && ++vodCalls === 2)
					throw Object.assign(new Error("Too Many Requests"), {
						httpStatusCode: 429,
					});
				return [];
			},
		};
		const seen: string[] = [];
		const stats = await sweepUsageStatistics({
			prisma: db.prisma,
			providerFor: async (id) => {
				seen.push(id);
				return provider;
			},
			now: () => NOW,
			log: () => {},
		});
		expect(stats.errors).toEqual(["acct/VOD: Too Many Requests"]);
		expect(db.cursorRows.map((c) => [c.kind, keyOf(c.sweptThrough)])).toEqual([
			["VOD", "2026-07-03"],
		]);
		expect(seen).toEqual(["acct"]);
	});

	it("a failing account is skipped and reported; a plain failure of one kind still sweeps the other", async () => {
		const providerFor = async (
			id: string,
		): Promise<UsageStatisticsProvider> => {
			if (id === "boom") throw new Error("key decrypt failed");
			return {
				listDaily: async (kind) => {
					if (id === "half" && kind === "VOD") throw new Error("vod disabled");
					return [];
				},
			};
		};
		const db = fakePrisma(["boom", "half", "ok"]);
		const stats = await sweepUsageStatistics({
			prisma: db.prisma,
			providerFor,
			now: () => NOW,
			log: () => {},
		});
		expect(stats.errors).toEqual([
			"boom: key decrypt failed",
			"half/VOD: vod disabled",
		]);
		expect(stats.accounts).toBe(3);
		expect(
			db.cursorRows.map((c) => `${c.bitmovinAccountId}/${c.kind}`),
		).toEqual(["half/LIVE", "ok/VOD", "ok/LIVE"]);
	});
});

describe("createUsageStatisticsProvider", () => {
	function fakeApi(
		answer: (
			kind: string,
			from: Date,
			to: Date,
		) => { items?: unknown[]; totalCount?: number },
	) {
		const calls: { kind: string; from: Date; to: Date }[] = [];
		const daily = (kind: string) => ({
			listByDateRange: async (from: Date, to: Date) => {
				calls.push({ kind, from, to });
				return answer(kind, from, to);
			},
		});
		const api = {
			encoding: {
				statistics: {
					encodings: {
						vod: { daily: daily("VOD") },
						live: {
							daily: daily("LIVE"),
							options: {
								listByDateRange: async ({
									from,
									to,
								}: {
									from: Date;
									to: Date;
								}) => {
									const breakdown = [];
									for (
										let day = from.getTime();
										day <= to.getTime();
										day += 86400000
									)
										breakdown.push({
											date: new Date(day),
											hd: { unitsUsed: 0 },
										});
									return { summary: { hd: { unitsUsed: 0 } }, breakdown };
								},
							},
						},
					},
				},
			},
		} as unknown as BitmovinApi;
		return { api, calls };
	}
	const deps = {
		revealBitmovinAccount: async () => ({
			apiKey: "k",
			tenantOrgId: null,
			resourceScopeVersion,
		}),
	};
	it("preserves a streaming 429 through the real SDK and stops the tenant pass", async () => {
		const cancel = vi.fn();
		const send = vi.fn(
			async () => new Response(new ReadableStream({ cancel }), { status: 429 }),
		);
		vi.stubGlobal("fetch", send);
		try {
			const db = fakePrisma(["acct", "later"]);
			const result = await runScheduledUsageSweep({
				prisma: db.prisma,
				providerFor: createUsageStatisticsProvider(deps),
				log: () => {},
			});
			expect(result).toEqual({ retryAfterMs: 300_000 });
			expect(send).toHaveBeenCalledOnce();
			expect(cancel).toHaveBeenCalledOnce();
			expect(db.cursorRows).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("stores separate provider HD units alongside live daily data, and uses UTC query dates", async () => {
		const { api } = fakeApi(() => ({
			items: [{ date: "2026-09-07", timeEncoded: 123000 }],
			totalCount: 1,
		}));
		const options = vi
			.spyOn(api.encoding.statistics.encodings.live.options, "listByDateRange")
			.mockResolvedValue({
				summary: { hd: { unitsUsed: 56 } },
				breakdown: [{ date: day("2026-09-07"), hd: { unitsUsed: 56 } }],
			});
		const provider = await createUsageStatisticsProvider({
			...deps,
			makeApi: () => api,
		})("acct", resourceScopeVersion);
		expect(
			await provider.listDaily("LIVE", "2026-09-07", "2026-09-07"),
		).toEqual([{ date: "2026-09-07", timeEncoded: 123000, liveHdUnits: 56 }]);
		expect(options).toHaveBeenCalledWith({
			from: day("2026-09-07"),
			to: day("2026-09-07"),
			limit: 100,
			offset: 0,
		});
	});
	it("does not advance a live cursor when options retrieval is rate limited", async () => {
		const { api } = fakeApi(() => ({ items: [], totalCount: 0 }));
		vi.spyOn(
			api.encoding.statistics.encodings.live.options,
			"listByDateRange",
		).mockRejectedValue(
			Object.assign(new Error("options rate limited"), { httpStatusCode: 429 }),
		);
		const db = fakePrisma(["acct"]);
		const result = await sweepUsageStatistics({
			prisma: db.prisma,
			providerFor: createUsageStatisticsProvider({
				...deps,
				makeApi: () => api,
			}),
			now: () => NOW,
			log: () => {},
		});
		expect(result.errors).toEqual(["acct/LIVE: options rate limited"]);
		expect(db.cursorRows.map((row) => row.kind)).toEqual(["VOD"]);
	});

	it("rev426 R3: hands the SDK local-calendar dates whose y/m/d ARE the day keys, whatever the host's zone", async () => {
		const { api, calls } = fakeApi(() => ({ items: [], totalCount: 0 }));
		const provider = await createUsageStatisticsProvider({
			...deps,
			makeApi: () => api,
		})("acct", resourceScopeVersion);
		await provider.listDaily("LIVE", "2026-08-23", "2026-09-06");
		expect(calls).toHaveLength(1);
		const { kind, from, to } = calls[0] as {
			kind: string;
			from: Date;
			to: Date;
		};
		expect(kind).toBe("LIVE");
		// the SDK's `prepareUrl` formats with getFullYear/getMonth/getDate
		expect([from.getFullYear(), from.getMonth() + 1, from.getDate()]).toEqual([
			2026, 8, 23,
		]);
		expect([to.getFullYear(), to.getMonth() + 1, to.getDate()]).toEqual([
			2026, 9, 6,
		]);
		expect(localCalendarDay("2026-01-01").getMonth()).toBe(0);
	});

	it("rev426 O1: refuses a page that holds fewer items than the provider's total, so a truncated window is never snapshotted", async () => {
		const { api } = fakeApi(() => ({
			items: [{ date: "2026-09-01" }],
			totalCount: 26,
		}));
		const provider = await createUsageStatisticsProvider({
			...deps,
			makeApi: () => api,
		})("acct", resourceScopeVersion);
		await expect(
			provider.listDaily("VOD", "2026-08-13", "2026-09-06"),
		).rejects.toThrow(/holds 26 records but answered 1/);
		const ok = fakeApi(() => ({
			items: [{ date: "2026-09-01" }],
			totalCount: 1,
		}));
		const fine = await createUsageStatisticsProvider({
			...deps,
			makeApi: () => ok.api,
		})("acct", resourceScopeVersion);
		await expect(
			fine.listDaily("VOD", "2026-08-13", "2026-09-06"),
		).resolves.toHaveLength(25);
	});
});

it.each([
	["2026-09-07", 0],
	["2026-09-06", 60_000],
] as const)("does not regress a concurrent cursor day/time (%s, %s)", async (through, elapsed) => {
	const cursor = {
		bitmovinAccountId: "acct",
		kind: "VOD",
		sweptThrough: day("2026-09-05"),
		sweptAt: day("2026-09-05"),
	};
	const db = fakePrisma(["acct"], [], [cursor]);
	const newer = new Date(NOW.getTime() + elapsed);
	await sweepUsageStatistics({
		prisma: db.prisma,
		now: () => NOW,
		log: () => {},
		providerFor: async () => ({
			listDaily: async (kind) => {
				if (kind === "VOD") {
					const row = db.cursorRows.find((row) => row.kind === "VOD");
					if (row) {
						row.sweptThrough = day(through);
						row.sweptAt = newer;
					}
				}
				return [];
			},
		}),
	});
	expect(db.cursorRows.find((row) => row.kind === "VOD")).toMatchObject({
		sweptThrough: day(through),
		sweptAt: newer,
	});
});

describe("statistics account rotation", () => {
	const replacement = "44444444-4444-4444-8444-444444444444";
	const account = "acct";
	const cursors = () =>
		["VOD", "LIVE"].map((kind) => ({
			bitmovinAccountId: account,
			kind,
			sweptThrough: day("2026-09-06"),
			sweptAt: new Date(NOW.getTime() - 60_000),
		}));
	it("refuses a different account scope at the atomic credential read before constructing an SDK", async () => {
		const db = fakePrisma([account]);
		const makeApi = vi.fn();
		const providerFor = createUsageStatisticsProvider({
			revealBitmovinAccount: async () => ({
				apiKey: "fixture",
				tenantOrgId: "tenant",
				resourceScopeVersion: replacement,
			}),
			makeApi,
		});
		await expect(
			runScheduledUsageSweep({ prisma: db.prisma, providerFor, log: () => {} }),
		).resolves.toEqual({ retryAfterMs: 300_000 });
		expect(makeApi).not.toHaveBeenCalled();
		expect(db.upserts).toEqual([]);
		expect(db.cursorRows).toEqual([]);
	});

	it.each([
		"first read",
		"next window",
		"next kind",
	] as const)("stops before the %s if the cached provider loses scope", async (when) => {
		const db = fakePrisma([account], [], when === "next kind" ? cursors() : []);
		const owner = db.owners.get(account);
		if (!owner) throw new Error("fixture missing");
		const listDaily = vi.fn(async (_kind: string, from: string, to: string) =>
			completeUsageWindow([], from, to),
		);
		const rotate = () => {
			owner.resourceScopeVersion = replacement;
		};
		db.afterCommit.mockImplementation(rotate);
		const providerFor = vi.fn(async () => {
			if (when === "first read") rotate();
			return { listDaily };
		});
		const result = await sweepUsageStatistics({
			prisma: db.prisma,
			providerFor,
			log: () => {},
		});
		expect(providerFor).toHaveBeenCalledExactlyOnceWith(
			account,
			resourceScopeVersion,
		);
		expect(result.errors).toHaveLength(1);
		expect(listDaily).toHaveBeenCalledTimes(when === "first read" ? 0 : 1);
		expect(db.upserts).toHaveLength(
			when === "first read" ? 0 : when === "next window" ? 25 : 4,
		);
		expect(db.cursorRows.find((row) => row.kind === "LIVE")?.sweptAt).toEqual(
			when === "next kind" ? cursors()[1]?.sweptAt : undefined,
		);
	});

	it("preserves prior values and progress on stale replies, then refreshes trailing days without the previous tenant cooldown", async () => {
		const oldRows = ["2024-01-01", "2026-09-05"].map((key) => ({
			bitmovinAccountId: account,
			kind: "VOD",
			date: day(key),
			fetchedAt: day(key),
			bytesEncoded: 42,
		}));
		const db = fakePrisma([account], oldRows, cursors());
		const before = structuredClone(db.cursorRows);
		const owner = db.owners.get(account);
		if (!owner) throw new Error("fixture missing");
		const listDaily = vi.fn(async (_kind: string, from: string, to: string) =>
			completeUsageWindow([{ date: from, bytesEncoded: 123 }], from, to),
		);
		listDaily.mockImplementationOnce(async (_kind, from, to) => {
			owner.resourceScopeVersion = replacement;
			owner.resourceScopeSince = new Date(NOW.getTime() - 1);
			return completeUsageWindow([], from, to);
		});
		const providerFor = vi.fn(async () => ({ listDaily }));
		const deps = { prisma: db.prisma, providerFor, log: () => {} };
		await expect(sweepUsageStatistics(deps)).resolves.toMatchObject({
			rowsUpserted: 0,
			errors: [expect.stringContaining("scope changed")],
		});
		expect(db.upserts).toHaveLength(0);
		expect(db.cursorRows).toEqual(before);
		expect(listDaily).toHaveBeenCalledOnce();
		listDaily.mockClear();
		await expect(runScheduledUsageSweep(deps)).resolves.toBe(true);
		expect(providerFor.mock.calls).toEqual([
			[account, resourceScopeVersion],
			[account, replacement],
		]);
		expect(listDaily.mock.calls).toEqual([
			["VOD", "2026-09-03", "2026-09-06"],
			["LIVE", "2026-09-03", "2026-09-06"],
		]);
		expect(
			db.rows.find((row) => keyOf(row.date) === "2024-01-01")?.bytesEncoded,
		).toBe(42);
		expect(
			db.rows.find((row) => keyOf(row.date) === "2026-09-05")?.bytesEncoded,
		).toBe(0);
		expect(db.cursorRows.map((row) => row.sweptAt)).toEqual([NOW, NOW]);
	});
});
