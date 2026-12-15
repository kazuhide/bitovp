import type { CompiledOperation } from "./compiler";
import { AUDIO_CODECS, type EncodingPlan } from "./schema";
import type { PlanIssue } from "./validate";

type Nielsen = NonNullable<EncodingPlan["nielsen"]>;

/** An unmodified audio copy has no decoded PCM for watermark detection. */
export function hasDecodedAudio(codec: string): boolean {
	return codec !== "AUDIO_PASSTHROUGH" && AUDIO_CODECS.has(codec);
}

export function checkNielsenAudio(
	plan: Pick<EncodingPlan, "nielsen" | "renditions">,
): PlanIssue[] {
	if (!plan.nielsen || plan.renditions.some((r) => hasDecodedAudio(r.codec)))
		return [];
	return [
		{
			code: "PLAN_NIELSEN_NEEDS_AUDIO",
			level: "error",
			path: "nielsen",
			message:
				"Nielsen PCM-to-ID3 tagging requires an encoded audio rendition. Audio passthrough does not decode the watermark.",
		},
	];
}

export function nielsenOperation(
	encodingStep: string,
	settings: Nielsen,
): CompiledOperation {
	return {
		step: `nielsen:${encodingStep}`,
		kind: "CREATE_NIELSEN_WATERMARK",
		payload: { ...settings },
		refs: { encodingId: encodingStep },
	};
}
