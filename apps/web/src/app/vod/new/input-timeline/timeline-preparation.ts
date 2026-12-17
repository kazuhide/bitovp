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

/** Both modes bind to the edit, source probe and output storage. */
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
			kind: settings?.outputKind,
			credentialId: output.credentialId,
			bucket: output.bucket,
			prefix: output.prefix,
		},
	});
}

/** Only cloud concatenation depends on the downstream encoding graph. */
export function cloudTimelinePreparationKey(
	mediaKey: string,
	settings: TimelinePreparationSettings,
) {
	return JSON.stringify([
		mediaKey,
		settings.encoderVersion,
		settings.cloudSupported,
	]);
}
