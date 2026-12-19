import type { LiveInput } from "@bitovp/core";
import { describe, expect, it } from "vitest";
import {
	currentSendTarget,
	needsEncoderIp,
	sendOptions,
} from "./current-send-target";
import { sendDestination } from "./test-send-commands";

const now = Date.parse("2026-12-19T12:00:00Z");
const at = new Date(now).toISOString();
const run = {
	id: "run",
	seq: 1,
	status: "RUNNING",
	bitmovinEncodingId: "encoding",
	encoderIp: "192.0.2.2",
	runningSince: at,
	endedAt: null,
	providerStatus: "RUNNING",
	providerStatusObservedAt: at,
	programStartAt: null,
	programEndAt: null,
	error: null,
	lastHeartbeat: null,
	lastHeartbeatAt: null,
	streamKey: "private-test-value",
	outputPrefix: "run/",
	stepLog: [],
	liveToVod: null,
	originObservation: null,
	createdAt: at,
} as const;
const readback = {
	channelId: "channel",
	accountId: "account",
	startRequested: false,
	displayStatus: "RUNNING",
	encoderStatus: "RUNNING",
	row: {
		id: "channel",
		bitmovinAccountId: "account",
		bitmovinEncodingId: "encoding",
		status: "RUNNING",
		currentRun: run,
		encoderIp: "198.51.100.1",
	},
} as const;
const airing = currentSendTarget(readback, true, now);

describe("current send target", () => {
	it("requires a fresh current run, with a matching encoding and account", () => {
		expect(airing).toMatchObject({ state: "ready", ip: "192.0.2.2" });
		for (const change of [
			{ accountId: "different" },
			{ channelId: "other" },
			{ displayStatus: "STOPPED" },
			{ encoderStatus: "STOPPED" },
			{ startRequested: true },
		])
			expect(
				currentSendTarget({ ...readback, ...change }, true, now).state,
			).not.toBe("ready");
		for (const change of [
			{ status: "STOPPED" },
			{ queuedStart: true },
			{ bitmovinEncodingId: null },
			{ currentRun: null },
		] as const)
			expect(
				currentSendTarget(
					{ ...readback, row: { ...readback.row, ...change } },
					true,
					now,
				).state,
			).not.toBe("ready");
		for (const change of [
			{ id: "" },
			{ seq: 0 },
			{ runningSince: null },
			{ runningSince: "invalid" },
			{ status: "STOPPED" },
			{ cancelRequested: true },
			{ endedAt: at },
			{ bitmovinEncodingId: "another" },
			{ providerStatus: null },
			{ providerStatus: "QUEUED" },
			{ providerUnknownSince: at },
			{ providerTerminalAt: at },
			{ encoderIp: null },
			{ encoderIp: "example.invalid" },
		] as const) {
			const result = currentSendTarget(
				{
					...readback,
					row: { ...readback.row, currentRun: { ...run, ...change } },
				},
				true,
				now,
			);
			expect(result.state).not.toBe("ready");
			expect(JSON.stringify(result)).not.toContain("198.51.100.1");
		}
		expect(currentSendTarget(readback, true, now + 90_001).state).toBe(
			"pending",
		);
		expect(JSON.stringify(airing)).not.toContain(run.streamKey);
	});
	it("binds even a restart on the same encoding to a fresh identity", () => {
		for (const change of [
			{ seq: 2 },
			{ id: "another" },
			{ runningSince: new Date(now + 1).toISOString() },
			{ encoderIp: "192.0.2.7" },
		]) {
			const next = currentSendTarget(
				{
					...readback,
					row: { ...readback.row, currentRun: { ...run, ...change } },
				},
				true,
				now,
			);
			expect(next.state).toBe("ready");
			expect(next).not.toEqual(airing);
		}
	});
	it("allows fixed RTMPS without a known IP, never exposing its start key", () => {
		const input: LiveInput = {
			kind: "REDUNDANT_RTMP",
			key: "main",
			name: "fixed",
			staticIngestPoints: [{ name: "primary" }],
		};
		expect(needsEncoderIp(input)).toBe(false);
		const next = currentSendTarget(
			{
				...readback,
				row: { ...readback.row, currentRun: { ...run, encoderIp: null } },
			},
			false,
			now,
		);
		expect(sendOptions(input, next)).toEqual([
			{ state: "ready", target: { kind: "rtmps-static" } },
		]);
	});
	it("treats dynamic names as candidates by index and projects only public data", () => {
		const input: LiveInput = {
			kind: "REDUNDANT_RTMP",
			key: "main",
			name: "dynamic",
			ingestPoints: [
				{ applicationName: "same", streamKey: "private-alpha" },
				{ applicationName: "same", streamKey: "private-bravo" },
				{ applicationName: "invalid app", streamKey: "private-third" },
			],
		};
		expect(needsEncoderIp(input)).toBe(true);
		expect(sendOptions(input, airing, [1, 2])).toEqual([
			{ state: "pending", reasonKey: "liveSend.notSelected" },
			{
				state: "ready",
				target: { kind: "rtmp", ip: run.encoderIp, app: "same" },
			},
			{ state: "invalid", reasonKey: "liveSend.invalid" },
		]);
		expect(sendOptions({ kind: "RTMP", key: "main" }, airing)).toEqual([
			{
				state: "ready",
				target: { kind: "rtmp", ip: run.encoderIp, app: "live" },
			},
		]);
	});
	it("handles caller and listener independently with per-point SRT parameters", () => {
		const input: LiveInput = {
			kind: "SRT",
			key: "main",
			name: "mixed",
			mode: "CALLER",
			host: "configured-sender",
			port: 9010,
			backup: {
				srtInputs: [
					{ mode: "LISTENER", port: 2088, latency: 200 },
					{
						mode: "LISTENER",
						port: 2089,
						latency: 300,
						credentialId: "private-alpha",
						keyLength: 128,
					},
					{
						mode: "LISTENER",
						port: 2090,
						credentialId: "private-bravo",
						keyLength: 256,
					},
					{ mode: "LISTENER", port: 2091, credentialId: "private-third" },
				],
			},
		};
		expect(needsEncoderIp(input)).toBe(true);
		const options = sendOptions(input, airing);
		expect(
			options.map((o) =>
				o.state === "ready" ? sendDestination(o.target)?.url : o.reasonKey,
			),
		).toEqual([
			"liveSend.caller",
			"srt://192.0.2.2:2088?mode=caller&latency=200000",
			"srt://192.0.2.2:2089?mode=caller&latency=300000&passphrase=<PASSPHRASE>&pbkeylen=16",
			"srt://192.0.2.2:2090?mode=caller&passphrase=<PASSPHRASE>&pbkeylen=32",
			"liveSend.keyLength",
		]);
		expect(JSON.stringify(options)).not.toMatch(/private|configured-sender/);
	});
	it("never offers a generic push command for pull protocols", () => {
		expect(
			sendOptions(
				{ kind: "HLS", key: "main", name: "pull", url: "private-source" },
				airing,
			),
		).toEqual([{ state: "unsupported", reasonKey: "liveSend.hls" }]);
		expect(
			sendOptions(
				{
					kind: "ZIXI",
					key: "main",
					name: "zixi",
					host: "configured",
					port: 1,
					stream: "channel",
					credentialId: "private",
				},
				airing,
			),
		).toEqual([{ state: "unsupported", reasonKey: "liveSend.zixi" }]);
	});
});
