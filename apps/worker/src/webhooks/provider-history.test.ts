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

describe("resource-scoped notification history", () => {
	it("uses one exact GET on the pinned SDK, accepts wire strings, and never persists state IDs or bodies in the audit", async () => {
		const calls: string[] = [];
		const auditRows: unknown[] = [];
		const sdkFetch = registrarFetch(async (url, init) => {
			calls.push(String(url));
			expect(init?.method).toBe("GET");
			expect(init?.redirect).toBe("error");
			expect(init?.signal).toBeDefined();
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
		const history = await provider.readNotificationHistory(
			resourceId,
			notificationId,
		);
		expect(calls).toHaveLength(1);
		const request = new URL(calls[0] as string);
		expect(request.pathname).toBe("/v1/notifications/hook-1/states/enc-1");
		expect(request.searchParams.get("offset")).toBe("0");
		expect(request.searchParams.get("limit")).toBe("100");
		expect(history).toEqual({
			status: "complete",
			total: 5,
			fired: 4,
			muted: 2,
			firstFiredAt: first.toISOString(),
			lastFiredAt: last.toISOString(),
			firedTimesMs: [+first, +last],
		});
		expect(auditRows).toHaveLength(1);
		expect(JSON.stringify([history, auditRows])).not.toContain("PRIVATE_STATE");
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
