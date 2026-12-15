import { z } from "zod";
import { isPublicationStagingKey } from "../file-qc/publication-fence";
import type { FileQcReportGate } from "../file-qc/stage-gates";
import type { EncodingPlan } from "./schema";

export const intakeQcSchema = z.strictObject({
	reportId: z.uuid().toLowerCase(),
	// Includes tenant, resolved namespace, key, object version, content,
	// applied profile and algorithm. The server computes and checks it.
	targetDigest: z.string().regex(/^[0-9a-f]{64}$/u),
});

export const intakeQcSourceSchema = z.strictObject({
	credentialId: z.uuid().toLowerCase(),
	kind: z.enum(["S3", "GENERIC_S3"]),
	bucket: z.string().regex(/^[a-zA-Z0-9_$][a-zA-Z0-9_.-]{0,254}$/u),
	objectKey: z
		.string()
		.min(1)
		.max(1024)
		.refine(
			(key) =>
				key.trim() === key &&
				!isPublicationStagingKey(key) &&
				!/[\p{Cc}\p{Cs}\\]/u.test(key) &&
				key
					.split("/")
					.every((part) => part !== "" && part !== "." && part !== "..") &&
				new TextEncoder().encode(key).length <= 1024,
		),
});
export type IntakeQcSource = z.infer<typeof intakeQcSourceSchema>;
export type IntakeQcSelection = z.infer<typeof intakeQcSchema>;
export type IntakeQcLookup =
	| { status: "PASSED"; reportId: string; selection: IntakeQcSelection }
	| {
			status:
				| Exclude<FileQcReportGate, "PASSED">
				| "NOT_FOUND"
				| "CHANGED"
				| "GATEWAY_UNAVAILABLE"
				| "UNSUPPORTED"
				| "UNAVAILABLE";
			reportId?: string;
	  };

/** Only reads through the pinned ingest gateway are covered by this gate. */
export function intakeQcSource(plan: EncodingPlan): IntakeQcSource | null {
	const [input] = plan.inputs;
	const objectKey = plan.ingest[0]?.inputPath.replace(/^\//u, "");
	if (
		plan.inputs.length !== 1 ||
		!input ||
		(input.kind !== "S3" && input.kind !== "GENERIC_S3") ||
		!objectKey ||
		plan.inputTimelinePreparation ||
		// AISA writes analysis from the same encode. It introduces no other input.
		(plan.encodings?.length ?? 0) > 1 ||
		plan.qc?.fileQc ||
		plan.ingest.length > 100 ||
		!plan.ingest.some((i) => i.selectionMode === "VIDEO_RELATIVE") ||
		plan.ingest.some(
			(i) =>
				i.inputKey !== input.key ||
				i.inputPath.replace(/^\//u, "") !== objectKey ||
				!(
					(i.selectionMode === "VIDEO_RELATIVE" && i.position === 0) ||
					i.selectionMode === "AUDIO_RELATIVE"
				),
		) ||
		plan.renditions.some(
			(r) => r.codec === "AUDIO_PASSTHROUGH" || r.burnInSrt,
		) ||
		plan.filters.some((filter) => "inputKey" in filter) ||
		[
			plan.fileStreams,
			plan.captionStreams,
			plan.dolbyStreams,
			plan.hdr10PlusStreams,
			plan.trimmingStreams,
			plan.concatenationStreams,
			plan.audioMixStreams,
			plan.supplements,
		].some((items) => items?.length)
	)
		return null;
	return (
		intakeQcSourceSchema.safeParse({
			credentialId: input.credentialId,
			kind: input.kind,
			bucket: input.bucket,
			objectKey,
		}).data ?? null
	);
}
