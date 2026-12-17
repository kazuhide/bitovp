import {
	type NotificationStateEntry,
	NotificationStates,
} from "@bitmovin/api-sdk";
import { type AppPrismaClient, DB_NULL } from "@bitovp/db";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { BitmovinApi } from "../bitmovin/sdk-ctor";
import { createRegistrarProvider, registrarFetch } from "./provider";
import { recordHistory, summarizeHistory } from "./provider-history";

const notificationId = "hook-1";
const resourceId = "enc-1";
const first = new Date("2026-12-17T08:00:16Z");
const last = new Date("2026-12-17T08:01:15Z");
function state(id: string, triggeredAt = first): NotificationStateEntry {
	return {
		id,
		notificationId,
		resourceId,
		state: NotificationStates.FIRED,
		muted: false,
		triggeredAt,
	};
}
const unknownHistory = {
	status: "unavailable",
	fired: null,
	muted: null,
	total: null,
	firstFiredAt: null,
	lastFiredAt: null,
};

const links = {
	previous: "https://example.invalid/PRIVATE_STATE_PREVIOUS",
	next: "https://example.invalid/PRIVATE_STATE_NEXT?offset=999",
};

async function readPages(
	page: Record<string, unknown>,
	allowConfirmation?: () => boolean,
	tail?: unknown,
) {
	const calls: { url: URL; init?: RequestInit }[] = [];
	const auditRows: unknown[] = [];
	const sdkFetch = registrarFetch(async (url, init) => {
		const result = calls.length ? tail : page;
		calls.push({ url: new URL(String(url)), init });
		if (result instanceof Error) throw result;
		return Response.json({ status: "SUCCESS", data: { result } });
	});
	const provider = await createRegistrarProvider({
		prisma: {
			auditLog: { create: async (args: unknown) => auditRows.push(args) },
		} as unknown as AppPrismaClient,
		revealBitmovinAccount: async () => ({
			apiKey: "PRIVATE_STATE_KEY",
			tenantOrgId: null,
			resourceScopeVersion: "one",
		}),
		makeApi: (args) => new BitmovinApi({ ...args, fetch: sdkFetch }),
	})("account");
	try {
		const history = await provider.readNotificationHistory(
			resourceId,
			notificationId,
			allowConfirmation,
		);
		expect(JSON.stringify(history)).not.toContain("PRIVATE_STATE");
		return history;
	} finally {
		const offsets =
			tail === undefined ? [0] : [0, Math.max(1, Number(page.totalCount))];
		const path = "/notifications/hook-1/states/enc-1";
		expect(calls).toHaveLength(offsets.length);
		expect(auditRows).toHaveLength(offsets.length);
		for (const [i, { url, init }] of calls.entries()) {
			expect(init?.method).toBe("GET");
			expect(init?.redirect).toBe("error");
			expect(init?.signal).toBeDefined();
			expect(url.origin + url.pathname).toBe(
				`https://api.bitmovin.com/v1${path}`,
			);
			expect(url.searchParams.get("offset")).toBe(String(offsets[i]));
			expect(url.searchParams.get("limit")).toBe("100");
			expect(auditRows[i]).toMatchObject({
				data: {
					method: "GET",
					path,
					request: { offset: offsets[i], limit: 100 },
				},
			});
		}
		expect(JSON.stringify(auditRows)).not.toMatch(
			/PRIVATE_STATE|"(items|next|previous)":/,
		);
	}
}

describe("resource-scoped notification history", () => {
	it("uses one exact GET on the pinned SDK, accepts wire strings, and never persists state IDs or bodies in the audit", async () => {
		const result = {
			offset: 0,
			totalCount: 5,
			items: [
				{
					...state("PRIVATE_STATE_1", last),
					muted: "false",
					url: "PRIVATE_STATE_URL",
				},
				{ ...state("PRIVATE_STATE_2"), state: "RESOLVED" },
				{ ...state("PRIVATE_STATE_3", new Date(0)), muted: true },
				{ ...state("PRIVATE_STATE_4", new Date(0)), muted: "true" },
				state("PRIVATE_STATE_5"),
			],
		};
		const history = await readPages(result);
		expect(history).toEqual({
			status: "complete",
			total: 5,
			fired: 4,
			muted: 2,
			firstFiredAt: first.toISOString(),
			lastFiredAt: last.toISOString(),
			firedTimesMs: [+first, +last],
		});
	});
	it("confirms a terminal next link once on the pinned resource, even at zero states", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 100 }),
				fc.boolean(),
				async (totalCount, echoesOffset) => {
					const page = {
						totalCount,
						items: Array.from({ length: totalCount }, (_, i) =>
							state(`PRIVATE_STATE_${i}`),
						),
					};
					const allow = vi.fn(() => true);
					const history = await readPages({ ...page, ...links }, allow, {
						...links,
						items: [],
						totalCount,
						...(echoesOffset ? { offset: Math.max(1, totalCount) } : {}),
					});
					expect(allow).toHaveBeenCalledTimes(1);
					expect(history).toEqual(
						summarizeHistory(resourceId, notificationId, page),
					);
				},
			),
			{
				numRuns: 16,
				examples: [
					[0, false],
					[17, false],
					[17, true],
					[100, true],
				],
			},
		);
	});
	it("keeps first-page evidence partial without budget or a matching empty confirmation", async () => {
		const page = {
			...links,
			items: [state("PRIVATE_STATE_ONE")],
			totalCount: 1,
		};
		const partial = summarizeHistory(resourceId, notificationId, page);
		expect(partial.status).toBe("partial");
		expect(await readPages(page)).toEqual(partial);
		const deny = vi.fn(() => false);
		expect(await readPages(page, deny)).toEqual(partial);
		expect(deny).toHaveBeenCalledTimes(1);
		for (const tail of [
			{ totalCount: 1 },
			{ totalCount: 1, items: null },
			{ totalCount: 1, items: [], offset: 0 },
			{ totalCount: 1, items: [], offset: null },
			{ totalCount: 1, items: [], limit: 0 },
			{ totalCount: -1, items: [] },
			{ totalCount: 2.5, items: [] },
			{ totalCount: 2, items: [], offset: 0 },
			{ totalCount: 2, items: [], limit: 0 },
			{ totalCount: Number.MAX_SAFE_INTEGER + 1, items: [] },
			{ items: [] },
			new Error("PRIVATE_STATE_RESPONSE_LOST"),
		]) {
			expect(await readPages(page, () => true, tail)).toEqual(partial);
		}
	});
	it("does not spend confirmation budget on short, invalid or already complete pages", async () => {
		const allow = vi.fn(() => true);
		const items = [state("PRIVATE_STATE_ONE")];
		for (const page of [
			{ ...links, items, totalCount: 2 },
			{ ...links, items },
			{ ...links, items, totalCount: 1, offset: 1 },
			{ ...links, items, totalCount: 1, limit: 0 },
			{ ...links, items: [...items, ...items], totalCount: 2 },
			{ items, totalCount: 1 },
		]) {
			expect(await readPages(page, allow)).toEqual(
				summarizeHistory(resourceId, notificationId, page),
			);
		}
		// The SDK maps absent items to [], which cannot prove zero states.
		await expect(readPages({ ...links, totalCount: 0 }, allow)).rejects.toThrow(
			/Invalid notification history page/,
		);
		expect(allow).not.toHaveBeenCalled();
	});
	it("never retries a lost history read at the transport layer", async () => {
		const lost = vi.fn(async () => {
			throw new Error("response lost");
		});
		await expect(
			registrarFetch(lost)(
				"https://api.bitmovin.com/v1/notifications/hook-1/states/enc-1?offset=0&limit=100",
				{ method: "GET" },
			),
		).rejects.toThrow("response lost");
		expect(lost).toHaveBeenCalledTimes(1);
	});
	it.each([
		{ items: [{ ...state("a"), resourceId: "other" }], totalCount: 1 },
		{ items: [{ ...state("a"), notificationId: "other" }], totalCount: 1 },
		{ items: [{ ...state("a"), state: "UNKNOWN" }], totalCount: 1 },
		{ items: [{ ...state("a"), muted: "FALSE" }], totalCount: 1 },
		{ items: [state("a"), state("a")], totalCount: 2 },
		{ items: [state("")], totalCount: 1 },
		{ items: [state("a")], totalCount: 0 },
		{ items: [], totalCount: -1 },
		{ items: [], totalCount: Number.MAX_SAFE_INTEGER + 1 },
		{ items: [], totalCount: 0, offset: 1 },
		{
			items: Array.from({ length: 101 }, (_, i) => state(String(i))),
			totalCount: 101,
		},
	])("withholds contradictory, foreign, or malformed state data %#", (page) => {
		expect(summarizeHistory(resourceId, notificationId, page)).toEqual(
			unknownHistory,
		);
	});
	it("only reports zero for a complete empty page, and marks incomplete pages separately", () => {
		expect(
			summarizeHistory(resourceId, notificationId, {
				items: [],
				totalCount: 0,
			}),
		).toEqual({
			...unknownHistory,
			status: "complete",
			total: 0,
			fired: 0,
			muted: 0,
		});
		for (const page of [
			{ totalCount: 2 },
			{ next: "non-empty", totalCount: 1 },
			{},
		])
			expect(
				summarizeHistory(resourceId, notificationId, {
					items: [state("a")],
					...page,
				}).status,
			).toBe("partial");
		expect(
			summarizeHistory(resourceId, notificationId, {
				items: [state("a", new Date("bad"))],
				totalCount: 1,
			}),
		).toEqual({
			...unknownHistory,
			status: "complete",
			total: 1,
			fired: 1,
			muted: 0,
		});
	});
	it("counts each unmuted FIRED state once under permutations and mixed mute encodings", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						fired: fc.boolean(),
						muted: fc.boolean(),
						encoded: fc.boolean(),
						t: fc.integer({ min: 1, max: 60_000 }),
					}),
					{ maxLength: 100 },
				),
				(rows) => {
					const items = rows.map((r, i) => ({
						...state(String(i), new Date(first.getTime() + r.t)),
						state: r.fired ? "FIRED" : "RESOLVED",
						muted: r.encoded ? String(r.muted) : r.muted,
					}));
					const times = rows.filter((r) => r.fired && !r.muted).map((r) => r.t);
					const expected = {
						status: "complete",
						total: rows.length,
						fired: rows.filter((r) => r.fired).length,
						muted: rows.filter((r) => r.fired && r.muted).length,
						...(times.length
							? {
									firedTimesMs: times
										.map((t) => +first + t)
										.sort((a, b) => a - b),
								}
							: {}),
						firstFiredAt: times.length
							? new Date(first.getTime() + Math.min(...times)).toISOString()
							: null,
						lastFiredAt: times.length
							? new Date(first.getTime() + Math.max(...times)).toISOString()
							: null,
					};
					expect(
						summarizeHistory(resourceId, notificationId, {
							items,
							totalCount: rows.length,
						}),
					).toEqual(expected);
					expect(
						summarizeHistory(resourceId, notificationId, {
							items: [...items].reverse(),
							totalCount: rows.length,
						}),
					).toEqual(expected);
				},
			),
		);
	});
});

const claim = {
	id: "registration",
	encodingId: resourceId,
	providerWebhookId: notificationId,
	bitmovinAccountId: "account",
	encodingJobId: "job",
	liveChannelRunId: null,
	claimedUntil: last,
	kind: "finished",
	scope: "j" as const,
};

describe("history capture under the exact registration lease", () => {
	it.each([
		[1, 2, 1],
		[1, 3, 2],
		[2, 1, 0],
		[2, 2, 1],
		[0, 2, 1],
	])("keeps conflicts sticky across a retry from 2 to %i to %i with %i tail rows", async (count, totalCount, size) => {
		const items = [state("a"), state("b")];
		const prior = {
			...summarizeHistory(resourceId, notificationId, { items, totalCount: 2 }),
			capturedAt: first.toISOString(),
		};
		let configuration: Record<string, unknown> = { providerHistory: prior };
		const db = {
			webhookRegistration: {
				findMany: async () => [{ configuration }],
				updateMany: async ({
					data,
				}: {
					data: { configuration: Record<string, unknown> };
				}) => {
					configuration = data.configuration;
					return { count: 1 };
				},
			},
		} as unknown as AppPrismaClient;
		const retry = await readPages(
			{ ...links, totalCount: count, items: items.slice(0, count) },
			() => true,
			{
				totalCount,
				offset: Math.max(1, count),
				items: Array.from({ length: size }, (_, i) => ({
					...state("later-" + i),
					state: NotificationStates.RESOLVED,
				})),
			},
		);
		await recordHistory(db, claim, {
			...retry,
			capturedAt: last.toISOString(),
		});
		expect(configuration.providerHistory).toMatchObject({ conflicted: true });
		await recordHistory(db, claim, prior);
		expect(configuration.providerHistory).toMatchObject({ conflicted: true });
	});
	it("invalidates a complete count when a retry observes growth on the confirmation page", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 0, max: 99 }),
				fc.integer({ min: 1, max: 5 }),
				async (total, extra) => {
					const page = {
						totalCount: total,
						items: Array.from({ length: total }, (_, i) => state("first-" + i)),
					};
					const offset = Math.max(1, total);
					const tail = {
						totalCount: total + extra,
						offset,
						items: Array.from({ length: total + extra - offset }, (_, i) =>
							state("later-" + i),
						),
					};
					const previous = {
						...summarizeHistory(resourceId, notificationId, page),
						capturedAt: first.toISOString(),
					};
					const updateMany = vi.fn().mockResolvedValue({ count: 1 });
					const db = {
						webhookRegistration: {
							findMany: async () => [
								{ configuration: { providerHistory: previous } },
							],
							updateMany,
						},
					} as unknown as AppPrismaClient;
					const retry = await readPages(
						{ ...page, ...links },
						() => true,
						tail,
					);
					await recordHistory(db, claim, {
						...retry,
						capturedAt: last.toISOString(),
					});
					expect(updateMany).toHaveBeenCalledTimes(1);
					expect(
						updateMany.mock.calls[0]?.[0].data.configuration.providerHistory,
					).toMatchObject({
						status: "partial",
						total: total + extra,
						fired: total,
						muted: 0,
					});
				},
			),
			{
				numRuns: 20,
				examples: [
					[0, 1],
					[0, 2],
					[17, 1],
					[99, 5],
				],
			},
		);
	});
	it("retries a lost SQL NULL CAS against the concurrent receiver update", async () => {
		const received = { deliveredKind: "finished" };
		const findMany = vi
			.fn()
			.mockResolvedValueOnce([{ configuration: null }])
			.mockResolvedValueOnce([{ configuration: received }]);
		const updateMany = vi
			.fn()
			.mockResolvedValueOnce({ count: 0 })
			.mockResolvedValueOnce({ count: 1 });
		const db = {
			webhookRegistration: { findMany, updateMany },
		} as unknown as AppPrismaClient;
		const snapshot = {
			...summarizeHistory(resourceId, notificationId, {
				items: [state("a")],
				totalCount: 1,
			}),
			capturedAt: last.toISOString(),
		};
		await recordHistory(db, claim, snapshot);
		expect(updateMany).toHaveBeenNthCalledWith(1, {
			where: { ...claim, configuration: { equals: DB_NULL } },
			data: { configuration: { providerHistory: snapshot } },
		});
		expect(updateMany).toHaveBeenNthCalledWith(2, {
			where: { ...claim, configuration: { equals: received } },
			data: { configuration: { ...received, providerHistory: snapshot } },
		});
	});

	it.each([
		true,
		false,
	])("retains RESOLVED as a lower bound when the partial page comes first=%s", async (partialFirst) => {
		const summary = (items: NotificationStateEntry[]) => ({
			...summarizeHistory(resourceId, notificationId, { items, totalCount: 2 }),
			capturedAt: last.toISOString(),
		});
		const partial = summary([
			{ ...state("x"), state: NotificationStates.RESOLVED },
		]);
		const full = summary([state("a"), state("b")]);
		let configuration: Record<string, unknown> = {};
		const db = {
			webhookRegistration: {
				findMany: async () => [{ configuration }],
				updateMany: async ({
					data,
				}: {
					data: { configuration: Record<string, unknown> };
				}) => {
					configuration = data.configuration;
					return { count: 1 };
				},
			},
		} as unknown as AppPrismaClient;
		for (const snapshot of partialFirst ? [partial, full] : [full, partial])
			await recordHistory(db, claim, snapshot);
		expect(configuration.providerHistory).toEqual({
			...(partialFirst ? partial : full),
			conflicted: true,
		});
	});
	it("preserves lower bounds across several partial attempts before a contradictory full retry", async () => {
		const page = (items: NotificationStateEntry[], totalCount: number) => ({
			...summarizeHistory(resourceId, notificationId, { items, totalCount }),
			capturedAt: last.toISOString(),
		});
		const partial = page([state("a")], 2);
		const resolved = { ...state("x"), state: NotificationStates.RESOLVED };
		for (const [second, complete] of [
			[page([state("a"), state("b")], 3), page([state("a"), resolved], 2)],
			[
				page([{ ...state("a"), triggeredAt: undefined }], 2),
				page([state("a", last), resolved], 2),
			],
		] as const) {
			let configuration: Record<string, unknown> = {};
			const db = {
				webhookRegistration: {
					findMany: async () => [{ configuration }],
					updateMany: async ({
						data,
					}: {
						data: { configuration: Record<string, unknown> };
					}) => {
						configuration = data.configuration;
						return { count: 1 };
					},
				},
			} as unknown as AppPrismaClient;
			for (const snapshot of [partial, second, complete, complete])
				await recordHistory(db, claim, snapshot);
			expect(configuration.providerHistory).toMatchObject({ conflicted: true });
		}
	});
	it("joins disjoint pages and fills undated bounds before testing a later complete retry", async () => {
		const page = (items: NotificationStateEntry[]) => ({
			...summarizeHistory(resourceId, notificationId, { items, totalCount: 2 }),
			capturedAt: last.toISOString(),
		});
		const a = state("a"),
			b = { ...state("b"), state: NotificationStates.RESOLVED };
		const full = page([a, b]);
		for (const reverse of [true, false]) {
			let configuration: Record<string, unknown> = {};
			const db = {
				webhookRegistration: {
					findMany: async () => [{ configuration }],
					updateMany: async ({
						data,
					}: {
						data: { configuration: Record<string, unknown> };
					}) => {
						configuration = data.configuration;
						return { count: 1 };
					},
				},
			} as unknown as AppPrismaClient;
			const pages = [page([a]), page([b])];
			if (reverse) pages.reverse();
			for (const snapshot of pages) await recordHistory(db, claim, snapshot);
			expect(configuration.providerHistory).toMatchObject({
				status: "partial",
				fired: 1,
				resolvedOnPage: 1,
			});
			await recordHistory(db, claim, full);
			expect(configuration.providerHistory).toEqual(full);
			configuration = {};
			await recordHistory(
				db,
				claim,
				page([{ ...a, triggeredAt: undefined }, b]),
			);
			await recordHistory(db, claim, page([a]));
			expect(configuration.providerHistory).toEqual(full);
			await recordHistory(db, claim, page([state("a", last), b]));
			expect(configuration.providerHistory).toEqual({
				...full,
				conflicted: true,
			});
		}
	});
	it("uses a previous total as a floor when a later page omits its total", async () => {
		const page = (items: NotificationStateEntry[], totalCount?: number) => ({
			...summarizeHistory(resourceId, notificationId, { items, totalCount }),
			capturedAt: last.toISOString(),
		});
		const a = state("a"),
			b = state("b", new Date(+first + 1)),
			c = state("c", last);
		let configuration: Record<string, unknown> = {};
		const db = {
			webhookRegistration: {
				findMany: async () => [{ configuration }],
				updateMany: async ({
					data,
				}: {
					data: { configuration: Record<string, unknown> };
				}) => {
					configuration = data.configuration;
					return { count: 1 };
				},
			},
		} as unknown as AppPrismaClient;
		await recordHistory(db, claim, page([a, b], 2));
		await recordHistory(db, claim, page([{ ...a, triggeredAt: undefined }, c]));
		expect(configuration.providerHistory).toMatchObject({
			status: "partial",
			fired: 3,
			total: null,
		});
		const full = page([a, b, c], 3);
		await recordHistory(db, claim, full);
		expect(configuration.providerHistory).toEqual(full);
		configuration = {};
		await recordHistory(db, claim, page([a], 6));
		await recordHistory(db, claim, page([a, b]));
		await recordHistory(db, claim, full);
		expect(configuration.providerHistory).toMatchObject({ conflicted: true });
		const legacy = { ...full };
		delete legacy.firedTimesMs;
		// Expanding without dates cannot erase known endpoints or
		// the multiplicity of a legacy single-instant interval.
		for (const original of [
			legacy,
			{ ...legacy, lastFiredAt: legacy.firstFiredAt },
		]) {
			for (const totalCount of [undefined, 4]) {
				const undated = Array.from({ length: 4 }, (_, i) => ({
					...state(String(i)),
					triggeredAt: undefined,
				}));
				const atMiddle = undated.map((s) => ({
					...s,
					triggeredAt: b.triggeredAt,
				}));
				configuration = { providerHistory: original };
				await recordHistory(db, claim, page(undated, totalCount));
				await recordHistory(db, claim, page(atMiddle, 4));
				expect(configuration.providerHistory).toMatchObject({
					conflicted: true,
				});
				configuration = { providerHistory: original };
				await recordHistory(db, claim, page(undated, totalCount));
				const compatible =
					original === legacy
						? [a, b, c, state("d")]
						: [a, state("b"), state("c"), state("d", last)];
				await recordHistory(db, claim, page(compatible, 4));
				expect(configuration.providerHistory).toEqual(page(compatible, 4));
			}
		}
		const d = new Date(+last + 1000);
		for (const items of [
			[state("x", d), state("y", d), state("z", d)],
			[a, c, state("x", d)],
		]) {
			configuration = { providerHistory: legacy };
			await recordHistory(
				db,
				claim,
				page([{ ...a, triggeredAt: undefined }], 3),
			);
			expect(configuration.providerHistory).toMatchObject({
				firstFiredAt: first.toISOString(),
				lastFiredAt: last.toISOString(),
			});
			await recordHistory(db, claim, page(items, 3));
			expect(configuration.providerHistory).toMatchObject({ conflicted: true });
		}
	});
	it("does not let a malformed stored interval prevent a valid retry and cleanup", async () => {
		const full = {
			...summarizeHistory(resourceId, notificationId, {
				items: [state("a")],
				totalCount: 1,
			}),
			capturedAt: last.toISOString(),
		};
		for (const row of [
			{ muted: 2 },
			{ firedTimesMs: [1e22] },
			{ firedTimesMs: undefined, firstFiredAt: "invalid" },
		]) {
			const config = {
				providerHistory: { ...full, firedTimesMs: undefined, ...row },
			};
			const updateMany = vi.fn().mockResolvedValue({ count: 1 });
			const db = {
				webhookRegistration: {
					findMany: async () => [{ configuration: config }],
					updateMany,
				},
			} as unknown as AppPrismaClient;
			await recordHistory(db, claim, full);
			expect(updateMany).toHaveBeenCalledWith(
				expect.objectContaining({
					data: { configuration: { providerHistory: full } },
				}),
			);
		}
	});
	it("never discards a known date or its multiplicity across differently sized pages", async () => {
		const page = (times: (number | null)[], totalCount: number) => ({
			...summarizeHistory(resourceId, notificationId, {
				items: times.map((t, i) => ({
					...state(String(i)),
					triggeredAt: t === null ? undefined : new Date(t),
				})),
				totalCount,
			}),
			capturedAt: last.toISOString(),
		});
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 20 }),
				fc.boolean(),
				async (n, reverse) => {
					const before = +first;
					const after = +last;
					const later = Array<number>(n).fill(after);
					for (const [a, b, c] of [
						[[...later, null], [before], [...later, after, after]],
						[
							[...later, null],
							[...later, before],
							[...later, after, after],
						],
						[
							[before, before, ...later],
							[before, ...later],
							[before, ...later, after, after],
						],
						[
							[...later, before, null],
							[...later],
							[...later, after, after, after],
						],
					] as const) {
						const pages = [page([...a], c.length), page([...b], c.length)];
						if (reverse) pages.reverse();
						const complete = page([...c], c.length);
						let configuration: Record<string, unknown> = {};
						const db = {
							webhookRegistration: {
								findMany: async () => [{ configuration }],
								updateMany: async ({
									data,
								}: {
									data: { configuration: Record<string, unknown> };
								}) => {
									configuration = data.configuration;
									return { count: 1 };
								},
							},
						} as unknown as AppPrismaClient;
						for (const snapshot of [...pages, complete, complete])
							await recordHistory(db, claim, snapshot);
						expect(configuration.providerHistory).toMatchObject({
							conflicted: true,
						});
					}
				},
			),
		);
	});
	it("only advances a complete snapshot on compatible evidence and keeps conflicts sticky", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.record({ muted: fc.boolean(), resolved: fc.boolean() }), {
					minLength: 2,
					maxLength: 30,
				}),
				async (states) => {
					const items = states.map((s, i) => ({
						...state(String(i), new Date(+first + i)),
						muted: s.muted,
						state: s.resolved ? "RESOLVED" : "FIRED",
					}));
					const cut = Math.floor(items.length / 2);
					let configuration: Record<string, unknown> = {};
					const db = {
						webhookRegistration: {
							findMany: async () => [{ configuration }],
							updateMany: async ({
								data,
							}: {
								data: { configuration: Record<string, unknown> };
							}) => {
								configuration = data.configuration;
								return { count: 1 };
							},
						},
					} as unknown as AppPrismaClient;
					const prefix = {
						...summarizeHistory(resourceId, notificationId, {
							items: items.slice(0, cut),
							totalCount: cut,
						}),
						capturedAt: first.toISOString(),
					};
					const full = {
						...summarizeHistory(resourceId, notificationId, {
							items,
							totalCount: items.length,
						}),
						capturedAt: last.toISOString(),
					};
					const partial = {
						...summarizeHistory(resourceId, notificationId, {
							items: items.slice(0, cut),
							totalCount: items.length,
						}),
						capturedAt: last.toISOString(),
					};
					await recordHistory(db, claim, prefix);
					await recordHistory(db, claim, full);
					expect(configuration.providerHistory).toEqual(full);
					await recordHistory(db, claim, partial);
					expect(configuration.providerHistory).toEqual(full);
					await recordHistory(db, claim, {
						...prefix,
						capturedAt: last.toISOString(),
					});
					await recordHistory(db, claim, full);
					expect(configuration.providerHistory).toEqual({
						...full,
						conflicted: true,
					});
				},
			),
		);
	});
});
