import { z } from "zod";
import type { LiveWizardState } from "@/app/live/new/build-live-plan";
import { liveMirrorEntries } from "@/app/live/new/live-output-model";
import { canonicalJson, synchronousSha256 } from "./creation-submission-digest";
import { draftKeepsText } from "./wizard-file-names";

const safe = z.string().max(2048).refine(draftKeepsText);
const key = safe.min(1);
const location = z.object({
	kind: z.enum([
		"S3",
		"GENERIC_S3",
		"AZURE",
		"GCS",
		"GCS_SERVICE_ACCOUNT",
		"AKAMAI_MSL",
		"SFTP",
		"AKAMAI_NETSTORAGE",
		"LIVE_MEDIA_INGEST",
		"MOQ",
	]),
	credentialId: safe,
	bucket: safe,
	basePath: safe,
	name: safe,
	publicRead: z.boolean(),
	explicitPrivateAcl: z.boolean().optional(),
	mslStreamFormat: z.enum(["DASH", "HLS", "CMAF"]).optional(),
	mslVersion: z.enum(["MSL4", "MSL5"]).optional(),
	scte35Passthrough: z.boolean().optional(),
	id3Passthrough: z.boolean().optional(),
});
const row = z
	.strictObject({
		key,
		output: location.strict(),
		intent: z.enum(["PRIVATE", "INHERIT", "REVIEW", "EXTERNAL"]),
		confirmedFor: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
	})
	.refine(({ output, intent, confirmedFor }) =>
		intent === "REVIEW"
			? !confirmedFor
			: (intent === "EXTERNAL") === (output.kind !== "S3"),
	);
function reviewedDestination(
	key: string,
	o: z.infer<typeof location>,
	intent: string,
) {
	return synchronousSha256(
		canonicalJson([key, o.kind, o.credentialId, o.bucket, o.basePath, intent]),
	);
}
const snapshot = z
	.strictObject({
		firstKey: key.nullable(),
		order: z.array(key).max(101),
		rows: z.array(row).max(101),
	})
	.refine(({ order, rows, firstKey }) => {
		const keys = new Set(rows.map((r) => r.key));
		return (
			(firstKey === null || firstKey === order[0]) &&
			!keys.has("origin") &&
			keys.size === rows.length &&
			order.length === rows.length &&
			new Set(order).size === order.length &&
			order.every((k) => keys.has(k))
		);
	});
const invalid = { invalid: true } as const;
function validSnapshot(value: unknown) {
	const parsed = snapshot.safeParse(value);
	return parsed.success ? parsed.data : invalid;
}
function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One ordered snapshot. Re-projection by the debounce must never infer new
 * intent from an already projected (or damaged) row. */
export function projectLiveMirrors(
	source: Record<string, unknown>,
	legacy = false,
) {
	if (!legacy && source.mirrorSet !== undefined)
		return validSnapshot(source.mirrorSet);
	if (
		source.invalidMirrorDraft ||
		source.mirror === null ||
		source.additionalMirrors === null
	)
		return invalid;
	const firstKey =
		source.mirror == null ? null : (source.mirrorKey ?? "mirror-1");
	const additional = source.additionalMirrors ?? [];
	if (!Array.isArray(additional) || additional.length > 100) return invalid;
	const entries = [
		...(firstKey === null ? [] : [{ key: firstKey, output: source.mirror }]),
		...additional,
	];
	const rows = [];
	for (const entry of entries) {
		if (
			!record(entry) ||
			typeof entry.key !== "string" ||
			!record(entry.output)
		)
			return invalid;
		const raw = entry.output;
		const output = location.safeParse(raw);
		if (!output.success) return invalid;
		const review = legacy
			? output.data.kind === "S3"
			: raw.mirrorReview === "required";
		if (output.data.kind !== "S3") delete output.data.explicitPrivateAcl;
		const intent = review
			? "REVIEW"
			: output.data.kind !== "S3"
				? "EXTERNAL"
				: raw.privateS3Mirror === true
					? "PRIVATE"
					: "INHERIT";
		rows.push({
			key: entry.key,
			output: output.data,
			intent,
			...(!legacy &&
				raw.mirrorReview === "confirmed" && {
					confirmedFor: reviewedDestination(entry.key, output.data, intent),
				}),
		});
	}
	return validSnapshot({ firstKey, order: rows.map((r) => r.key), rows });
}

type Output = LiveWizardState["output"];
export function sameMirrorDestination(a: Output, b: Output) {
	return (
		a.kind === b.kind &&
		a.credentialId === b.credentialId &&
		a.bucket === b.bucket &&
		a.basePath === b.basePath
	);
}
export function restoreLiveMirrors(
	base: LiveWizardState,
	value: unknown,
): Partial<LiveWizardState> {
	const set = validSnapshot(value);
	const prior = liveMirrorEntries(base);
	const byKey = new Map(prior.map((row) => [row.key, row.output]));
	if ("invalid" in set || byKey.size !== prior.length)
		return { invalidMirrorDraft: true };
	const saved = new Map(set.rows.map((r) => [r.key, r]));
	const additional = [];
	let mirror: Output | undefined;
	for (const key of set.order) {
		const item = saved.get(key);
		if (!item) return { invalidMirrorDraft: true };
		const old = byKey.get(key);
		const matched = old && sameMirrorDestination(old, item.output);
		const review =
			item.intent === "REVIEW" ||
			(item.confirmedFor
				? item.confirmedFor !==
					reviewedDestination(key, item.output, item.intent)
				: old && !matched);
		// Only fields outside the allowlist can come from the matching base.
		const unsaved = matched
			? Object.fromEntries(
					Object.entries(old).filter(
						([field]) => !Object.hasOwn(location.shape, field),
					),
				)
			: {};
		const output: Output = { ...unsaved, ...item.output };
		if (output.kind !== "S3") delete output.explicitPrivateAcl;
		delete output.privateS3Mirror;
		delete output.mirrorReview;
		if (review) output.mirrorReview = "required";
		else {
			if (item.intent === "PRIVATE") output.privateS3Mirror = true;
			if (item.confirmedFor) output.mirrorReview = "confirmed";
		}
		if (key === set.firstKey) mirror = output;
		else additional.push({ key, output });
	}
	return {
		...(mirror && { mirror, mirrorKey: set.firstKey ?? undefined }),
		...(additional.length && { additionalMirrors: additional }),
	};
}
