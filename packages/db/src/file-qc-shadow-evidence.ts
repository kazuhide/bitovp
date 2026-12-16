import { Buffer } from "node:buffer";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { verificationRequestSha256 } from "@bitovp/core";
import type { Prisma } from "../generated/client";
import { isRecord } from "./file-qc-admission";

const statuses = [
	"COMPLETE",
	"TRUNCATED_AT_CAP",
	"INVALID_OR_INCOMPLETE",
	"NOT_APPLICABLE",
	"NOT_SUPPORTED_BUILD",
] as const;
export type FileQcShadowStatus = (typeof statuses)[number];

export type FileQcShadowByteStats = {
	receiptsBytes: number;
	reconciliationBytes: number;
	byteStatsBytes: number;
	rawPayloadBytes: number;
	storedPayloadBytes: number;
	totalStoredBytes: number;
	cappedByBytes: boolean;
	capReason: "JOB_BYTE_BUDGET" | "TRACK_BYTE_BUDGET" | null;
};

export type FileQcShadowPayloadDraft = {
	detector: "VIDEOQC" | "AUDIOQC";
	streamIndex: number;
	eventCount: number;
	rawBytes: number;
	storedBytes: number;
	eventsJson: readonly unknown[] | null;
	eventsGzip: Uint8Array | null;
};

/** The worker has already reconciled any prefix cuts with stream status. */
export type FileQcShadowDraft = {
	detectorVersions: object;
	overallStatus: FileQcShadowStatus;
	receiptsJson: object;
	reconciliationJson: object;
	byteStatsJson: FileQcShadowByteStats;
	payloads: readonly FileQcShadowPayloadDraft[];
};

// The existing parser admits up to 128 tracks for each of video and audio.
export const MAX_SHADOW_PAYLOADS = 2 * 128;
const maxJobBytes = 2 * 1024 * 1024;
const jsonThreshold = 32 * 1024;
const decompress = promisify(gunzip);

type PayloadInput = Omit<
	FileQcShadowPayloadDraft,
	"detector" | "eventsJson"
> & {
	detector: string;
	eventsJson: unknown;
};

function check(condition: unknown): asserts condition {
	if (!condition) throw new Error("Invalid File QC shadow evidence");
}

/** Snapshot inputs before awaiting locks. PostgreSQL jsonb reorders keys, so
 * measure compact JSON and use canonical object order for the digest. */
function json(value: unknown, limit: number) {
	const text = JSON.stringify(value, (_key, item: unknown) => {
		check(typeof item !== "number" || Number.isFinite(item));
		return item;
	});
	check(typeof text === "string");
	const bytes = Buffer.byteLength(text);
	check(bytes <= limit);
	const data: unknown = JSON.parse(text);
	return { data, bytes };
}

function jsonObject(value: unknown, limit: number) {
	const { data, bytes } = json(value, limit);
	check(isRecord(data));
	return { data: data as Prisma.InputJsonObject, bytes };
}

function payload(input: PayloadInput) {
	const { detector, streamIndex, eventCount, rawBytes, storedBytes } = input;
	check(
		(detector === "VIDEOQC" || detector === "AUDIOQC") &&
			Number.isInteger(streamIndex) &&
			streamIndex >= 0 &&
			streamIndex <= 2147483647 &&
			Number.isInteger(eventCount) &&
			eventCount >= 0 &&
			eventCount <= 3200 &&
			Number.isInteger(rawBytes) &&
			rawBytes > 0 &&
			rawBytes <= maxJobBytes &&
			Number.isInteger(storedBytes) &&
			storedBytes > 0 &&
			storedBytes <= 256 * 1024,
	);
	const fields = { detector, streamIndex, eventCount, rawBytes, storedBytes };
	if (rawBytes <= jsonThreshold) {
		check(input.eventsGzip === null && rawBytes === storedBytes);
		const { data, bytes } = json(input.eventsJson, jsonThreshold);
		check(
			Array.isArray(data) && data.length === eventCount && bytes === rawBytes,
		);
		return {
			...fields,
			eventsJson: data as Prisma.InputJsonArray,
			eventsGzip: null,
		};
	}
	check(
		input.eventsJson === null && input.eventsGzip?.byteLength === storedBytes,
	);
	return {
		...fields,
		eventsJson: null,
		eventsGzip: Buffer.from(input.eventsGzip),
	};
}

export function serializedPayload(row: ReturnType<typeof payload>) {
	const { eventsGzip, ...fields } = row;
	return { ...fields, eventsGzip: eventsGzip?.toString("base64") ?? null };
}

/** Only inflate before saving. A read verifies the digest of the stored bytes
 * and returns gzip as base64, without expanding 128 large tracks in the API. */
export async function verifyCompressedPayloads(
	rows: ReturnType<typeof payload>[],
) {
	for (const row of rows) {
		if (!row.eventsGzip) continue;
		const raw = await decompress(row.eventsGzip, {
			maxOutputLength: row.rawBytes,
		});
		check(raw.byteLength === row.rawBytes);
		const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
		const events: unknown = JSON.parse(text);
		check(
			Array.isArray(events) &&
				events.length === row.eventCount &&
				JSON.stringify(events) === text,
		);
	}
}

function verifyReceipts(
	ledger: Prisma.InputJsonObject,
	comparisons: unknown,
	payloads: ReturnType<typeof payload>[],
	overallStatus: string,
	cappedByBytes: boolean,
) {
	const receipts = ledger.streams;
	check(
		Array.isArray(receipts) &&
			Array.isArray(comparisons) &&
			receipts.length === payloads.length &&
			comparisons.length === payloads.length,
	);
	if (payloads.length === 0) {
		check(ledger.totalEmitted === undefined);
		check(
			(overallStatus === "NOT_SUPPORTED_BUILD" &&
				ledger.reason === "UNSUPPORTED_BUILD") ||
				(overallStatus === "NOT_APPLICABLE" &&
					typeof ledger.reason === "string" &&
					[
						"NO_SIGNAL_SCAN",
						"INSUFFICIENT_SHADOW_CAPACITY",
						"REMEDIATION",
						"STRUCTURE_ONLY",
						"TARGETED",
						"NO_ELIGIBLE_TRACKS",
					].includes(ledger.reason)),
		);
		return;
	}
	check(ledger.reason === undefined);
	let aggregate: FileQcShadowStatus = "COMPLETE";
	let dropped = false;
	let totalEmitted = 0;
	for (const [index, row] of payloads.entries()) {
		// Both ledgers are emitted in canonical (detector, streamIndex) order.
		const receipt: unknown = receipts[index];
		const comparison: unknown = comparisons[index];
		check(isRecord(receipt) && isRecord(comparison));
		for (const item of [receipt, comparison])
			check(
				item.detector === row.detector && item.streamIndex === row.streamIndex,
			);
		const {
			status,
			observedCount,
			parser_dropped: omitted,
			init,
			done,
		} = receipt;
		check(
			typeof omitted === "number" &&
				Number.isInteger(omitted) &&
				omitted >= 0 &&
				observedCount === row.eventCount + omitted &&
				observedCount <= 3200,
		);
		totalEmitted += observedCount;
		if (omitted > 0) dropped = true;
		if (status !== "COMPLETE") check(comparison.unevaluableStreams === 1);
		if (status === "INVALID_OR_INCOMPLETE") {
			aggregate = status;
			continue;
		}
		check(
			isRecord(init) &&
				isRecord(done) &&
				init.ver === "1" &&
				done.ver === "1" &&
				init.stream === String(row.streamIndex) &&
				done.stream === init.stream &&
				done.ok === "1" &&
				done.clock_anom === "0" &&
				(row.detector !== "AUDIOQC" || done.nonfinite === "0") &&
				done.emitted === String(observedCount) &&
				typeof done.c_dropped === "string" &&
				/^\d+$/u.test(done.c_dropped),
		);
		const cDropped = Number(done.c_dropped);
		check(
			Number.isSafeInteger(cDropped) &&
				(cDropped === 0 || observedCount === 3200),
		);
		const truncated = omitted > 0 || cDropped > 0;
		check(status === (truncated ? "TRUNCATED_AT_CAP" : "COMPLETE"));
		if (truncated && aggregate === "COMPLETE") aggregate = "TRUNCATED_AT_CAP";
	}
	check(aggregate === overallStatus && dropped === cappedByBytes);
	check(
		ledger.totalEmitted ===
			(aggregate === "INVALID_OR_INCOMPLETE" ? undefined : totalEmitted),
	);
}

/** Recompute every byte count on both sides of persistence. In particular,
 * byteStatsBytes counts its own serialized digits and those of totalStoredBytes. */
export function checkShadowEvidence(input: {
	detectorVersions: unknown;
	overallStatus: string;
	receiptsJson: unknown;
	reconciliationJson: unknown;
	byteStatsJson: unknown;
	payloads: readonly PayloadInput[];
}) {
	const { overallStatus } = input;
	check(statuses.some((value) => value === overallStatus));
	const { data: detectorVersions } = jsonObject(
		input.detectorVersions,
		32 * 1024,
	);
	const { data: receiptsJson, bytes: receiptsBytes } = jsonObject(
		input.receiptsJson,
		32 * 1024,
	);
	const { data: reconciliationJson, bytes: reconciliationBytes } = jsonObject(
		input.reconciliationJson,
		64 * 1024,
	);
	const { data: byteStatsJson, bytes: byteStatsBytes } = jsonObject(
		input.byteStatsJson,
		2048,
	);
	check(input.payloads.length <= MAX_SHADOW_PAYLOADS);
	const keys = new Set<string>();
	let rawPayloadBytes = 0;
	let storedPayloadBytes = 0;
	const payloads = input.payloads
		.map((item) => {
			const row = payload(item);
			const key = `${row.detector}:${row.streamIndex}`;
			check(!keys.has(key));
			keys.add(key);
			rawPayloadBytes += row.rawBytes;
			storedPayloadBytes += row.storedBytes;
			check(storedPayloadBytes <= maxJobBytes);
			return row;
		})
		.sort((a, b) =>
			a.detector === b.detector
				? a.streamIndex - b.streamIndex
				: a.detector < b.detector
					? -1
					: 1,
		);
	const total =
		receiptsBytes + reconciliationBytes + byteStatsBytes + storedPayloadBytes;
	const { cappedByBytes, capReason } = byteStatsJson;
	check(
		total <= maxJobBytes &&
			byteStatsJson.receiptsBytes === receiptsBytes &&
			byteStatsJson.reconciliationBytes === reconciliationBytes &&
			byteStatsJson.byteStatsBytes === byteStatsBytes &&
			byteStatsJson.rawPayloadBytes === rawPayloadBytes &&
			byteStatsJson.storedPayloadBytes === storedPayloadBytes &&
			byteStatsJson.totalStoredBytes === total &&
			((cappedByBytes === false && capReason === null) ||
				(cappedByBytes === true &&
					(capReason === "JOB_BYTE_BUDGET" ||
						capReason === "TRACK_BYTE_BUDGET") &&
					(overallStatus === "TRUNCATED_AT_CAP" ||
						overallStatus === "INVALID_OR_INCOMPLETE"))),
	);
	check(
		(detectorVersions.ffmpegVersion === null ||
			typeof detectorVersions.ffmpegVersion === "string") &&
			detectorVersions.videoqc ===
				(payloads.some((p) => p.detector === "VIDEOQC") ? 1 : null) &&
			detectorVersions.audioqc ===
				(payloads.some((p) => p.detector === "AUDIOQC") ? 1 : null),
	);
	verifyReceipts(
		receiptsJson,
		reconciliationJson.streams,
		payloads,
		overallStatus,
		cappedByBytes,
	);
	const summary = {
		overallStatus,
		receiptsJson,
		reconciliationJson,
		byteStatsJson,
	};
	return {
		run: {
			...summary,
			shadowSchemaVer: 1,
			detectorVersions,
			detectorVersionsDigest: verificationRequestSha256(detectorVersions),
			payloadDigest: verificationRequestSha256({
				...summary,
				payloads: payloads.map(serializedPayload),
			}),
		},
		payloads,
	};
}
