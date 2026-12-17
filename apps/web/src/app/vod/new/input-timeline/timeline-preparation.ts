import {
	normalizeVodInputTimelineDocument,
	type VodInputPreviewTask,
	type VodInputTimelineDocument,
} from "@bitovp/core/vod-input-timeline";
import type { WizardInputFile, WizardState } from "../build-plan";
import type { ImageOutputLocation } from "./image-placement-dialog";

export type TimelinePreparation = { key: string; task: VodInputPreviewTask };
export type TimelinePreparationSettings = {
	encoderVersion: string;
	outputKind: WizardState["output"]["kind"];
	cloudSupported: boolean;
};

/** Changing source addressing, edits, or the output invalidates the editor receipt immediately. */
export function timelinePreparationKey(
	document: VodInputTimelineDocument,
	sources: WizardInputFile[],
	output: ImageOutputLocation,
	probeId?: string | null,
	settings?: TimelinePreparationSettings,
) {
	return JSON.stringify({
		document: normalizeVodInputTimelineDocument(document),
		probeId,
		settings,
		sources: sources
			.filter((file) => file.purpose !== "FILTER_IMAGE")
			.map(({ key, kind, credentialId, bucket, path }) => ({
				key,
				kind,
				credentialId,
				bucket,
				path,
			})),
		output: {
			credentialId: output.credentialId,
			bucket: output.bucket,
			prefix: output.prefix,
		},
	});
}
