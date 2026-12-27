import "server-only";
import {
	hdrMeasurementOf,
	type PublicVmafClock,
	referencePreparationOf,
	type VmafComparisonDecision,
	type VmafRowEvidence,
	vmafRowEvidenceSchema,
} from "@bitovp/core";
import { z } from "zod";

type Row = { provenance?: unknown };
type Report = {
	params?: unknown;
	totalUnits?: number | null;
	results: readonly Row[];
};
type Measurement = VmafRowEvidence & { identity: string | null };
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const source = z.object({
	sha256: digest,
	pinned: z.literal(true),
	identity: z
		.object({
			versionId: z.string().min(1).optional(),
			generation: z.string().min(1).optional(),
			etag: z.string().min(1).optional(),
		})
		.optional(),
});
const dimension = z.number().int().positive().max(65536);
const legacy = z.object({
	reference: z.object({
		width: dimension.optional(),
		height: dimension.optional(),
		fps: z.number().finite().positive().optional(),
	}),
});

/** Private comparison identity never crosses the report boundary. */
export function measurementOf(row: Row): Measurement | null {
	const record = row.provenance as {
		reference?: unknown;
		rowEvidence?: unknown;
		referencePreparation?: unknown;
	} | null;
	const data = vmafRowEvidenceSchema.safeParse(record?.rowEvidence).data;
	if (!data) return null;
	const original = source.safeParse(record?.reference).data;
	const prepared = referencePreparationOf(record);
	const version = original?.identity;
	const key = JSON.stringify([
		original?.sha256,
		version?.versionId,
		version?.generation,
		version?.etag,
	]);
	const identity = !original
		? null
		: record?.referencePreparation === undefined
			? key
			: prepared?.inputSha256 === original.sha256
				? key + "/" + prepared.preparedSha256
				: null;
	return { ...data, identity };
}
export function publicClock(data: Measurement | null): PublicVmafClock | null {
	const t = data?.clock;
	return t
		? {
				fps: t.den / t.num,
				startSeconds: ((t.start - t.origin) * t.num) / t.den,
				frameCount: t.end - t.start,
			}
		: null;
}

function hasEvidenceField({ provenance }: Row) {
	return (
		!!provenance &&
		typeof provenance === "object" &&
		"rowEvidence" in provenance
	);
}

export function measuredRendition<T extends { height?: number | null }>(
	row: Row,
	ref: T,
): T {
	const data = measurementOf(row);
	if (!data && !hasEvidenceField(row)) return ref;
	// The plan height is a target, even when it also appears in a label.
	const measured = { ...ref };
	const height =
		data?.outputHeight ?? hdrMeasurementOf(row.provenance)?.distorted.height;
	if (height) measured.height = height;
	else delete measured.height;
	return measured;
}
export function rowReference(
	job: Report,
	row: Row,
): { width?: number; height?: number; fps?: number } | null {
	const e = measurementOf(row);
	if (e) {
		const clock = publicClock(e);
		return {
			width: e.width,
			height: e.height,
			...(clock ? { fps: clock.fps } : {}),
		};
	}
	const hdr = hdrMeasurementOf(row.provenance);
	const prepared = referencePreparationOf(row.provenance);
	const size = hdr?.reference ?? prepared;
	if (size) return { width: size.width, height: size.height };
	// A filtered projection or incomplete multi-input run is not a singleton.
	if (
		job.totalUnits === 1 &&
		job.results.length === 1 &&
		job.results[0] === row &&
		!hasEvidenceField(row)
	) {
		return legacy.safeParse(job.params).data?.reference ?? null;
	}
	return null;
}
export function commonReference(job: Report) {
	const first = job.results[0];
	if (!first) return null;
	const ref = rowReference(job, first);
	if (!ref) return null;
	const refs = job.results.map((r) => rowReference(job, r));
	if (!refs.every((r) => r && r.width === ref.width && r.height === ref.height))
		return null;
	if (
		refs.every(
			(r) =>
				r &&
				("fps" in r ? r.fps : undefined) ===
					("fps" in ref ? ref.fps : undefined),
		)
	)
		return ref;
	return { width: ref.width, height: ref.height };
}

type Clock = NonNullable<VmafRowEvidence["clock"]>;
function complete(t: Clock) {
	const s = t.runs[0];
	return (
		!!s &&
		t.runs.length === 1 &&
		s.first < t.stride &&
		s.count === Math.ceil((t.end - t.start - s.first) / t.stride)
	);
}
export function pairDecision(
	a: Measurement | null,
	b: Measurement | null,
): VmafComparisonDecision {
	const deny = (
		reason: VmafComparisonDecision["reason"],
	): VmafComparisonDecision => ({ sync: false, rank: false, reason });
	if (!a?.identity || !b?.identity || !a.clock || !b.clock)
		return deny("UNKNOWN");
	if (a.identity !== b.identity) return deny("SOURCE");
	const t = a.clock,
		u = b.clock;
	if (
		BigInt(t.num) * BigInt(u.den) !== BigInt(u.num) * BigInt(t.den) ||
		t.start - t.origin !== u.start - u.origin ||
		t.end - t.start !== u.end - u.start
	)
		return deny("INTERVAL");
	if (
		!a.color ||
		a.color !== b.color ||
		!a.scoringVersion ||
		a.scoringVersion !== b.scoringVersion ||
		a.width !== b.width ||
		a.height !== b.height ||
		a.model !== b.model
	)
		return { sync: true, rank: false, reason: "SCORING" };
	if (
		!complete(t) ||
		!complete(u) ||
		t.stride !== u.stride ||
		t.runs[0]?.first !== u.runs[0]?.first
	)
		return { sync: true, rank: false, reason: "SAMPLES" };
	return { sync: true, rank: true, reason: "MATCH" };
}

/** Check the persisted positions while the chart already scans the full blob.
 * A stale record can still be graphed, but cannot authorize a seek or rank. */
export function sampleCheck(measurement: Measurement | null) {
	const t = measurement?.clock;
	let row = 0,
		offset = 0,
		matches = true;
	return {
		observe(frameNum: number) {
			const run = t?.runs[row];
			if (!t || !run || run.first + offset * t.stride !== frameNum) {
				matches = false;
				return;
			}
			if (++offset === run.count) {
				row++;
				offset = 0;
			}
		},
		valid: () => !!t && matches && row === t.runs.length,
	};
}
