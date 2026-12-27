import { describe, expect, it } from "vitest";
import {
	readVerifiedFeeders,
	recordingAttribution,
	validateExecutionProof,
} from "./live-execution";

const target = {
	channelId: "c",
	runId: "A",
	encodingId: "enc-a",
	generation: 1,
};
const a = { liveChannelRunId: "A", attemptId: "1" };
const b = { ...a, liveChannelRunId: "B" };
const row = (id: string) => ({
	id,
	status: "STOPPED",
	liveChannelId: "c",
	liveChannelRunId: "A",
	pid: null,
	startedAt: "2026-01-01T00:00:00Z",
	processGoneAt: "2026-01-01T00:00:01Z",
	queued: false,
});
describe("Live execution proof", () => {
	it.each([
		[a, a, "MATCH"],
		[b, b, "UNATTRIBUTED"],
		[a, b, "UNATTRIBUTED"],
		[a, { ...a, attemptId: "2" }, "UNATTRIBUTED"],
		[{}, a, "UNKNOWN"],
		[a, { attemptId: "1" }, "UNKNOWN"],
	] as const)("binds %j and %j to the paid airing", (accepted, final, expected) => {
		expect(recordingAttribution(target, accepted, final)).toBe(expected);
	});
	const scan = (pages: unknown[], id?: string) =>
		readVerifiedFeeders(
			async () => ({ status: 200, json: pages.shift() }),
			target,
			id,
		);
	const page = (
		items: unknown[],
		total = items.length,
		nextCursor?: string,
		generation = "g",
	) => ({ generation, total, items, nextCursor });
	it("distinguishes no feeder from a missing receipt", async () => {
		expect(await scan([page([]), page([])])).toEqual([]);
		expect(await scan([page([]), page([])], "1")).toBeUndefined();
	});
	it("requires explicit proof of retirement before a claim and a drained queue for an unstarted feed", async () => {
		const retired = {
			...row("1"),
			startedAt: null,
			processGoneAt: null,
			stoppedBeforeClaim: true,
			stoppedAt: "2026-01-01T00:00:01Z",
		};
		const read = (r: unknown) => scan([page([r]), page([r])], "1");
		expect(await read(retired)).toHaveLength(1);
		for (const patch of [
			{ stoppedBeforeClaim: undefined },
			{ stoppedBeforeClaim: false },
			{ stoppedAt: null },
			{ pid: 43 },
			{ startedAt: row("1").startedAt },
			{ liveChannelRunId: "B" },
			{ queued: true },
			{ queued: null },
		])
			expect(await read({ ...retired, ...patch })).toBeUndefined();
	});
	it("sees an active 51st feeder and rejects cursor loops, omissions and changes", async () => {
		const first = page(
			Array.from({ length: 50 }, (_, i) => row(String(i))),
			51,
			"49",
		);
		const last = page([row("50")], 51);
		expect(await scan([first, last, first], "50")).toHaveLength(51);
		for (const pages of [
			[first, page([{ ...row("50"), status: "PUSHING" }], 51), first],
			[first, first],
			[first, {}],
			[first, last, { ...first, generation: "new" }],
			[page([{ ...row("1"), queued: undefined }]), page([row("1")])],
			[{ items: [] }],
			[page([{ ...row("1"), processGoneAt: null }]), page([row("1")])],
		])
			expect(await scan(pages, "1")).toBeUndefined();
	});
	it("uses completed sample timestamps for EOF, preserving the verdict on JSON readback", () => {
		const source = {
			location: "bucket/file",
			etag: "v1",
			sha256: "a".repeat(64),
		};
		const proof = {
			target,
			verificationId: "v",
			organizationId: "o",
			scenario: "s",
			feed: { requestId: "r", issuedId: "1" },
			record: { requestId: "rr", issuedId: "1" },
			terminal: a,
			once: { source, first: 5000, second: 15000, end: 15000, deadline: 20000 },
		};
		const evaluate = (p: unknown) =>
			validateExecutionProof(
				p === undefined ? undefined : JSON.parse(JSON.stringify(p)),
				{
					scenario: "s",
					channelId: "c",
					liveChannelRunId: "A",
					providerEncodingId: "enc-a",
					source,
				},
			);
		expect(evaluate(proof)).toBe("MATCH");
		for (const patch of [
			{ second: 15001 },
			{ first: 5001 },
			{ deadline: 14999 },
			{ source: { ...source, etag: "v2" } },
		]) {
			expect(
				evaluate({ ...proof, once: { ...proof.once, ...patch } }),
			).not.toBe("MATCH");
		}
		expect(evaluate({ ...proof, terminal: b })).toBe("UNATTRIBUTED");
		expect(evaluate(undefined)).toBe("UNKNOWN");
	});
});
