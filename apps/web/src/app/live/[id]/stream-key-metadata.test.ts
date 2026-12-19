import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assignedTemporary,
	checkBindings,
	matchesBinding,
	recordedAssignments,
	retryAfter,
} from "./stream-key-metadata";

const account = "40000000-0000-4000-8000-000000000001";
const encoding = "40000000-0000-4000-8000-000000000002";
const id = "40000000-0000-4000-8000-000000000003";
const other = "40000000-0000-4000-8000-000000000004";
const row = {
	id,
	type: "TEMPORARY",
	status: "ASSIGNED",
	assignedEncodingId: encoding,
	assignedIngestPointId: "pointA",
} as const;
const reserved = { ...row, type: "RESERVED" } as const;
const second = { ...row, id: other, assignedIngestPointId: "pointB" };
const page = { offset: 0, totalCount: 1, items: [row] };
const assign = (streamKeyId: string) => ({
	streamKeyConfiguration: { type: "ASSIGN" as const, streamKeyId },
});
const generate = { streamKeyConfiguration: { type: "GENERATE" as const } };
const signal = new AbortController().signal;
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("assignment evidence", () => {
	it("requires a complete page and never assigns multiple generated keys by list order", () => {
		expect(assignedTemporary(page, encoding, 1).state).toBe("ready");
		expect(
			assignedTemporary({ ...page, totalCount: 0, items: [] }, encoding, 1)
				.state,
		).toBe("waiting");
		expect(assignedTemporary(page, encoding, 2).state).toBe("waiting");
		expect(
			assignedTemporary(
				{ ...page, totalCount: 2, items: [second, row] },
				encoding,
				2,
			),
		).toMatchObject({ state: "unmapped", bindings: [{ id }, { id: other }] });
		for (const point of ["pointA", undefined])
			expect(
				assignedTemporary(
					{
						...page,
						totalCount: 2,
						items: [row, { ...second, assignedIngestPointId: point }],
					},
					encoding,
					2,
				),
			).toEqual({ state: "manual" });
		for (const patch of [
			{ totalCount: undefined },
			{ totalCount: -1 },
			{ totalCount: 0 },
			{ totalCount: 1.5 },
			{ totalCount: 2 },
			{ offset: undefined },
			{ offset: 1 },
			{ totalCount: 2, items: [row, row] },
			{ items: [reserved] },
			{ items: [{ ...row, id: "" }] },
			{ items: [{ ...row, status: "UNASSIGNED" }] },
			{ items: [{ ...row, assignedEncodingId: other }] },
		] as const)
			expect(
				assignedTemporary(
					{
						...page,
						...patch,
						items: patch.items ? [...patch.items] : [row],
					},
					encoding,
					1,
				),
			).toEqual({ state: "manual" });
		expect(
			assignedTemporary(
				{ ...page, totalCount: 2, items: [row, row] },
				encoding,
				2,
			),
		).toEqual({ state: "manual" });
	});
	it("accepts an omitted offset only from its own explicit first-page request", async () => {
		const data = { totalCount: 1, items: [row] };
		expect(assignedTemporary(data, encoding, 1)).toEqual({ state: "manual" });
		const request = vi.fn().mockResolvedValueOnce(Response.json(data));
		vi.stubGlobal("fetch", request);
		expect(
			await checkBindings(account, encoding, [generate], signal),
		).toMatchObject({ state: "ready", bindings: [{ id }] });
		expect(request).toHaveBeenCalledWith(
			expect.stringContaining("&offset=0&limit=100"),
			expect.anything(),
		);
		for (const patch of [
			{ offset: 1 },
			{ offset: -1 },
			{ offset: null },
			{ offset: "0" },
			{ totalCount: undefined },
			{ totalCount: 2 },
		]) {
			request.mockResolvedValueOnce(Response.json({ ...data, ...patch }));
			expect(
				await checkBindings(account, encoding, [generate], signal),
			).toEqual({ state: "manual" });
		}
	});
	it("uses only a unique completed current input receipt, distinguishing no map from ambiguous evidence", () => {
		const step = {
			kind: "CREATE_INPUT_REDUNDANT_RTMP",
			status: "DONE",
			resourceId: "input-id",
			response: { id: "input-id" },
		} as const;
		const receipt = (assignedPoints: unknown) => ({
			...step,
			response: { ...step.response, assignedPoints },
		});
		expect(recordedAssignments([])).toBeUndefined();
		expect(recordedAssignments([step])).toBeUndefined();
		const known = { [id]: "pointA", [other]: "pointB" };
		expect(recordedAssignments([receipt(known)])).toEqual(known);
		for (const entries of [
			[receipt(null)],
			[receipt({})],
			[receipt({ [id]: "pointA", [other]: "pointA" })],
			[receipt(known), step],
			[{ ...receipt(known), resourceId: "different-input" }],
			[{ ...receipt(known), status: "PENDING" as const }],
		])
			expect(recordedAssignments(entries)).toBeNull();
	});
	it("never substitutes same-encoding point swaps, incomplete receipts or a missing assigned point", async () => {
		const pair = [assign(id), assign(other)];
		const known = { [id]: "pointA", [other]: "pointB" };
		const request = vi.fn();
		vi.stubGlobal("fetch", request);
		for (const points of [null, { [id]: "pointA" }]) {
			expect(
				await checkBindings(account, encoding, pair, signal, points),
			).toEqual({ state: "manual" });
		}
		expect(request).not.toHaveBeenCalled();
		for (const assignedIngestPointId of ["pointB", undefined]) {
			request.mockResolvedValueOnce(
				Response.json({ ...reserved, assignedIngestPointId }),
			);
			expect(
				await checkBindings(account, encoding, pair, signal, known),
			).toEqual({ state: "manual" });
		}
		request
			.mockResolvedValueOnce(Response.json(reserved))
			.mockResolvedValueOnce(Response.json({ ...second, type: "RESERVED" }));
		expect(
			await checkBindings(account, encoding, pair, signal, known),
		).toMatchObject({
			state: "ready",
			bindings: [
				{ id, assignedIngestPointId: "pointA" },
				{ id: other, assignedIngestPointId: "pointB" },
			],
		});
	});
	it("matches each reserved ID independently without a list lookup", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ ...second, type: "RESERVED" }))
			.mockResolvedValueOnce(Response.json(reserved));
		vi.stubGlobal("fetch", request);
		const result = await checkBindings(
			account,
			encoding,
			[assign(other), assign(id)],
			signal,
		);
		expect(result).toMatchObject({
			state: "ready",
			bindings: [{ id: other }, { id }],
		});
		expect(request).toHaveBeenCalledTimes(2);
		for (const [n, key] of [other, id].entries())
			expect(request).toHaveBeenNthCalledWith(
				n + 1,
				"/api/live/stream-keys",
				expect.objectContaining({
					method: "POST",
					cache: "no-store",
					body: JSON.stringify({
						mode: "inspectForLive",
						bitmovinAccountId: account,
						streamKeyId: key,
					}),
				}),
			);
	});
	it("confirms both provider point IDs before resolving a mixed pair", async () => {
		for (const [point, state] of [
			[undefined, "manual"],
			["pointA", "manual"],
			["pointB", "ready"],
		] as const) {
			const request = vi
				.fn()
				.mockResolvedValueOnce(Response.json(reserved))
				.mockResolvedValueOnce(
					Response.json({
						...page,
						items: [{ ...second, assignedIngestPointId: point }],
					}),
				);
			vi.stubGlobal("fetch", request);
			const result = await checkBindings(
				account,
				encoding,
				[generate, assign(id)],
				signal,
			);
			expect(result.state).toBe(state);
			if (result.state === "ready")
				expect(result.bindings.map((b) => b.id)).toEqual([other, id]);
			expect(request).toHaveBeenCalledWith(
				"/api/live/stream-keys?bitmovinAccountId=" +
					account +
					"&assignedEncodingId=" +
					encoding +
					"&type=TEMPORARY&status=ASSIGNED&offset=0&limit=100",
				expect.objectContaining({ cache: "no-store" }),
			);
		}
	});
	it("never silently substitutes a default key when metadata is stale", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({ ...reserved, assignedEncodingId: "elsewhere" }),
			)
			.mockResolvedValueOnce(
				Response.json({ id, type: "RESERVED", status: "UNASSIGNED" }),
			);
		vi.stubGlobal("fetch", request);
		expect(
			await checkBindings(account, encoding, [assign(id), assign(id)], signal),
		).toEqual({ state: "conflict" });
		expect(await checkBindings(account, encoding, [{}], signal)).toEqual({
			state: "manual",
		});
		expect(request).not.toHaveBeenCalled();
		expect(
			await checkBindings(account, encoding, [assign(id)], signal),
		).toEqual({ state: "conflict" });
		expect(
			await checkBindings(account, encoding, [assign(id)], signal),
		).toEqual({ state: "waiting" });
		for (const change of [
			{ id: other },
			{ type: "TEMPORARY" },
			{ status: "UNASSIGNED" },
			{ assignedEncodingId: other },
			{ assignedIngestPointId: "other" },
		] as const)
			expect(matchesBinding({ ...reserved, ...change }, reserved)).toBe(false);
	});
	it.each([
		401, 403, 404, 429, 500,
	])("honors HTTP %d without a fallback request", async (status) => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(null, { status, headers: { "Retry-After": "60" } }),
			);
		vi.stubGlobal("fetch", request);
		const result = await checkBindings(
			account,
			encoding,
			[assign(id), generate],
			signal,
		);
		expect(result.state).toBe(
			status === 429
				? "limited"
				: status === 401 || status === 403
					? "denied"
					: "unavailable",
		);
		expect(request).toHaveBeenCalledTimes(1);
		expect(retryAfter("60", 0)).toBe(60_000);
		expect(retryAfter("Thu, 01 Jan 1970 00:02:00 GMT", 0)).toBe(120_000);
	});
});
