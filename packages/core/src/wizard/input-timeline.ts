import {
	MAX_VOD_TIMELINE_GAP_MS,
	type VodInputPreviewTask,
	type VodInputTimelineSource,
	type VodInputTimelineV2Document,
	vodInputTimelineDocumentSchema,
} from "../vod-input-timeline/contracts";
import {
	isVodInputTimelineGapSupported,
	normalizeVodInputTimelineDocument,
	resolveVodInputTimeline,
	vodInputTimelineNeedsPreparation,
} from "../vod-input-timeline/model";
import type {
	WizardConcatenationStream,
	WizardIngestTrack,
	WizardState,
	WizardTrimmingStream,
} from "./build-plan";

export class WizardInputTimelineError extends Error {
	constructor(
		public readonly code:
			| "TIMELINE_EMPTY"
			| "TIMELINE_INVALID"
			| "TIMELINE_SOURCE_MISSING"
			| "TIMELINE_GRAPH_CONFLICT"
			| "TIMELINE_VIDEO_MISSING"
			| "TIMELINE_GAP_TOO_LONG",
	) {
		super(code);
		this.name = "WizardInputTimelineError";
	}
}

/** The prepared cloud path replaces the source graph. Only ordinary AV
 * renditions can opt in, without dropping explicit streams or filters. */
export function canPrepareCloudVodInputTimeline(state: WizardState): boolean {
	const sources = state.sources;
	return (
		state.encoderVersion === "3.0.0" &&
		["S3", "GENERIC_S3", "GCS"].includes(state.output.kind) &&
		!state.audioFile &&
		!state.intakeQc &&
		!state.qc?.only &&
		!state.filters?.length &&
		!state.subtitles?.length &&
		!state.supplements?.length &&
		!sources?.encodings?.length &&
		!sources?.tracks?.length &&
		!sources?.trimmingStreams?.length &&
		!sources?.concatenationStreams?.length &&
		!sources?.fileStreams?.length &&
		!sources?.audioMixStreams?.length &&
		!sources?.hdr10PlusStreams?.length &&
		!sources?.captionStreams?.length &&
		!sources?.dolbyStreams?.length &&
		state.videos.length > 0 &&
		state.audios.length > 0 &&
		state.videos.every((row) => (row.codec ?? "H264") === "H264") &&
		state.audios.every((row) => (row.codec ?? "AAC") === "AAC") &&
		[...state.videos, ...state.audios].every(
			(row) =>
				!row.extras?.encodingKey &&
				!row.extras?.filters?.length &&
				!row.extras?.burnInSrt,
		)
	);
}

/** Derive a submission without altering the editor's source document. */
export function applyPreparedVodInputTimeline(
	state: WizardState,
	task: VodInputPreviewTask,
): WizardState {
	if (
		state.sources?.hdr10PlusStreams?.length ||
		state.sources?.captionStreams?.length
	)
		throw new WizardInputTimelineError("TIMELINE_GRAPH_CONFLICT");
	if (
		!["S3", "GENERIC_S3", "GCS"].includes(state.output.kind) ||
		state.output.kind === "SFTP"
	)
		throw new WizardInputTimelineError("TIMELINE_INVALID");
	const prepared = task.result?.preparation;
	if (
		!state.inputTimeline ||
		task.kind !== "TIMELINE_PREPARE" ||
		task.status !== "SUCCEEDED" ||
		!task.result ||
		Object.keys(task.result).length !== 1
	)
		throw new WizardInputTimelineError("TIMELINE_INVALID");
	const normalized = normalizeVodInputTimelineDocument(state.inputTimeline);
	if (task.result.cloudConcatenation) {
		const source = task.result.cloudConcatenation.filler?.source;
		if (
			!canPrepareCloudVodInputTimeline(state) ||
			!vodInputTimelineNeedsPreparation(normalized) ||
			(source &&
				(source.key !== `prepared_${task.id.replaceAll("-", "")}` ||
					source.credentialId !== state.output.credentialId ||
					source.bucket !== state.output.bucket ||
					state.inputFiles.some(
						(file) => file.key === source.key || file.inputKey === source.key,
					)))
		)
			throw new WizardInputTimelineError("TIMELINE_INVALID");
		const inputFiles = [...state.inputFiles];
		if (source)
			inputFiles.push({
				key: source.key,
				inputKey: source.key,
				kind: state.output.kind,
				credentialId: source.credentialId,
				bucket: source.bucket,
				path: source.objectKey,
				...(state.output.region ? { region: state.output.region } : {}),
			});
		return {
			...applyTimelineGraph(
				{ ...state, inputFiles, audioInputFile: undefined },
				{ source },
			),
			inputTimelinePreparation: {
				taskId: task.id,
				requestHash: task.requestHash,
				mode: "CLOUD_CONCATENATION",
			},
		};
	}
	if (!prepared) throw new WizardInputTimelineError("TIMELINE_INVALID");
	if (normalized.durationMs !== prepared.durationMs)
		throw new WizardInputTimelineError("TIMELINE_INVALID");
	const key = prepared.source.key,
		ingestKey = `${key}_av`;
	return {
		...state,
		inputTimeline: undefined,
		inputTimelinePreparation: {
			taskId: task.id,
			requestHash: task.requestHash,
		},
		inputFiles: [
			{
				key,
				inputKey: key,
				kind: state.output.kind,
				credentialId: prepared.source.credentialId,
				bucket: prepared.source.bucket,
				path: prepared.source.objectKey,
				...(state.output.region ? { region: state.output.region } : {}),
			},
			...state.inputFiles,
		],
		audioInputFile: undefined,
		sources: {
			tracks: [
				{ key: ingestKey, inputFile: key, selectionMode: "AUTO", position: 0 },
			],
			keyframes: state.sources?.keyframes,
		},
		videos: state.videos.map((video) => ({
			...video,
			extras: { ...video.extras, source: ingestKey },
		})),
		audios:
			normalized.audioEnabled && normalized.audioClips.length
				? state.audios.map((audio) => ({
						...audio,
						extras: { ...audio.extras, source: ingestKey },
					}))
				: [],
	};
}

/** Derive the native graph from the same independent program the preview resolves. */
export function applyVodInputTimeline(state: WizardState): WizardState {
	return applyTimelineGraph(state);
}

function applyTimelineGraph(
	state: WizardState,
	cloud?: { source: VodInputTimelineSource | undefined },
): WizardState {
	if (!state.inputTimeline) return state;
	// This editor derives a new video sequence and cannot preserve the sidecar's
	// source/frame relationship. Keep the selected HDR10+ source explicit.
	if (
		state.sources?.hdr10PlusStreams?.length ||
		state.sources?.captionStreams?.length
	)
		throw new WizardInputTimelineError("TIMELINE_GRAPH_CONFLICT");
	const parsed = vodInputTimelineDocumentSchema.safeParse(state.inputTimeline);
	if (!parsed.success) throw new WizardInputTimelineError("TIMELINE_INVALID");
	const document = normalizeVodInputTimelineDocument(parsed.data);
	const resolved = resolveVodInputTimeline(document);
	if (
		!document.durationMs ||
		(!document.videoClips.length && !resolved.hasAudio)
	)
		throw new WizardInputTimelineError("TIMELINE_EMPTY");
	if (state.videos.length && !document.videoClips.length)
		throw new WizardInputTimelineError("TIMELINE_VIDEO_MISSING");
	const sources = state.sources ?? {};
	if (
		(sources.encodings?.length ?? 0) > 0 ||
		[...state.videos, ...state.audios].some((row) => row.extras?.encodingKey)
	)
		throw new WizardInputTimelineError("TIMELINE_GRAPH_CONFLICT");
	const prefix = `vt_${document.id.replaceAll("-", "")}_`;
	const owned = [
		...(sources.tracks ?? []),
		...(sources.trimmingStreams ?? []),
		...(sources.concatenationStreams ?? []),
		...(sources.fileStreams ?? []),
		...(sources.dolbyStreams ?? []),
		...(sources.audioMixStreams ?? []),
	];
	if (owned.some((row) => row.key.startsWith(prefix)))
		throw new WizardInputTimelineError("TIMELINE_GRAPH_CONFLICT");
	const { tracks, trims, concats } = deriveTimelineStreams(document, cloud);
	const files = new Map(state.inputFiles.map((file) => [file.key, file]));
	if (tracks.some((track) => !track.inputFile || !files.has(track.inputFile)))
		throw new WizardInputTimelineError("TIMELINE_SOURCE_MISSING");
	const withoutAudio = <T extends { muxedAudioKeys?: string[] }>(
		muxing: T | undefined,
	): T | undefined =>
		muxing ? { ...muxing, muxedAudioKeys: undefined } : undefined;
	return {
		...state,
		inputTimeline: undefined,
		inputTimelinePreparation: undefined,
		sources: {
			...sources,
			tracks: [...(sources.tracks ?? []), ...tracks],
			trimmingStreams: [...(sources.trimmingStreams ?? []), ...trims],
			concatenationStreams: [
				...(sources.concatenationStreams ?? []),
				...concats,
			],
		},
		videos: state.videos.map((video) => ({
			...video,
			extras: { ...video.extras, source: `${prefix}v_sequence` },
			...(!resolved.hasAudio
				? {
						muxing: withoutAudio(video.muxing),
						extraMuxings: video.extraMuxings?.map(
							(muxing) => withoutAudio(muxing) ?? muxing,
						),
					}
				: {}),
		})),
		audios: resolved.hasAudio
			? state.audios.map((audio) => ({
					...audio,
					extras: { ...audio.extras, source: `${prefix}a_sequence` },
				}))
			: [],
	};
}

/** Replay the same native stream derivation during admission. */
export function deriveTimelineStreams(
	document: VodInputTimelineV2Document,
	cloud?: { source: VodInputTimelineSource | undefined },
) {
	const prefix = `vt_${document.id.replaceAll("-", "")}_`;
	const resolved = resolveVodInputTimeline(document);
	const tracks: WizardIngestTrack[] = [];
	const trims: WizardTrimmingStream[] = [];
	const concats: WizardConcatenationStream[] = [];
	for (const [media, segments] of [
		["v", resolved.videoSegments],
		["a", resolved.audioSegments],
	] as const) {
		const original = segments.filter((segment) => segment.kind === "source");
		if (!original.length) continue;
		const real = cloud
			? segments.map((segment) => {
					if (segment.kind === "source") return segment;
					if (!cloud.source)
						throw new WizardInputTimelineError("TIMELINE_INVALID");
					return {
						startMs: segment.startMs,
						durationMs: segment.durationMs,
						inMs: 0,
						sourceKey: cloud.source.key,
					};
				})
			: original;
		if (
			segments.some(
				(segment) =>
					segment.kind === "gap" &&
					!isVodInputTimelineGapSupported(segment, document.durationMs),
			)
		)
			throw new WizardInputTimelineError("TIMELINE_GAP_TOO_LONG");
		const usedKeys = [...new Set(real.map((clip) => clip.sourceKey))];
		usedKeys.forEach((key, index) => {
			tracks.push({
				key: `${prefix}${media}_src_${index}`,
				inputFile: key,
				selectionMode: media === "v" ? "VIDEO_RELATIVE" : "AUDIO_RELATIVE",
				position: 0,
			});
		});
		real.forEach((clip, index) => {
			trims.push({
				key: `${prefix}${media}_clip_${index}`,
				kind: "TIME_BASED",
				sourceKey: `${prefix}${media}_src_${usedKeys.indexOf(clip.sourceKey)}`,
				offset: clip.inMs / 1000,
				duration: clip.durationMs / 1000,
			});
		});
		concats.push({
			key: `${prefix}${media}_sequence`,
			sources: real.map((clip, index) => {
				const previous = real[index - 1];
				const gapBefore =
					clip.startMs -
					(previous ? previous.startMs + previous.durationMs : 0);
				const next = real[index + 1];
				const before = previous
					? Math.min(gapBefore, MAX_VOD_TIMELINE_GAP_MS)
					: gapBefore;
				const after = next
					? Math.max(
							0,
							next.startMs -
								clip.startMs -
								clip.durationMs -
								MAX_VOD_TIMELINE_GAP_MS,
						)
					: document.durationMs - clip.startMs - clip.durationMs;
				if (
					before < 0 ||
					after < 0 ||
					before > MAX_VOD_TIMELINE_GAP_MS ||
					after > MAX_VOD_TIMELINE_GAP_MS
				)
					throw new WizardInputTimelineError("TIMELINE_GAP_TOO_LONG");
				return {
					sourceKey: `${prefix}${media}_clip_${index}`,
					position: index,
					isMain: clip === original[0],
					aspectMode: "PAD" as const,
					...(before > 0
						? {
								paddingBefore: {
									duration: before / 1000,
									unit: "SECONDS" as const,
								},
							}
						: {}),
					...(after > 0
						? {
								paddingAfter: {
									duration: after / 1000,
									unit: "SECONDS" as const,
								},
							}
						: {}),
				};
			}),
		});
	}
	if (
		cloud?.source &&
		!tracks.some((track) => track.inputFile === cloud.source?.key)
	)
		throw new WizardInputTimelineError("TIMELINE_INVALID");
	return { tracks, trims, concats };
}
