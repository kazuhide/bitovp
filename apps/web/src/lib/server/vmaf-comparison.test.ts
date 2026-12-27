import { describe, expect, it } from "vitest";
import {
	commonReference,
	measurementOf,
	pairDecision,
	publicClock,
	rowReference,
} from "./vmaf-comparison";

function make(overrides: Record<string, unknown> = {}, sha = "a".repeat(64)) {
	return {
		provenance: {
			reference: { sha256: sha, pinned: true },
			rowEvidence: {
				version: 2,
				width: 3840,
				height: 2160,
				model: "primary",
				scoringVersion: 3,
				color: "bt709",
				clock: {
					num: 1,
					den: 30,
					origin: 10,
					start: 10,
					end: 70,
					stride: 1,
					runs: [{ first: 0, count: 60 }],
				},
				...overrides,
			},
		},
	};
}
describe("VMAF row evidence", () => {
	it("keeps 2160p30 independent of a first 1080p24 row, including reversed order", () => {
		const a = make({ width: 1920, height: 1080 }),
			b = make();
		for (const results of [
			[a, b],
			[b, a],
		]) {
			const job = {
				totalUnits: 2,
				params: { reference: { width: 1920, height: 1080, fps: 24 } },
				results,
			};
			expect(rowReference(job, b)?.height).toBe(2160);
			expect(commonReference(job)).toBeNull();
			expect(rowReference(job, { provenance: null })).toBeNull();
		}
		expect(publicClock(measurementOf(b))).toEqual({
			fps: 30,
			startSeconds: 0,
			frameCount: 60,
		});
	});
	it("uses the selected pair and never infers related media from rate, path or job", () => {
		const a = measurementOf(make());
		const compare = (x: ReturnType<typeof make>) =>
			pairDecision(a, measurementOf(x));
		expect(compare(make())).toMatchObject({ sync: true, rank: true });
		expect(compare(make({}, "b".repeat(64))).sync).toBe(false);
		const version = (versionId: string) =>
			measurementOf({
				provenance: {
					...make().provenance,
					reference: {
						...make().provenance.reference,
						identity: { versionId },
					},
				},
			});
		expect(pairDecision(version("v1"), version("v2")).sync).toBe(false);
		expect(pairDecision(version("v1"), version("v1")).sync).toBe(true);
		expect(compare(make({ model: "different" }))).toMatchObject({
			sync: true,
			rank: false,
		});
		expect(compare(make({ color: null })).rank).toBe(false);
		expect(compare(make({ clock: null })).sync).toBe(false);
		expect(pairDecision(a, null).sync).toBe(false);
	});
	it("normalizes timing, rejects missing slots, and distinguishes phase from coverage", () => {
		const clock = make().provenance.rowEvidence.clock;
		const row = (o: Record<string, unknown>) =>
			measurementOf(make({ clock: { ...clock, ...o } }));
		const even = row({ stride: 2, runs: [{ first: 0, count: 30 }] });
		const odd = row({ stride: 2, runs: [{ first: 1, count: 30 }] });
		const hole = row({
			stride: 2,
			runs: [
				{ first: 0, count: 2 },
				{ first: 6, count: 27 },
			],
		});
		expect(pairDecision(even, odd)).toMatchObject({ sync: true, rank: false });
		expect(pairDecision(even, even).rank).toBe(true);
		expect(pairDecision(hole, hole).rank).toBe(false);
		expect(pairDecision(row({ num: 2, den: 60 }), row({})).rank).toBe(true);
		expect(pairDecision(row({ start: 11, end: 71 }), row({})).sync).toBe(false);
		expect(
			publicClock(row({ origin: 7, start: 10 }))?.startSeconds,
		).toBeCloseTo(0.1);
		expect(publicClock(row({ runs: [{ first: 1, count: 66 }] }))).toBeNull();
	});
});
