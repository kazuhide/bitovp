import {
	deriveProviderLifecycle,
	type LiveChannelPlan,
	type LiveInput,
} from "@bitovp/core";
import type { LiveChannelDetailRow } from "@/app/live/live-shared";
import type { MessageKey } from "@/lib/i18n";
import {
	sendDestination,
	sendHost,
	type Target,
	testSignal,
} from "./test-send-commands";

type Readback = {
	row: Pick<
		LiveChannelDetailRow,
		| "id"
		| "currentRun"
		| "bitmovinAccountId"
		| "bitmovinEncodingId"
		| "status"
		| "queuedStart"
	>;
	channelId: string;
	accountId?: string;
	startRequested: boolean;
	displayStatus: string;
	encoderStatus: string;
};

type Blocked = {
	state: "pending" | "invalid" | "unsupported";
	reasonKey: MessageKey;
};

export type CurrentTarget =
	| Blocked
	| {
			state: "ready";
			encodingId: string;
			accountId: string;
			ip: string | null;
			scope: string;
	  };

/** The running proof is shared with the read-only SRT rows. Permissions for
 * new operations are a separate condition, never an upgrade of a viewer. */
export function currentSendTarget(
	{
		row,
		channelId,
		accountId,
		startRequested,
		displayStatus,
		encoderStatus,
	}: Readback,
	needsIp: boolean,
	nowMs: number,
): CurrentTarget {
	const run = row.currentRun;
	if (
		row.id !== channelId ||
		!row.bitmovinAccountId ||
		(accountId !== undefined && row.bitmovinAccountId !== accountId)
	) {
		return { state: "invalid", reasonKey: "liveSend.account" };
	}
	if (
		startRequested ||
		row.queuedStart ||
		row.status === "PROVISIONING" ||
		!run
	)
		return { state: "pending", reasonKey: "liveSend.wait" };
	if (
		row.status !== "RUNNING" ||
		run.status !== "RUNNING" ||
		displayStatus !== "RUNNING" ||
		encoderStatus !== "RUNNING" ||
		run.cancelRequested ||
		run.endedAt != null
	)
		return { state: "pending", reasonKey: "liveSend.stopped" };
	if (
		!run.id ||
		!Number.isSafeInteger(run.seq) ||
		run.seq < 1 ||
		!run.runningSince ||
		!Number.isFinite(Date.parse(run.runningSince)) ||
		!run.bitmovinEncodingId?.trim() ||
		run.bitmovinEncodingId !== row.bitmovinEncodingId ||
		!Number.isFinite(nowMs) ||
		deriveProviderLifecycle(run, nowMs) !== "RUNNING"
	)
		return { state: "pending", reasonKey: "liveSend.unconfirmed" };
	if (needsIp && !run.encoderIp)
		return { state: "pending", reasonKey: "liveSend.noIp" };
	const ip = needsIp && run.encoderIp ? sendHost(run.encoderIp) : null;
	if (needsIp && !ip)
		return { state: "invalid", reasonKey: "liveSend.invalid" };
	return {
		state: "ready",
		ip,
		encodingId: run.bitmovinEncodingId,
		accountId: row.bitmovinAccountId,
		scope: JSON.stringify([
			row.id,
			row.bitmovinAccountId,
			run.id,
			run.seq,
			run.bitmovinEncodingId,
			run.runningSince,
			ip,
		]),
	};
}

export function needsEncoderIp(input: LiveInput): boolean {
	switch (input.kind) {
		case "RTMP":
			return true;
		case "REDUNDANT_RTMP":
			return Boolean(input.ingestPoints?.length);
		case "SRT":
			return (
				input.mode === "LISTENER" ||
				Boolean(input.backup?.srtInputs.some((b) => b.mode === "LISTENER"))
			);
		default:
			return false;
	}
}

export function projectSignal(renditions: LiveChannelPlan["renditions"]) {
	return testSignal(
		renditions.flatMap((r) =>
			r.codec === "H264" || r.codec === "H265"
				? [
						{
							width: r.width,
							height: r.height,
							rate: r.rate,
							bitrate: r.bitrate,
						},
					]
				: [],
		),
	);
}

export type SendOption = Blocked | { state: "ready"; target: Target };

/** Only public coordinates cross into the command UI. Do not pass point keys,
 * the SRT credential ID, caller hosts, source URLs, or free-form names. */
export function sendOptions(
	input: LiveInput,
	current: CurrentTarget,
	selected?: readonly number[],
): SendOption[] {
	const option = (target: Target): SendOption =>
		current.state !== "ready"
			? current
			: sendDestination(target)
				? { state: "ready", target }
				: { state: "invalid", reasonKey: "liveSend.invalid" };
	const ip = current.state === "ready" ? (current.ip ?? "") : "";
	switch (input.kind) {
		case "RTMP":
			return [option({ kind: "rtmp", ip, app: "live" })];
		case "REDUNDANT_RTMP":
			if (input.staticIngestPoints) return [option({ kind: "rtmps-static" })];
			return (input.ingestPoints ?? []).map((p, i) =>
				selected && !selected.includes(i)
					? { state: "pending", reasonKey: "liveSend.notSelected" }
					: option({ kind: "rtmp", ip, app: p.applicationName }),
			);
		case "SRT":
			return [input, ...(input.backup?.srtInputs ?? [])].map((p) => {
				if (p.mode === "CALLER")
					return { state: "unsupported", reasonKey: "liveSend.caller" };
				if (p.credentialId && p.keyLength !== 128 && p.keyLength !== 256)
					return { state: "pending", reasonKey: "liveSend.keyLength" };
				return option({
					kind: "srt",
					ip,
					port: p.port,
					latencyMs: p.latency,
					encryption: !p.credentialId
						? "none"
						: p.keyLength === 128
							? "aes128"
							: "aes256",
				});
			});
		case "HLS":
			return [{ state: "unsupported", reasonKey: "liveSend.hls" }];
		case "ZIXI":
			return [{ state: "unsupported", reasonKey: "liveSend.zixi" }];
	}
}
