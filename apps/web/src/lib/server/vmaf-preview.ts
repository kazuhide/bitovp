import { bindPassiveRequestUrl } from "@/lib/passive-request";
import "server-only";
import {
	createPerTitleQcKeyMatcher,
	type EncodingPlan,
	enumerateBandingTargets,
	enumerateExistingHlsQcTargets,
	enumerateExistingQcMirrorTargets,
	hasPerTitleDirectoryVariable,
	historicalEncodingPlanSchema,
	hlsQcEvidenceOf,
	isPerTitleRendition,
	matchesHlsQcInitKey,
	perTitleVariantFromPath,
	qcMirrorOutputCollisions,
	retainedHlsQcKey,
	sharedAzureContainers,
	vmafSourceFor,
} from "@bitovp/core";
import { z } from "zod";
import type { VmafResultDetail } from "@/app/qc/vmaf-shared";
import { hasBanding } from "@/lib/qc-kind";
import type { ObjectPreviewTarget as Target } from "./object-preview";

type PreviewJob = {
	id?: string;
	mode: string;
	params: unknown;
	encodingJob?: { plan: unknown } | null;
	/** Report-time availability only. Each GET rechecks the actual credential. */
	currentAzureAccounts?: ReadonlyMap<string, string>;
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
const unavailable = (
	unavailableReason: Unavailable["unavailableReason"],
): Unavailable => ({ unavailableReason });

function previewOutput(
	job: PreviewJob,
	plan: EncodingPlan,
	key: string | undefined,
) {
	const matches = plan.outputs.filter((output) => output.key === key);
	const output = matches[0];
	if (matches.length !== 1 || !output) return;
	if (output.kind === "AZURE") {
		if (
			!output.expectedAccountName &&
			sharedAzureContainers(plan).has(output.container)
		)
			return;
		if (
			output.expectedAccountName &&
			job.currentAzureAccounts &&
			job.currentAzureAccounts.get(output.credentialId) !==
				output.expectedAccountName
		)
			return;
	}
	return output;
}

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
	const plan = historicalEncodingPlanSchema.safeParse(job.encodingJob?.plan);
	const ref = z
		.object({
			renditionKey: z.string(),
			perTitleVariant: z.string().optional(),
		})
		.safeParse(result.renditionRef);
	if (
		!plan.success ||
		!ref.success ||
		qcMirrorOutputCollisions(plan.data).length > 0
	)
		return unavailable("UNSUPPORTED_SOURCE");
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
		const output = previewOutput(job, plan.data, target?.distorted.outputKey);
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
			...(output.kind === "AZURE" && {
				expectedAccountName: output.expectedAccountName,
			}),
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
	const output = previewOutput(job, plan.data, target?.distorted.outputKey);
	if (!target || !output) return unavailable("UNSUPPORTED_SOURCE");
	const source = vmafSourceFor(output);
	const actual = provenance.data.distorted;
	if (!source.streamable || source.bucket !== actual.bucket)
		return unavailable("UNSUPPORTED_SOURCE");
	const template = target.distorted.path;
	const variant = ref.data.perTitleVariant;
	const perTitle = plan.data.renditions.some(
		(r) => r.key === target.renditionKey && isPerTitleRendition(r),
	);
	if (perTitle) {
		if (
			createPerTitleQcKeyMatcher(target.distorted.matchPath ?? template)(
				actual.key,
			) !== "MATCH"
		)
			return unavailable("UNSUPPORTED_SOURCE");
		const expected = perTitleVariantFromPath(actual.key, template);
		// Before multi-directory identities, captured rows stored only the first
		// variable component. Legacy literal mirrors had no variant at all. Keep
		// playback of these pinned historical objects after validating the full key.
		const legacy = hasPerTitleDirectoryVariable(template)
			? expected?.split("/")[0]
			: undefined;
		if (variant !== expected && variant !== legacy)
			return unavailable("UNSUPPORTED_SOURCE");
	} else if (template !== actual.key || variant !== undefined)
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
		...(output.kind === "AZURE" && {
			expectedAccountName: output.expectedAccountName,
		}),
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
