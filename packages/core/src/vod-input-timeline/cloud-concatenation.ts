import {
	MAX_VOD_INPUT_PREPARATION_DURATION_MS,
	type VodInputCloudConcatenation,
	type VodInputTimelineDocument,
	type VodInputTimelineSourceFacts,
	vodInputTimelineDocumentSchema,
} from "./contracts";
import {
	resolveVodInputTimeline,
	type VodInputTimelineSegment,
	validateVodInputTimeline,
	vodInputTimelineFrameCount,
	vodInputTimelineHasSubframeVideo,
	vodInputTimelineNeedsPreparation,
} from "./model";

const fillerProfile = {
	width: 640,
	height: 360,
	frameRate: { num: 24, den: 1 },
};
type CloudTimelineRequirements = typeof fillerProfile & {
	fillerDurationMs: number;
};

function isSdr(video: NonNullable<VodInputTimelineSourceFacts["video"]>) {
	return (
		video.pixelFormat === "yuv420p" &&
		[video.colorSpace, video.colorTransfer, video.colorPrimaries].every(
			(value) => value === undefined || value === "bt709",
		)
	);
}
function isStereo(audio: NonNullable<VodInputTimelineSourceFacts["audio"]>) {
	return audio.sampleRate === 48000 && audio.channels === 2;
}

/** The first frame with a timestamp at or after in must precede out.
 * A rounded boundary can advance at a half-frame without containing any sample. */
function containsVideoTimestamp(
	inMs: number,
	durationMs: number,
	rate: { num: number; den: number },
) {
	const nextFrame = (ms: number) =>
		Math.ceil((ms * rate.num) / (1000 * rate.den));
	return nextFrame(inMs) < nextFrame(inMs + durationMs);
}

function trimEnd(part: VodInputTimelineSegment | undefined) {
	if (!part) return 0;
	return part.kind === "gap" ? part.durationMs : part.inMs + part.durationMs;
}

/** Encoder 3.0.0 may validate a trim against the OTHER input at its ordinal
 * position. Keep the original cuts, but require both selected streams there
 * to cover both trim ends. A container duration cannot establish this. */
export function getCloudTimelineRequirements(
	document: VodInputTimelineDocument,
	facts: readonly VodInputTimelineSourceFacts[],
): CloudTimelineRequirements | null {
	if (
		!vodInputTimelineDocumentSchema.safeParse(document).success ||
		!vodInputTimelineNeedsPreparation(document) ||
		validateVodInputTimeline(document, facts, { requireVideo: true }).length
	)
		return null;
	const { videoSegments, audioSegments, mainVideoSourceKey, durationMs } =
		resolveVodInputTimeline(document);
	const byKey = new Map(facts.map((fact) => [fact.key, fact]));
	const rate =
		mainVideoSourceKey && byKey.get(mainVideoSourceKey)?.video?.frameRate;
	if (
		byKey.size !== facts.length ||
		!rate ||
		durationMs > MAX_VOD_INPUT_PREPARATION_DURATION_MS ||
		vodInputTimelineHasSubframeVideo(document, rate)
	)
		return null;
	let requiredMs = 0;
	for (
		let index = 0;
		index < Math.max(videoSegments.length, audioSegments.length);
		++index
	) {
		const video = videoSegments[index],
			audio = audioSegments[index];
		const end = Math.max(trimEnd(video), trimEnd(audio));
		if (video?.kind === "gap" || audio?.kind === "gap")
			requiredMs = Math.max(requiredMs, end);
		// A cut representable on the main clock may be shorter than one
		// frame of the actual selected input (including the 24 fps filler).
		if (
			video?.kind === "gap" &&
			vodInputTimelineFrameCount(0, video.durationMs, fillerProfile.frameRate) <
				1
		)
			return null;
		if (video?.kind === "source") {
			const stream = byKey.get(video.sourceKey)?.video;
			if (
				!stream?.durationMs ||
				stream.durationMs < end ||
				!stream.frameRate ||
				vodInputTimelineFrameCount(
					video.inMs,
					video.durationMs,
					stream.frameRate,
				) < 1 ||
				!containsVideoTimestamp(
					video.inMs,
					video.durationMs,
					stream.frameRate,
				) ||
				!isSdr(stream)
			)
				return null;
		}
		if (audio?.kind === "source") {
			const stream = byKey.get(audio.sourceKey)?.audio;
			if (!stream?.durationMs || stream.durationMs < end || !isStereo(stream))
				return null;
		}
	}
	if (requiredMs > MAX_VOD_INPUT_PREPARATION_DURATION_MS) return null;
	return {
		...fillerProfile,
		fillerDurationMs: requiredMs
			? Math.max(12000, Math.ceil(requiredMs / 1000) * 1000)
			: 0,
	};
}

export function matchesCloudTimelineFiller(
	requirements: CloudTimelineRequirements,
	filler: NonNullable<VodInputCloudConcatenation["filler"]>,
): boolean {
	const { durationMs, source, facts } = filler;
	const { video, audio } = facts;
	return (
		durationMs > 0 &&
		durationMs === requirements.fillerDurationMs &&
		source.key === facts.key &&
		facts.identity.size <= 64 * 1024 ** 2 &&
		video?.streamIndex === 0 &&
		video.width === requirements.width &&
		video.height === requirements.height &&
		!!video.frameRate &&
		video.frameRate.num * requirements.frameRate.den ===
			requirements.frameRate.num * video.frameRate.den &&
		!!video.displayAspectRatio &&
		video.displayAspectRatio.num * 9 === video.displayAspectRatio.den * 16 &&
		video.colorSpace === "bt709" &&
		isSdr(video) &&
		!!video.durationMs &&
		video.durationMs >= durationMs &&
		video.durationMs <= durationMs + 43 &&
		facts.durationMs === video.durationMs &&
		audio?.streamIndex === 1 &&
		isStereo(audio) &&
		!!audio.durationMs &&
		audio.durationMs >= durationMs &&
		audio.durationMs <= durationMs + 25
	);
}
