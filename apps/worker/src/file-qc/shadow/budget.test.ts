import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { buildDraft, type DraftStream } from "./budget";

const one = (streamIndex: number, events: object[]): DraftStream => ({
	spec: { detector: "AUDIOQC", streamIndex, tag: "a9000" },
	events,
	status: "COMPLETE",
	receipt: {
		init: {},
		done: { ok: "1", emitted: String(events.length), c_dropped: "0" },
		observedCount: events.length,
		reason: null,
	},
	comparison: { componentCounts: { matched: events.length }, details: [] },
});
const data = (n: number) =>
	Array.from({ length: n }, (_, seq) => ({
		seq,
		digest: createHash("sha512").update(String(seq)).digest("hex"),
	}));
it("preserves scalars before details, includes the byte ledger itself, and fails closed if minimal evidence overflows", async () => {
	const t = one(0, data(1));
	t.comparison.details = [{ detail: "a".repeat(65536) }];
	const result = await buildDraft("v", [t]);
	expect(result.reconciliationJson).toMatchObject({
		detailsOmittedByBudget: true,
		streams: [{ componentCounts: { matched: 1 }, omittedDetailsCount: 1 }],
	});
	expect(result.byteStatsJson.totalStoredBytes).toBe(
		[
			result.reconciliationJson,
			result.receiptsJson,
			result.byteStatsJson,
			result.payloads[0]?.eventsJson,
		].reduce<number>((n, x) => n + Buffer.byteLength(JSON.stringify(x)), 0),
	);
	await expect(
		buildDraft("v", [{ ...t, receipt: { reason: "あ".repeat(11000) } }]),
	).rejects.toThrow();
});
it("allocates compressed payloads in stable order, reprices receipts after cutting and excludes any truncated comparison", async () => {
	const events = data(3050);
	const streams = Array.from({ length: 12 }, (_, i) => one(i, events));
	const draft = await buildDraft("v", streams.reverse());
	expect(draft.overallStatus).toBe("TRUNCATED_AT_CAP");
	expect(draft.byteStatsJson.capReason).toBe("JOB_BYTE_BUDGET");
	expect(draft.byteStatsJson.totalStoredBytes).toBeLessThanOrEqual(2097152);
	expect(draft.byteStatsJson.totalStoredBytes).toBeGreaterThan(2090000);
	for (const [i, row] of draft.payloads.entries()) {
		expect(row.streamIndex).toBe(i);
		expect(row.storedBytes).toBeLessThanOrEqual(262144);
		if (row.eventCount < events.length) {
			expect(draft.receiptsJson).toMatchObject({
				streams: expect.arrayContaining([
					expect.objectContaining({
						streamIndex: i,
						parser_dropped: events.length - row.eventCount,
						status: "TRUNCATED_AT_CAP",
					}),
				]),
			});
			expect(draft.reconciliationJson).toMatchObject({
				streams: expect.arrayContaining([
					expect.objectContaining({ streamIndex: i, unevaluableStreams: 1 }),
				]),
			});
		}
		if (i === 0 && row.eventsGzip)
			expect(JSON.parse(gunzipSync(row.eventsGzip).toString())).toEqual(events);
	}
	const large = one(
		0,
		events.map((x) => ({
			...x,
			nonce: createHash("sha512").update(x.digest).digest("hex"),
		})),
	);
	const metadata = {
		tier: "T2",
		v2Count: 2,
		v2EffectiveMinMs: 1000,
		shadowCollectMinMs: 2000,
		reconcileMinMs: 2000,
		novelObservations: { mute: events.length },
	};
	const scalarCounts = {
		v2TotalObservedCount: 2,
		shadowTotalObservedCount: 0,
		v2ExcludedByMinDurationCount: 1,
		shadowExcludedByMinDurationCount: 0,
	};
	Object.assign(large.comparison, metadata, {
		intervalCounts: {
			...scalarCounts,
			splitLeft: 0,
			splitRight: 0,
		},
	});
	const cut = await buildDraft("v", [large]);
	expect(cut.overallStatus).toBe("TRUNCATED_AT_CAP");
	expect(cut.reconciliationJson).toMatchObject({
		streams: [
			{
				...metadata,
				intervalCounts: scalarCounts,
				unevaluableStreams: 1,
				observedOnly: true,
			},
		],
	});
	expect(JSON.stringify(cut.reconciliationJson)).not.toMatch(
		/splitLeft|splitRight|matched/u,
	);
	const over = await buildDraft("v", [
		{ ...large, status: "INVALID_OR_INCOMPLETE" },
	]);
	expect(over.byteStatsJson.capReason).toBe("TRACK_BYTE_BUDGET");
	expect(over.reconciliationJson).toMatchObject({
		streams: [{ ...metadata, observedOnly: true, unevaluableStreams: 1 }],
	});
	expect(JSON.stringify(over.reconciliationJson)).not.toContain("matched");
	expect(over.overallStatus).toBe("INVALID_OR_INCOMPLETE");
	expect(over.payloads[0]?.eventCount).toBeLessThan(events.length);
}, 30000);
