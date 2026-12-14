import { describe, expect, it } from "vitest";
import { createMoqContinuity, MOQ_CONTINUITY_TARGET_MS } from "./continuity";

describe("live MoQ frame continuity", () => {
	it.each([
		"presented",
		"rendered",
		"canvas",
	] as const)("observes a synthetic hour of %s updates beyond the archive limit", (source) => {
		const evidence = createMoqContinuity();
		const frame = (ms: number) =>
			evidence.frame(
				source,
				ms / 40 + 1,
				ms,
				100_000 + ms,
				source === "canvas" ? undefined : ms / 1000,
			);
		expect(evidence.snapshot(0, 100_000).currentMs).toBeNull();
		for (let ms = 0; ms < MOQ_CONTINUITY_TARGET_MS; ms += 40) frame(ms);
		expect(
			evidence.snapshot(
				MOQ_CONTINUITY_TARGET_MS,
				100_000 + MOQ_CONTINUITY_TARGET_MS,
			).currentMs,
		).toBe(MOQ_CONTINUITY_TARGET_MS - 40);
		for (let ms = MOQ_CONTINUITY_TARGET_MS; ms <= 3_600_000; ms += 40)
			frame(ms);
		expect(evidence.snapshot(3_600_999, 3_700_999)).toEqual({
			basis: source,
			currentMs: 3_600_000,
			longestMs: 3_600_000,
			interruptions: 0,
		});
		expect(evidence.snapshot(3_601_000, 3_701_000)).toEqual({
			basis: null,
			currentMs: null,
			longestMs: 3_600_000,
			interruptions: 0,
		});
		expect(evidence.snapshot(3_603_000, 3_703_000).interruptions).toBe(1);
		expect(evidence.snapshot(3_604_000, 3_704_000).interruptions).toBe(1);
		frame(3_605_000);
		expect(evidence.snapshot(3_605_000, 3_705_000).currentMs).toBeNull();
		frame(3_605_040);
		expect(evidence.snapshot(3_605_040, 3_705_040).currentMs).toBe(40);
	});
	it.each([
		"frame",
		"snapshot",
		"interruption",
	] as const)("does not seed a new window with a frozen video after a %s gap", (trigger) => {
		const evidence = createMoqContinuity();
		evidence.frame("rendered", 1, 0, 0, 0);
		evidence.frame("rendered", 2, 100, 100, 0.1);
		if (trigger === "snapshot") evidence.snapshot(3100, 3100);
		if (trigger === "interruption") evidence.interrupt();
		evidence.frame("rendered", 2, 3100, 3100, 3.1);
		evidence.frame("rendered", 2, 4000, 4000, 4);
		evidence.frame("rendered", 3, 5900, 5900, 5.9);
		expect(evidence.snapshot(5900, 5900)).toEqual({
			basis: null,
			currentMs: null,
			longestMs: 100,
			interruptions: 1,
		});
		evidence.frame("rendered", 4, 5950, 5950, 5.95);
		expect(evidence.snapshot(5950, 5950).currentMs).toBe(50);
	});
	it("requires a new media timestamp to resume after a gap", () => {
		const evidence = createMoqContinuity();
		evidence.frame("presented", 1, 0, 0, 0);
		evidence.frame("presented", 2, 3000, 3000, 0);
		evidence.frame("presented", 3, 5500, 5500, 5.5);
		expect(evidence.snapshot(5500, 5500).currentMs).toBeNull();
	});
	it.each([
		"rendered",
		"presented",
	] as const)("does not credit a frozen %s counter when only media time reaches the target", (source) => {
		const evidence = createMoqContinuity();
		const target = MOQ_CONTINUITY_TARGET_MS;
		let count = 0;
		for (let t = 0; t <= target - 2000; t += 1000)
			evidence.frame(source, ++count, t, t, t / 1000);
		evidence.frame(
			source,
			++count,
			target - 1900,
			target - 1900,
			(target - 2000) / 1000,
		);
		evidence.frame(source, count, target, target, target / 1000);
		expect(evidence.snapshot(target, target)).toEqual({
			basis: null,
			currentMs: null,
			longestMs: target - 2000,
			interruptions: 0,
		});
		evidence.frame(
			source,
			++count,
			target + 1100,
			target + 1100,
			target / 1000 + 1.1,
		);
		expect(evidence.snapshot(target + 1100, target + 1100)).toMatchObject({
			currentMs: null,
			interruptions: 1,
		});
		evidence.frame(
			source,
			++count,
			target + 1140,
			target + 1140,
			target / 1000 + 1.14,
		);
		expect(evidence.snapshot(target + 1140, target + 1140).currentMs).toBe(40);
	});
	it("consumes a counter observed on a duplicate callback time or invalid timestamp", () => {
		const evidence = createMoqContinuity();
		evidence.frame("rendered", 1, 0, 0, 0);
		evidence.frame("rendered", 2, 0, 0, 0.1);
		evidence.frame("rendered", 2, 500, 500, 0.5);
		expect(evidence.snapshot(500, 500).currentMs).toBeNull();
		evidence.frame("rendered", 3, 600, 600, Number.NaN);
		evidence.frame("rendered", 3, 800, 800, 0.8);
		evidence.frame("rendered", 4, 1000, 1000, 1);
		expect(evidence.snapshot(1000, 1000).currentMs).toBeNull();
	});
	it("requires both rendered counter and media time to advance", () => {
		const observation = createMoqContinuity();
		observation.frame("rendered", 1, 0, 0, 0);
		observation.frame("rendered", 1, 500, 500, 0.5);
		observation.frame("rendered", 2, 900, 900, 0);
		expect(observation.snapshot(950, 950).currentMs).toBeNull();
		observation.frame("rendered", 3, 1100, 1100, 1);
		expect(observation.snapshot(1100, 1100).currentMs).toBe(1100);
		observation.frame("rendered", 4, 4000, 4000, 1);
		expect(observation.snapshot(4000, 4000).currentMs).toBeNull();
		observation.frame("rendered", 5, 4100, 4100, 2);
		expect(observation.snapshot(4100, 4100)).toMatchObject({
			interruptions: 1,
			currentMs: null,
		});
	});
	it.each([
		["counter regression", 2, 300, 300, 3],
		["backwards media time", 5, 300, 300, 0],
		["invalid media time", 5, 300, 300, Number.NaN],
		["invalid count", NaN, 300, 300, 3],
		["backwards monotonic clock", 5, 150, 300, 3],
		["backwards wall clock", 5, 300, 150, 3],
		["suspended monotonic clock", 5, 300, 7000, 3],
		["frame callback gap with delayed timer", 5, 3200, 3200, 3],
	] as const)("interrupts on %s", (_, count, at, wall, mediaTime) => {
		const evidence = createMoqContinuity();
		evidence.frame("presented", 3, 100, 100, 1);
		evidence.frame("presented", 4, 200, 200, 2);
		evidence.frame("presented", count, at, wall, mediaTime);
		expect(evidence.snapshot(at, wall)).toEqual({
			basis: null,
			currentMs: null,
			longestMs: 100,
			interruptions: 1,
		});
	});
	it("cannot combine counters across different surfaces or observations", () => {
		const evidence = createMoqContinuity();
		evidence.frame("rendered", 1, 0, 0, 0);
		evidence.frame("rendered", 10, 1000, 1000, 1);
		evidence.frame("canvas", 11, 1500, 1500);
		expect(evidence.snapshot(1600, 1600)).toMatchObject({
			basis: null,
			currentMs: null,
			interruptions: 1,
		});
		evidence.frame("canvas", 12, 1700, 1700);
		evidence.interrupt();
		evidence.interrupt();
		expect(evidence.snapshot(2000, 2000)).toEqual({
			basis: null,
			currentMs: null,
			longestMs: 1000,
			interruptions: 2,
		});
	});
});
