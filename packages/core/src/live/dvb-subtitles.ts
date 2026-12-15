import { type CompiledOperation, relativeSegmentPath } from "../plan/compiler";
import { manifestMediaReachable } from "../plan/manifest-reference-validation";
import type { PlanIssue } from "../plan/validate";
import { liveEncoderSupports2295 } from "./encoder-version";
import {
	type LiveChannelPlan,
	type LiveManifestPlan,
	liveIngestInputPath,
	liveInputSelectionMode,
} from "./schema";

type Source = Pick<LiveChannelPlan, "dvbSubtitles">;
export type LiveDvbTrack = NonNullable<Source["dvbSubtitles"]>[number];
function publishesDvbTrack(
	track: LiveDvbTrack,
	manifest: Pick<LiveManifestPlan, "kind" | "drmKind">,
) {
	if (manifest.drmKind) return false;
	if (manifest.kind === "DASH") return true;
	// HLS accepts WebVTT as text and IMSC in ISO BMFF fragments.
	return track.inputFormat === "TTML"
		? track.packaging !== "CHUNKED_TEXT"
		: track.packaging === "CHUNKED_TEXT";
}

export function dvbTracksForManifest(
	plan: Source,
	manifest: Pick<LiveManifestPlan, "kind" | "drmKind">,
) {
	return (plan.dvbSubtitles ?? []).filter((track) =>
		publishesDvbTrack(track, manifest),
	);
}
export const dvbUri = (track: LiveDvbTrack) => `subtitles_${track.key}.m3u8`;
export const dvbSegmentNaming = (track: LiveDvbTrack) =>
	track.packaging !== "CHUNKED_TEXT"
		? "segment_%number%.m4s"
		: track.inputFormat === "TTML"
			? "segment_%number%.ttml"
			: "segment_%number%.vtt";
export const dvbGroup = (
	manifest: Extract<LiveManifestPlan, { kind: "HLS" }>,
) =>
	manifest.detailed?.additionalMedia?.find((m) => m.type === "VTT")?.groupId ??
	"subtitles";

function absoluteInputSelections(plan: LiveChannelPlan) {
	return plan.ingest.filter(
		({ selectionMode }) =>
			liveInputSelectionMode(selectionMode) === "POSITION_ABSOLUTE",
	);
}

export function liveDvbIssues(plan: LiveChannelPlan): PlanIssue[] {
	if (!plan.dvbSubtitles?.length) return [];
	const issues: PlanIssue[] = [];
	if (plan.dvbSubtitles.some((track) => track.inputFormat === "TTML")) {
		const supported = liveEncoderSupports2295(plan.bitmovin.encoderVersion);
		if (supported !== true)
			issues.push({
				code: "LIVE_DVB_SUBTITLE_INVALID",
				level: supported === false ? "error" : "warning",
				path: "bitmovin.encoderVersion",
				message:
					supported === false
						? "DVB TTML to IMSC requires Live encoder 2.295.0 or newer."
						: "DVB TTML to IMSC requires Live encoder 2.295.0 or newer. Pin a version to confirm compatibility.",
			});
	}
	const keys = new Set<string>();
	const positions = new Set(
		absoluteInputSelections(plan).map((i) =>
			JSON.stringify([i.inputPath, i.position]),
		),
	);
	const detail = (path: string, message: string) =>
		issues.push({
			code: "LIVE_DVB_SUBTITLE_INVALID",
			level: "error",
			path,
			message,
		});
	const names = new Map<string, Set<string>>();
	for (const manifest of plan.liveManifests)
		if (manifest.kind === "HLS" && !manifest.drmKind)
			names.set(
				manifest.key,
				new Set(
					(manifest.detailed?.additionalMedia ?? []).flatMap((media) =>
						media.type === "VTT" ? [media.name] : [],
					),
				),
			);
	for (const [i, track] of (plan.dvbSubtitles ?? []).entries()) {
		const path = `dvbSubtitles[${i}]`;
		if (keys.has(track.key))
			detail(`${path}.key`, "Choose a distinct subtitle track key");
		keys.add(track.key);
		const position = JSON.stringify([track.inputPath, track.position]);
		if (positions.has(position))
			detail(
				`${path}.position`,
				"This absolute stream position already supplies another track",
			);
		positions.add(position);
		if (["RTMP", "REDUNDANT_RTMP"].includes(plan.liveInput.kind))
			detail(
				"liveInput.kind",
				"DVB subtitles need a transport-stream feed over SRT, Zixi or HLS",
			);
		if (track.packaging === "CMAF" && track.inputFormat !== "TTML")
			detail(`${path}.inputFormat`, "CMAF subtitles require DVB TTML input");
		const targets = [
			track.destination.outputKey,
			...(plan.deliveryMirrors ?? []).map((m) => m.outputKey),
		];
		if (
			targets.some(
				(key) =>
					!plan.outputs.some(
						(o) =>
							o.key === key &&
							!["MOQ", "LIVE_MEDIA_INGEST", "AKAMAI_MSL"].includes(o.kind),
					),
			)
		)
			detail(`${path}.destination`, "Publish DVB subtitles to file storage");
		const manifests = plan.liveManifests.filter((m) =>
			publishesDvbTrack(track, m),
		);
		if (!manifests.length)
			detail(
				`${path}.packaging`,
				track.inputFormat === "TTML"
					? "Choose a clear DASH manifest for TTML text, or clear HLS or DASH for fMP4 or CMAF IMSC."
					: "Choose a clear DASH manifest for fMP4 WebVTT, or clear HLS or DASH for chunked WebVTT.",
			);
		for (const manifest of manifests) {
			const groupNames = names.get(manifest.key);
			if (groupNames?.has(track.label))
				detail(
					`${path}.label`,
					"Each subtitle track in the HLS group needs a distinct name",
				);
			groupNames?.add(track.label);
			if (
				!manifestMediaReachable(plan, track.destination, manifest.destination)
			)
				detail(
					`${path}.destination`,
					"Every selected manifest must be able to read the subtitle output",
				);
		}
	}
	return issues;
}

export function liveDvbBurnInIssues(plan: LiveChannelPlan): PlanIssue[] {
	const issues: PlanIssue[] = [];
	const positions = new Set(
		absoluteInputSelections(plan).map((source) => source.position),
	);
	const targets = new Set<string>();
	for (const [index, { renditionKey, position }] of (
		plan.dvbBurnIns ?? []
	).entries()) {
		const path = `dvbBurnIns.${index}`;
		const problem = (field: string, message: string) =>
			issues.push({
				code: "LIVE_DVB_BURN_IN_INVALID",
				level: "error",
				path: `${path}.${field}`,
				message,
			});
		if (plan.liveInput.kind !== "ZIXI")
			problem("renditionKey", "DVB subtitle burn-in requires a Zixi input");
		if (
			plan.renditions.find((target) => target.key === renditionKey)?.codec !==
			"H264"
		)
			problem(
				"renditionKey",
				"DVB subtitle burn-in requires an H.264 rendition",
			);
		if (targets.has(renditionKey))
			problem(
				"renditionKey",
				"Choose one subtitle position per video rendition",
			);
		targets.add(renditionKey);
		if (positions.has(position))
			problem(
				"position",
				"Choose a subtitle position different from the audio and video tracks",
			);
	}
	return issues;
}

export function compileDvbBurnIns(plan: LiveChannelPlan) {
	const inputs: CompiledOperation[] = [];
	const attachments = new Map<string, CompiledOperation>();
	const positions = new Set<number>();
	for (const { position, renditionKey } of plan.dvbBurnIns ?? []) {
		const key = `dvb-burn-in-${position}`;
		const inputStreamId = `ingest:${key}`;
		if (!positions.has(position)) {
			positions.add(position);
			inputs.push({
				step: inputStreamId,
				kind: "CREATE_INGEST_INPUT_STREAM",
				payload: {
					inputPath: liveIngestInputPath(plan.liveInput.kind),
					selectionMode: "POSITION_ABSOLUTE",
					position,
				},
				refs: {
					encodingId: "encoding",
					inputId: `live-input:${plan.liveInput.key}`,
				},
			});
		}
		attachments.set(renditionKey, {
			step: `dvb-burn-in:${renditionKey}`,
			kind: "CREATE_ENCODING_SUPPLEMENT",
			payload: {
				supplement: {
					key: renditionKey,
					kind: "BURN_IN_DVBSUB",
					renditionKey,
					ingestKey: key,
				},
			},
			refs: {
				encodingId: "encoding",
				inputStreamId,
				streamId: `stream:${renditionKey}`,
			},
		});
	}
	return { inputs, attachments };
}

export function compileDvbStreams(plan: LiveChannelPlan): CompiledOperation[] {
	const ops: CompiledOperation[] = [];
	for (const track of plan.dvbSubtitles ?? []) {
		const stem = `dvb:${track.key}`;
		const dest = track.destination;
		const mirrors = (plan.deliveryMirrors ?? [])
			.filter((m) => m.outputKey !== dest.outputKey)
			.map((m) => `output:${m.outputKey}`);
		ops.push(
			{
				step: `${stem}:input`,
				kind: "CREATE_DVB_SUBTITLE_INPUT_STREAM",
				payload: {
					selectionMode: "POSITION_ABSOLUTE",
					position: track.position,
					inputPath: track.inputPath,
				},
				refs: {
					encodingId: "encoding",
					inputId: `live-input:${plan.liveInput.key}`,
				},
			},
			{
				step: `${stem}:codec`,
				kind:
					track.inputFormat === "TTML"
						? "CREATE_CODEC_IMSC"
						: "CREATE_CODEC_WEBVTT",
				payload:
					track.inputFormat === "TTML"
						? { styling: { mode: "DROP_STYLING" } }
						: { name: track.label },
				refs: {},
			},
			{
				step: `${stem}:stream`,
				kind: "CREATE_STREAM",
				payload: { name: track.label, mode: "STANDARD" },
				refs: {
					encodingId: "encoding",
					codecConfigId: `${stem}:codec`,
					inputStreamId: `${stem}:input`,
				},
			},
			{
				step: `${stem}:muxing`,
				kind: `CREATE_MUXING_${track.packaging}`,
				payload: {
					segmentLength: track.segmentLength,
					segmentNaming: dvbSegmentNaming(track),
					...(track.packaging !== "CHUNKED_TEXT"
						? { initSegmentName: "init.mp4" }
						: {}),
					outputPath: dest.path,
					...(dest.acl ? { acl: dest.acl } : {}),
				},
				refs: {
					encodingId: "encoding",
					streamId: `${stem}:stream`,
					outputId: `output:${dest.outputKey}`,
					...(mirrors.length ? { mirrorOutputIds: mirrors } : {}),
				},
			},
		);
	}
	return ops;
}

export function compileDvbManifest(
	plan: LiveChannelPlan,
	manifest: LiveManifestPlan,
	ordinary: CompiledOperation[],
): CompiledOperation[] {
	const tracks = dvbTracksForManifest(plan, manifest);
	if (!tracks.length) return ordinary;
	const ops = ordinary.map((op) =>
		manifest.kind === "HLS" && op.kind === "CREATE_HLS_STREAM_INFO"
			? { ...op, payload: { ...op.payload, subtitles: dvbGroup(manifest) } }
			: op,
	);
	const manifestId = `manifest:${manifest.key}`,
		periodId = `${manifestId}:period`;
	for (const track of tracks) {
		const prefix = `dvb:${track.key}`,
			muxingId = `${prefix}:muxing`,
			step = `${manifestId}:${prefix}`;
		const segmentPath = relativeSegmentPath(
			track.destination.path,
			manifest.destination.path,
		);
		if (manifest.kind === "HLS") {
			ops.push({
				step,
				kind: "CREATE_HLS_SUBTITLES_MEDIA",
				payload: {
					name: track.label,
					language: track.language,
					groupId: dvbGroup(manifest),
					uri: dvbUri(track),
					segmentPath,
				},
				refs: {
					manifestId,
					encodingId: "encoding",
					streamId: `${prefix}:stream`,
					muxingId,
				},
			});
		} else {
			const adaptationSetId = `${step}:set`;
			ops.push(
				{
					step: adaptationSetId,
					kind: "CREATE_DASH_ADAPTATION_SET_SUBTITLE",
					payload: { lang: track.language, labels: [{ value: track.label }] },
					refs: { manifestId, periodId },
				},
				{
					step: `${step}:rep`,
					kind: `CREATE_DASH_REPRESENTATION_${track.packaging}`,
					payload: {
						type: manifest.representationType,
						...(track.packaging !== "CHUNKED_TEXT"
							? { mode: "TEMPLATE_REPRESENTATION" }
							: {}),
						segmentPath,
					},
					refs: {
						manifestId,
						periodId,
						adaptationSetId,
						encodingId: "encoding",
						muxingId,
					},
				},
			);
		}
	}
	return ops;
}
