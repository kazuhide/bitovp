import { describe, expect, it } from "vitest";
import type { HeartbeatReception } from "../live-shared";
import { deliveryDiagnosis, selectLiveTelemetry } from "./live-telemetry";

const now = Date.parse("2026-09-07T12:00:00Z");
const iso = (age: number) => new Date(now - age).toISOString();
const manifestUpdate = (age: number) => ({
	manifestUpdateWallClockTime: iso(age),
});
const raw = (
	status = "CONNECTED",
	{
		sampleAge = 10_000,
		updateAge = sampleAge,
	}: {
		sampleAge?: number;
		updateAge?: number;
	} = {},
) => ({
	timestamp: iso(sampleAge),
	ingest: { status, healthy: status === "CONNECTED" },
	output: {
		manifests: {
			hls: [{ manifestUpdates: [manifestUpdate(updateAge)] }],
		},
	},
});
const poll = { at: iso(5_000), raw: raw("DISCONNECTED"), deltas: {} };
function reception(age = 10_000): HeartbeatReception {
	return {
		state: "available",
		runId: "run",
		configuredIntervalS: 20,
		latest: { receivedAt: iso(age), sampledAt: iso(age), raw: raw() },
		previousReceivedAt: iso(age + 20_000),
	};
}
function selected(
	push: HeartbeatReception | undefined,
	value: unknown = poll,
	mode: "live" | "finished" = "live",
) {
	return selectLiveTelemetry({
		reception: push,
		runId: "run",
		poll: value,
		nowMs: now,
		mode,
	});
}
describe("Push-first display telemetry", () => {
	it("preserves Push provenance when the receipt feed is unavailable", () => {
		const mirror = { at: iso(10_000), raw: raw(), source: "PUSH" };
		const result = selected(undefined, mirror);
		expect(result.source).toBe("push");
		expect(result.encoderOutput?.source).toBe("push");
		expect(deliveryDiagnosis(result, null, now).input).toBe("CONNECTED");
	});

	it.each([
		{},
		[null],
		[{ manifestUpdates: {} }],
		[{ manifestUpdates: [null] }],
	])("treats malformed signed output as unknown without losing independent origin (%j)", (hls) => {
		const push = reception();
		if (push.state === "available" && push.latest)
			push.latest.raw = { ...raw(), output: { manifests: { hls } } };
		const result = selected(push, null);
		expect(deliveryDiagnosis(result, null, now).output).toBe("unknown");
		expect(
			deliveryDiagnosis(
				result,
				{
					lastFetchAtMs: now,
					playlists: { a: { segmentCount: 2 } },
					verifiedPlaylistReads: true,
					lastVerdicts: { a: { stale: true, endlist: false } },
				},
				now,
			).output,
		).toBe("stalled");
	});
	it("keeps provider sample clock separate from later Poll receipt for packet-age checks", () => {
		const result = selected(undefined, {
			at: iso(0),
			raw: { timestamp: iso(20_000), ingest: { status: "CONNECTED" } },
		});
		expect(result.providerSampleAtMs).toBe(now - 20_000);
		expect(
			selected(undefined, {
				at: iso(0),
				raw: { ingest: { status: "CONNECTED" } },
			}).providerSampleAtMs,
		).toBeUndefined();
	});
	it("uses fresh signed Push instead of a disagreeing poll", () => {
		const result = selected(reception());
		expect(result.source).toBe("push");
		expect(result.current).toBe(true);
		expect(result.sample?.raw).toEqual(raw());
		expect(deliveryDiagnosis(result, null, now).input).toBe("CONNECTED");
		expect(deliveryDiagnosis(result, null, now).outputSource).toBe("push");
	});
	it("retains Push ingest but uses Poll's output and observation time when Push omits manifest updates", () => {
		const push = reception();
		if (push.state === "available" && push.latest)
			push.latest.raw = { ingest: { status: "CONNECTED" } };
		const telemetry = selected(push);
		expect(telemetry.source).toBe("push");
		expect(deliveryDiagnosis(telemetry, null, now)).toMatchObject({
			input: "CONNECTED",
			output: "advancing",
			outputSource: "poll",
			outputObservedAt: poll.at,
			encoderOutputSource: "poll",
			encoderOutputAdvancing: true,
			notice: "HEALTHY",
		});
	});
	it("uses the newest valid manifest update even when Push's report arrived later", () => {
		const push = reception(1_000);
		if (push.state === "available" && push.latest)
			push.latest.raw = raw("CONNECTED", {
				sampleAge: 1_000,
				updateAge: 100_000,
			});
		expect(deliveryDiagnosis(selected(push), null, now)).toMatchObject({
			input: "CONNECTED",
			output: "advancing",
			outputSource: "poll",
		});
	});
	it("checks output age against now as well as the selected report", () => {
		const push = reception(75_000);
		if (push.state === "available" && push.latest)
			push.latest.raw = raw("CONNECTED", {
				sampleAge: 75_000,
				updateAge: 150_000,
			});
		expect(deliveryDiagnosis(selected(push, null), null, now)).toMatchObject({
			input: "CONNECTED",
			output: "stalled",
			outputSource: "push",
			notice: "OUTPUT_STALLED",
		});
	});
	it.each([
		["relative to now", -6_000],
		["relative to its reporting sample", 0],
	])("ignores an implausibly future-dated manifest update %s", (_relativeTo, updateAge) => {
		const push = reception();
		if (push.state === "available" && push.latest)
			push.latest.raw = raw("CONNECTED", { updateAge });
		expect(deliveryDiagnosis(selected(push, null), null, now)).toMatchObject({
			input: "CONNECTED",
			output: "unknown",
			outputSource: "none",
			notice: "OUTPUT_UNKNOWN",
		});
	});
	it("uses a current rendition from the signed Push when its sibling is ahead of the sample clock", () => {
		const push = reception();
		if (push.state === "available" && push.latest)
			push.latest.raw = {
				...raw(),
				output: {
					manifests: {
						hls: [
							{ manifestUpdates: [manifestUpdate(0)] },
							{ manifestUpdates: [manifestUpdate(10_000)] },
						],
					},
				},
			};
		const telemetry = selected(push);
		expect(telemetry.encoderOutput?.updateAtMs).toBe(now - 10_000);
		expect(deliveryDiagnosis(telemetry, null, now)).toMatchObject({
			input: "CONNECTED",
			output: "advancing",
			outputSource: "push",
		});
	});
	it("keeps Poll's latest update within server tolerance when another entry exceeds it", () => {
		const pollAt = iso(1_000);
		const telemetry = selected(reception(), {
			at: pollAt,
			raw: {
				...raw("DISCONNECTED", { sampleAge: -4_000 }),
				output: {
					manifests: {
						hls: [
							{
								manifestUpdates: [
									manifestUpdate(-8_000),
									manifestUpdate(-5_000),
								],
							},
						],
					},
				},
			},
		});
		expect(telemetry.encoderOutput?.updateAtMs).toBe(now + 5_000);
		expect(deliveryDiagnosis(telemetry, null, now)).toMatchObject({
			input: "CONNECTED",
			output: "advancing",
			outputSource: "poll",
			outputObservedAt: pollAt,
		});
	});
	it.each([
		undefined,
		{ state: "unavailable", runId: "run" },
		{ ...reception(), runId: "other" },
		reception(100_000),
		reception(-10_000),
	] as (
		| HeartbeatReception
		| undefined
	)[])("falls back to fresh poll without treating Push loss as input loss (%j)", (push) => {
		const result = selected(push, { at: iso(5_000), raw: raw(), deltas: {} });
		expect(result.source).toBe("poll");
		expect(deliveryDiagnosis(result, null, now)).toMatchObject({
			input: "CONNECTED",
			notice: "PUSH_UNAVAILABLE",
		});
	});
	it("rejects a newly delivered old sample", () => {
		const push = reception();
		if (push.state === "available" && push.latest)
			push.latest.sampledAt = iso(120_000);
		expect(selected(push).source).toBe("poll");
	});
	it("does not resurrect old poll content with a new poll wrapper", () => {
		const result = selected(undefined, {
			at: iso(1_000),
			raw: { ...raw(), timestamp: iso(120_000) },
		});
		expect(result.current).toBe(false);
		expect(deliveryDiagnosis(result, null, now)).toMatchObject({
			input: "UNKNOWN",
			output: "unknown",
			notice: "UNKNOWN",
		});
	});
	it("treats no observation as unknown, not disconnected", () => {
		expect(deliveryDiagnosis(selected(undefined, null), null, now).input).toBe(
			"UNKNOWN",
		);
	});
	it("keeps stopped samples historical without live warnings", () => {
		const result = selected(reception(), poll, "finished");
		expect(result.source).toBe("push");
		expect(result.current).toBe(false);
		expect(deliveryDiagnosis(result, null, now).notice).toBe("ENDED");
	});
	it("prefers fresh independent origin failure to encoder-reported progress", () => {
		const result = deliveryDiagnosis(
			selected(reception()),
			{
				lastFetchAtMs: now - 1000,
				playlists: { a: { segmentCount: 2 } },
				verifiedPlaylistReads: true,
				lastVerdicts: { a: { stale: true, endlist: false } },
			},
			now,
		);
		expect(result).toMatchObject({
			output: "stalled",
			outputSource: "origin",
			notice: "OUTPUT_STALLED",
		});
	});
	it("ignores stale or future origin failures and uses Push output", () => {
		for (const at of [now - 100_000, now + 20_000]) {
			expect(
				deliveryDiagnosis(
					selected(reception()),
					{
						lastFetchAtMs: at,
						playlists: { a: { segmentCount: 2 } },
						verifiedPlaylistReads: true,
						lastVerdicts: { a: { stale: true, endlist: false } },
					},
					now,
				),
			).toMatchObject({ output: "advancing", outputSource: "push" });
		}
	});
	it("does not let absent or unavailable origin override valid Push", () => {
		expect(
			deliveryDiagnosis(
				selected(reception()),
				{
					lastFetchAtMs: now,
					unavailableReason: "unsupported",
					lastVerdicts: {},
				},
				now,
			),
		).toMatchObject({ output: "advancing", outputSource: "push" });
	});
	it("retains unknown when neither source has output evidence", () => {
		const push = reception();
		if (push.state === "available" && push.latest)
			push.latest.raw = { ingest: { status: "CONNECTED" } };
		expect(deliveryDiagnosis(selected(push, null), null, now)).toMatchObject({
			output: "unknown",
			notice: "OUTPUT_UNKNOWN",
		});
	});
	it("distinguishes first-connect waiting from a disconnection", () => {
		for (const [status, notice] of [
			["WAITING_FOR_FIRST_CONNECT", "INPUT_WAITING"],
			["DISCONNECTED", "INPUT_LOST"],
			["ERROR", "INPUT_LOST"],
		]) {
			const push = reception();
			if (push.state === "available" && push.latest)
				push.latest.raw = raw(status);
			expect(deliveryDiagnosis(selected(push), null, now).notice).toBe(notice);
		}
	});
});
