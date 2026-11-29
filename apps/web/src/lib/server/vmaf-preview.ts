import { bindPassiveRequestUrl } from "@/lib/passive-request";
import "server-only";
import {
	encodingPlanSchema,
	enumerateBandingTargets,
	enumerateExistingHlsQcTargets,
	enumerateExistingQcMirrorTargets,
	hlsQcEvidenceOf,
	matchesHlsQcInitKey,
	retainedHlsQcKey,
	vmafSourceFor,
} from "@bitovp/core";
import { z } from "zod";
import type { VmafResultDetail } from "@/app/qc/vmaf-shared";
import { hasBanding } from "@/lib/qc-kind";

type PreviewJob = {
	id?: string;
	mode: string;
	params: unknown;
	encodingJob?: { plan: unknown } | null;
};
type PreviewResult = { id: string; renditionRef: unknown; provenance: unknown };
type Unavailable = Extract<
	NonNullable<VmafResultDetail["preview"]>,
	{ unavailableReason: string }
>;
const recorded = z.object({
	distorted: z
		.object({
			bucket: z.string().min(1),
			key: z.string().min(1),
			pinned: z.literal(true),
			bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
			sha256: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.optional(),
			identity: z
				.object({
					size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
					etag: z.string().min(1).optional(),
					versionId: z.string().min(1).optional(),
					generation: z.string().min(1).optional(),
				})
				.refine((v) =>
					Boolean(
						v.etag || (v.versionId && v.versionId !== "null") || v.generation,
					),
				),
		})
		.refine((v) => v.bytes === v.identity.size),
});
type Target = {
	credentialId: string;
	bucket: string;
	key: string;
	size: number;
	expect: z.infer<typeof recorded>["distorted"]["identity"];
	contentType: string;
};
const unavailable = (
	unavailableReason: Unavailable["unavailableReason"],
): Unavailable => ({ unavailableReason });

/** Bind a recorded measurement to the compiler-selected output, never any other output. */
function resolvePreview(
	job: PreviewJob,
	result: PreviewResult,
	metric: "VMAF" | "BANDING",
): Target | Unavailable {
	if (job.mode === "LIVE") return unavailable("LIVE_CAPTURE_NOT_RETAINED");
	if (job.mode !== "VOD") return unavailable("UNSUPPORTED_SOURCE");
	if (
		metric === "VMAF" &&
		!z
			.object({ reference: z.object({ fps: z.number().finite().positive() }) })
			.safeParse(job.params).success
	)
		return unavailable("MISSING_FPS");
	const provenance = recorded.safeParse(result.provenance);
	if (!provenance.success) return unavailable("MISSING_PROVENANCE");
	const plan = encodingPlanSchema.safeParse(job.encodingJob?.plan);
	const ref = z
		.object({
			renditionKey: z.string(),
			perTitleVariant: z.string().optional(),
		})
		.safeParse(result.renditionRef);
	if (!plan.success || !ref.success) return unavailable("UNSUPPORTED_SOURCE");
	const persistedSource = z
		.object({
			source: z.enum(["QC_MIRROR", "OUTPUT_MP4", "OUTPUT_HLS"]).optional(),
		})
		.safeParse(job.params);
	if (metric === "BANDING" && !persistedSource.success)
		return unavailable("UNSUPPORTED_SOURCE");
	if (persistedSource.data?.source === "OUTPUT_HLS") {
		const evidence = hlsQcEvidenceOf(result.provenance);
		const [target] = enumerateExistingHlsQcTargets(plan.data);
		const output = plan.data.outputs.find(
			(item) => item.key === target?.distorted.outputKey,
		);
		if (
			!evidence ||
			!target ||
			!output ||
			!job.id ||
			ref.data.perTitleVariant !== undefined
		)
			return unavailable("UNSUPPORTED_SOURCE");
		const source = vmafSourceFor(output);
		const actual = provenance.data.distorted;
		if (
			!source.streamable ||
			source.bucket !== actual.bucket ||
			evidence.bucket !== actual.bucket ||
			evidence.vmafJobId !== job.id ||
			evidence.renditionKey !== target.renditionKey ||
			ref.data.renditionKey !== target.renditionKey ||
			evidence.muxingKey !== target.hls.muxingKey ||
			evidence.masterKey !== target.distorted.path ||
			!matchesHlsQcInitKey(target.hls, evidence.objects[2]?.key) ||
			!evidence.mediaKey.startsWith(target.hls.rootPrefix) ||
			!evidence.objects
				.slice(2)
				.every((object) => object.key.startsWith(target.hls.outputPrefix)) ||
			evidence.assembledSha256 !== actual.sha256 ||
			evidence.assembledBytes !== actual.bytes
		)
			return unavailable("UNSUPPORTED_SOURCE");
		let expectedKey: string;
		try {
			expectedKey = retainedHlsQcKey(target, job.id, evidence.assembledSha256);
		} catch {
			return unavailable("UNSUPPORTED_SOURCE");
		}
		if (actual.key !== expectedKey) return unavailable("UNSUPPORTED_SOURCE");
		return {
			credentialId: source.credentialId,
			bucket: source.bucket,
			key: expectedKey,
			size: actual.bytes,
			expect: actual.identity,
			contentType: "video/mp4",
		};
	}
	const primaryBandingMp4 =
		metric === "BANDING" && persistedSource.data?.source === "OUTPUT_MP4";
	const targets =
		metric === "BANDING"
			? enumerateBandingTargets(
					plan.data,
					primaryBandingMp4 ? "EXISTING_MP4" : "QC_MIRROR",
				)
			: enumerateExistingQcMirrorTargets(plan.data);
	const target = targets.find((t) => t.renditionKey === ref.data.renditionKey);
	const output = plan.data.outputs.find(
		(o) => o.key === target?.distorted.outputKey,
	);
	if (!target || !output) return unavailable("UNSUPPORTED_SOURCE");
	const source = vmafSourceFor(output);
	const actual = provenance.data.distorted;
	const template = target.distorted.path.split("/");
	const parts = actual.key.split("/");
	const variants = template.flatMap((p, i) =>
		p.includes("{") ? [parts[i]] : [],
	);
	// Captured results use the first placeholder segment (perTitleVariantFromPath);
	// legacy listing results join all placeholder segments (buildKeyMatcher).
	// The full stored key, output and version remain independently pinned below.
	if (
		!source.streamable ||
		source.bucket !== actual.bucket ||
		template.length !== parts.length ||
		!template.every((p, i) =>
			p.includes("{")
				? Boolean(
						parts[i] &&
							parts[i] !== "." &&
							parts[i] !== ".." &&
							!/[{}\\]/.test(parts[i] ?? ""),
					)
				: p === parts[i],
		) ||
		(variants.length
			? variants[0] !== ref.data.perTitleVariant &&
				variants.join("/") !== ref.data.perTitleVariant
			: ref.data.perTitleVariant !== undefined)
	)
		return unavailable("UNSUPPORTED_SOURCE");
	const contentType =
		primaryBandingMp4 || actual.key.endsWith(".mp4")
			? "video/mp4"
			: actual.key.endsWith(".webm")
				? "video/webm"
				: null;
	if (!contentType) return unavailable("UNSUPPORTED_SOURCE");
	return {
		credentialId: source.credentialId,
		bucket: source.bucket,
		key: actual.key,
		size: actual.bytes,
		expect: actual.identity,
		contentType,
	};
}

export function resolveVmafPreview(job: PreviewJob, result: PreviewResult) {
	return resolvePreview(job, result, "VMAF");
}

/** CAMBI intervals use decoded presentation times, independently of a VMAF reference. */
export function resolveBandingPreview(job: PreviewJob, result: PreviewResult) {
	return hasBanding(job.params)
		? resolvePreview(job, result, "BANDING")
		: unavailable("UNSUPPORTED_SOURCE");
}

export function previewDescriptor(
	id: string,
	job: PreviewJob,
	result: PreviewResult,
	organizationId: string,
): NonNullable<VmafResultDetail["preview"]> {
	const target = resolveVmafPreview({ ...job, id }, result);
	return "unavailableReason" in target
		? target
		: {
				url: bindPassiveRequestUrl(
					`/api/vmaf-jobs/${id}/preview?resultId=${result.id}`,
					organizationId,
				),
			};
}

export function bandingPreviewDescriptor(
	id: string,
	job: PreviewJob,
	result: PreviewResult,
	organizationId: string,
): NonNullable<VmafResultDetail["bandingPreview"]> {
	const target = resolveBandingPreview({ ...job, id }, result);
	return "unavailableReason" in target
		? target
		: {
				url: bindPassiveRequestUrl(
					`/api/vmaf-jobs/${id}/preview?resultId=${result.id}&metric=banding`,
					organizationId,
				),
			};
}

export { serveObjectPreview as serveVmafPreview } from "./object-preview";
