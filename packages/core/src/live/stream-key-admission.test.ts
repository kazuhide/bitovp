import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	type LiveStreamKeyMetadata,
	liveStreamKeyIds,
	maySendLiveStreamKey,
	readLiveStreamKeyMetadata,
	requireLiveStreamKeys,
} from "./stream-key-admission";

const a = "ab000000-0000-4000-a000-000000000001";
const b = "ab000000-0000-4000-a000-000000000002";
const plan = (...keys: (string | null)[]) => ({
	liveInput: {
		kind: "REDUNDANT_RTMP",
		staticIngestPoints: keys.map((id) => ({
			streamKeyConfiguration: id
				? { type: "ASSIGN", streamKeyId: id }
				: { type: "GENERATE" },
		})),
	},
});
const free = (id: string) => ({ id, type: "RESERVED", status: "UNASSIGNED" });
const assigned = {
	id: a,
	status: "ASSIGNED",
	encodingId: "current",
	pointId: "one",
} as const;

describe("Live reservation decisions", () => {
	it("grants exactly three of the 24 possible owned, phase and metadata decisions", () => {
		const allowed = [];
		for (const phase of ["fresh", "resume", "reconcile"] as const)
			for (const owned of [false, true])
				for (const evidence of [
					"free",
					"sameVerified",
					"other",
					"unknown",
				] as const)
					if (maySendLiveStreamKey(phase, owned, evidence))
						allowed.push([phase, owned, evidence]);
		expect(allowed).toEqual([
			["fresh", true, "free"],
			["resume", true, "free"],
			["resume", true, "sameVerified"],
		]);
	});
	it("canonicalizes references while leaving the stored input intact and ignores automatic issuance", () => {
		const mixed = plan(a.toUpperCase(), null, b);
		expect(liveStreamKeyIds(mixed)).toEqual([a, b]);
		expect(mixed).toEqual(plan(a.toUpperCase(), null, b));
		expect(liveStreamKeyIds(plan(null, null))).toEqual([]);
		expect(() => liveStreamKeyIds(plan(a, a.toUpperCase()))).toThrowError(
			"LIVE_STREAM_KEY_DUPLICATE",
		);
		expect(() => liveStreamKeyIds(plan("invalid"))).toThrowError(
			"LIVE_STREAM_KEY_RESELECT",
		);
	});
	it("projects only metadata and maps provider failures without retaining provider details", async () => {
		await expect(
			readLiveStreamKeyMetadata(a, async () => ({
				...free(a),
				streamKey: "synthetic",
				name: "synthetic",
			})),
		).resolves.toStrictEqual({ id: a, status: "UNASSIGNED" });
		await expect(
			readLiveStreamKeyMetadata(a, async () => ({
				...free(a),
				status: "ASSIGNED",
				assignedEncodingId: "current",
				assignedIngestPointId: "one",
				streamKey: "synthetic",
			})),
		).resolves.toEqual(assigned);
		for (const status of [404, 429, 403, 503]) {
			await expect(
				readLiveStreamKeyMetadata(a, async () => {
					throw Object.assign(new Error("synthetic"), {
						httpStatusCode: status,
					});
				}),
			).rejects.toMatchObject({
				status: status === 404 ? 409 : 503,
				message:
					status === 404
						? "LIVE_STREAM_KEY_RESELECT"
						: "LIVE_STREAM_KEY_CHECK_PENDING",
			});
		}
	});
	it("joins evidence by reservation, encoding and known point and never authorizes a reconciling send", () => {
		const values: LiveStreamKeyMetadata[] = [
			{ id: b, status: "UNASSIGNED" },
			assigned,
		];
		const points = new Map([[a, "one"]]);
		expect(() =>
			requireLiveStreamKeys([a, b], values, "resume", "current", points),
		).not.toThrow();
		expect(() =>
			requireLiveStreamKeys([a, b], values, "fresh", "current", points),
		).toThrowError("LIVE_STREAM_KEY_IN_USE");
		expect(() =>
			requireLiveStreamKeys([a, b], values, "resume", "other", points),
		).toThrowError("LIVE_STREAM_KEY_IN_USE");
		expect(() =>
			requireLiveStreamKeys(
				[a, b],
				values,
				"resume",
				"current",
				new Map([[a, "other"]]),
			),
		).toThrowError("LIVE_STREAM_KEY_IN_USE");
		expect(() =>
			requireLiveStreamKeys([a, b], values, "reconcile", "current", points),
		).toThrowError("LIVE_STREAM_KEY_CHECK_PENDING");
	});
	it("rejects partial, repeated, inconsistent or replaced metadata on either leg", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(
					"id",
					"type",
					"status",
					"assignedEncodingId",
					"assignedIngestPointId",
					"missing",
					"duplicate",
				),
				fc.boolean(),
				async (field, primary) => {
					const keys = primary ? [a, b] : [b, a];
					const pair = [free(a), free(b)];
					if (field === "duplicate") pair[0] = free(b);
					else if (field === "missing") pair.shift();
					else pair[0] = { ...free(a), [field]: "unexpected" };
					await expect(
						(async () => {
							const rows = await Promise.all(
								pair.map((row, index) =>
									readLiveStreamKeyMetadata(
										index === 0 ? a : b,
										async () => row,
									),
								),
							);
							requireLiveStreamKeys(keys, rows, "fresh");
						})(),
					).rejects.toMatchObject({
						code: expect.stringMatching(/^LIVE_STREAM_KEY_/),
					});
				},
			),
			{ numRuns: 512, seed: 20261219 },
		);
	});
});
