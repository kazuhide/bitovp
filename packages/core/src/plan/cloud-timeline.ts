import type {
	VodInputTimelineDocument,
	VodInputTimelineSource,
} from "../vod-input-timeline/contracts";
import {
	normalizeVodInputTimelineDocument,
	vodInputTimelineNeedsPreparation,
} from "../vod-input-timeline/model";
import { deriveTimelineStreams } from "../wizard/input-timeline";
import type { EncodingPlan } from "./schema";

/** Synchronous shape check for plan preview. Source authorization and the
 * exact edit are checked separately against the stored preparation. */
export function isCloudTimelinePlan(plan: EncodingPlan): boolean {
	if (
		plan.inputTimelinePreparation?.mode !== "CLOUD_CONCATENATION" ||
		plan.bitmovin.encoderVersion !== "3.0.0" ||
		plan.encodings?.length ||
		plan.intakeQc ||
		plan.filters.length ||
		plan.supplements?.length ||
		plan.fileStreams.length ||
		plan.captionStreams.length ||
		plan.dolbyStreams.length ||
		plan.hdr10PlusStreams.length ||
		plan.audioMixStreams.length ||
		plan.concatenationStreams.length !== 2
	)
		return false;
	const [video, audio] = plan.concatenationStreams;
	if (
		!video ||
		!audio ||
		video.key === audio.key ||
		!plan.renditions.some((r) => r.codec === "H264") ||
		!plan.renditions.some((r) => r.codec === "AAC") ||
		plan.renditions.some(
			(r) =>
				r.encodingKey ||
				r.filters?.length ||
				r.burnInSrt ||
				(r.codec === "H264"
					? r.ingestKey !== video.key
					: r.codec !== "AAC" || r.ingestKey !== audio.key),
		)
	)
		return false;

	const leaves = new Map(plan.ingest.map((row) => [row.key, row]));
	const trims = new Map(plan.trimmingStreams.map((row) => [row.key, row]));
	const usedLeaves = new Set<string>();
	const usedTrims = new Set<string>();
	let durationMs = 0;
	for (const sequence of [video, audio]) {
		if (
			sequence.encodingKey ||
			sequence.sources.filter((part) => part.isMain).length !== 1
		)
			return false;
		let timeMs = 0;
		for (const [i, part] of sequence.sources.entries()) {
			const trim = trims.get(part.sourceKey);
			if (
				part.paddingAfter ||
				part.paddingBefore ||
				part.position !== i ||
				part.aspectMode !== "PAD" ||
				trim?.kind !== "TIME_BASED" ||
				trim.encodingKey ||
				!trim.duration ||
				trim.offset === undefined ||
				usedTrims.has(trim.key)
			)
				return false;
			const leaf = leaves.get(trim.sourceKey);
			if (
				leaf?.position !== 0 ||
				leaf.encodingKey ||
				leaf.selectionMode !==
					(sequence === video ? "VIDEO_RELATIVE" : "AUDIO_RELATIVE")
			)
				return false;
			usedTrims.add(trim.key);
			usedLeaves.add(leaf.key);
			timeMs += Math.round(trim.duration * 1000);
		}
		if (sequence === video) durationMs = timeMs;
		else if (timeMs !== durationMs) return false;
	}
	return (
		durationMs > 0 &&
		usedTrims.size === plan.trimmingStreams.length &&
		usedLeaves.size === plan.ingest.length
	);
}

/** Rebuild the native graph from the server-owned document. Input declarations
 * may group multiple objects by bucket, so compare the resolved locators. */
export function matchesCloudTimelinePlan(
	plan: EncodingPlan,
	document: VodInputTimelineDocument,
	sources: readonly VodInputTimelineSource[],
	filler?: VodInputTimelineSource,
): boolean {
	if (!isCloudTimelinePlan(plan) || !vodInputTimelineNeedsPreparation(document))
		return false;
	const files = new Map(sources.map((source) => [source.key, source]));
	if (files.size !== sources.length || (filler && files.has(filler.key)))
		return false;
	if (filler) files.set(filler.key, filler);
	let expected: ReturnType<typeof deriveTimelineStreams>;
	try {
		expected = deriveTimelineStreams(
			normalizeVodInputTimelineDocument(document),
			{ source: filler },
		);
	} catch {
		return false;
	}
	const inputs = new Map(plan.inputs.map((input) => [input.key, input]));
	if (
		inputs.size !== plan.inputs.length ||
		expected.tracks.length !== plan.ingest.length ||
		expected.trims.length !== plan.trimmingStreams.length ||
		expected.concats.length !== plan.concatenationStreams.length
	)
		return false;
	return (
		expected.tracks.every((track, i) => {
			const actual = plan.ingest[i];
			const file = track.inputFile && files.get(track.inputFile);
			const input = actual && inputs.get(actual.inputKey);
			return (
				!!file &&
				!!input &&
				(input.kind === "S3" ||
					input.kind === "GENERIC_S3" ||
					input.kind === "GCS" ||
					input.kind === "GCS_SERVICE_ACCOUNT" ||
					input.kind === "AZURE") &&
				actual?.key === track.key &&
				actual.selectionMode === track.selectionMode &&
				actual.inputPath === file.objectKey &&
				input.credentialId === file.credentialId &&
				(input.kind === "AZURE" ? input.container : input.bucket) ===
					file.bucket
			);
		}) &&
		expected.trims.every((trim, i) => {
			const actual = plan.trimmingStreams[i];
			return (
				actual?.kind === "TIME_BASED" &&
				trim.kind === "TIME_BASED" &&
				actual.key === trim.key &&
				actual.sourceKey === trim.sourceKey &&
				actual.offset === trim.offset &&
				actual.duration === trim.duration
			);
		}) &&
		expected.concats.every((concat, i) => {
			const actual = plan.concatenationStreams[i];
			return (
				actual?.key === concat.key &&
				actual.sources.length === concat.sources.length &&
				concat.sources.every((part, index) => {
					const row = actual.sources[index];
					return (
						row?.sourceKey === part.sourceKey && row.isMain === part.isMain
					);
				})
			);
		})
	);
}
