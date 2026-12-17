import {
	getVodInputTimelineTrack,
	type VodInputTimelineDocument,
	type VodInputTimelinePlacedClip,
	type VodInputTimelineSource,
	type VodInputTimelineSourceFacts,
} from "@bitovp/core/vod-input-timeline";
import { z } from "zod";
import {
	MediaOperationError,
	runMediaProcess,
} from "../library-editing/process";
import {
	VOD_INPUT_PREVIEW_MAX_SOURCE_PIXELS,
	type VodInputMediaDependencies,
	vodInputPreviewReadArgs,
} from "./media-profile";
import { createVodRangeBridge } from "./range-bridge";

const frameProbe = z.object({
	streams: z.tuple([
		z.object({
			index: z.int().nonnegative(),
			codec_type: z.literal("video"),
			time_base: z.string().regex(/^[1-9]\d{0,9}\/[1-9]\d{0,9}$/),
			start_pts: z.int(),
		}),
	]),
	format: z.object({ start_time: z.string().regex(/^-?\d{1,10}\.\d{6}$/) }),
	frames: z.array(z.object({ stream_index: z.int(), pts: z.int() })).optional(),
});
function unsupported(): never {
	throw new MediaOperationError("TIMELINE_CLOUD_UNSUPPORTED");
}

// Absolute end times matter: ffprobe may seek back to an earlier keyframe.
function readIntervals(clips: VodInputTimelinePlacedClip[], originUs: bigint) {
	const windows: { start: number; end: number }[] = [];
	for (const start of clips.map((clip) => clip.inMs).sort((a, b) => a - b)) {
		const last = windows.at(-1);
		if (last && start <= last.end) last.end = start + 1000;
		else windows.push({ start, end: start + 1000 });
	}
	const time = (ms: number) => `${String(originUs + BigInt(ms) * 1000n)}us`;
	return windows
		.map(({ start, end }) => `${time(start)}%${time(end)}`)
		.join(",");
}

function coverage(
	raw: string,
	streamIndex: number,
	clips: VodInputTimelinePlacedClip[],
) {
	const {
		streams: [stream],
		frames,
		format,
	} = frameProbe.parse(JSON.parse(raw));
	if (stream.index !== streamIndex) return unsupported();
	const [num, den] = stream.time_base.split("/").map(BigInt);
	if (!num || !den) return unsupported();
	const origin = BigInt(stream.start_pts);
	const originUs = BigInt(format.start_time.replace(".", ""));
	// A delayed video track makes stream-relative and input-relative trims
	// ambiguous. Allow only the half-microsecond rounding of format.start_time.
	const delta = (origin * num * 1_000_000n - originUs * den) * 2n;
	if (delta < -den || delta > den) return unsupported();
	const times = (frames ?? []).map((frame) => {
		if (frame.stream_index !== streamIndex) return unsupported();
		return (BigInt(frame.pts) - origin) * num * 1000n;
	});
	// Compare exact ticks. Rounded decimal timestamps can move a frame
	// across either side of a half-open trim.
	const covered = clips.every((clip) => {
		const start = BigInt(clip.inMs) * den,
			end = BigInt(clip.outMs) * den;
		return times.some((time) => time >= start && time < end);
	});
	return { originUs, covered };
}

/** Confirm each real V1 trim contains a decoded frame before creating any cloud media. */
export async function verifyCloudVideoFrames(
	input: VodInputMediaDependencies & {
		document: VodInputTimelineDocument;
		sources: readonly VodInputTimelineSource[];
		facts: readonly VodInputTimelineSourceFacts[];
	},
) {
	const bySource = new Map<string, VodInputTimelinePlacedClip[]>();
	for (const clip of getVodInputTimelineTrack(input.document, "video")) {
		const clips = bySource.get(clip.sourceKey) ?? [];
		clips.push(clip);
		bySource.set(clip.sourceKey, clips);
	}
	const sources = Array.from(bySource, ([key, clips]) => {
		const source = input.sources.find((ref) => ref.key === key);
		const fact = input.facts.find((item) => item.key === key);
		if (!source || !fact?.video) return unsupported();
		return {
			source,
			identity: fact.identity,
			streamIndex: fact.video.streamIndex,
			clips,
		};
	});
	const { signal } = input;
	signal.throwIfAborted();
	const execute = input.execute ?? runMediaProcess;
	const deadline = Date.now() + Math.min(input.timeoutMs ?? 180_000, 180_000);
	const bridge = await createVodRangeBridge({
		sources,
		browserFor: input.browserFor,
		signal,
		verifyRangeResponse: true,
		maxBytes: 256 * 1024 ** 2,
		maxRequestBytes: 4 * 1024 ** 2,
		maxRequests: 512,
	});
	try {
		for (const { source, streamIndex, clips } of sources) {
			const probe = async (originUs: bigint) => {
				signal.throwIfAborted();
				const remaining = deadline - Date.now();
				if (remaining <= 0) return unsupported();
				const result = await execute(
					input.ffprobePath ?? "ffprobe",
					[
						"-v",
						"error",
						"-cpucount",
						"1",
						"-max_alloc",
						"67108864",
						"-max_pixels",
						String(VOD_INPUT_PREVIEW_MAX_SOURCE_PIXELS),
						"-err_detect",
						"explode",
						...vodInputPreviewReadArgs(bridge.urlFor(source.key)),
						"-select_streams",
						String(streamIndex),
						"-read_intervals",
						readIntervals(clips, originUs),
						"-show_frames",
						"-show_entries",
						"stream=index,codec_type,start_pts,time_base:format=start_time:frame=stream_index,pts",
						"-of",
						"json=compact=1",
					],
					{
						signal,
						timeoutMs: Math.min(remaining, 30_000),
						maxOutputBytes: 2 * 1024 ** 2,
					},
				);
				bridge.throwIfFailed();
				if (result.stderr.trim()) return unsupported();
				return coverage(result.stdout, streamIndex, clips);
			};
			const first = await probe(0n);
			if (first.covered) continue;
			if (!first.originUs) return unsupported();
			// The common zero-origin case needs just one process per source.
			// A nonzero start may put the requested frames outside the first seek.
			const shifted = await probe(first.originUs);
			if (shifted.originUs !== first.originUs || !shifted.covered)
				return unsupported();
		}
	} catch {
		signal.throwIfAborted();
		bridge.throwIfFailed();
		return unsupported();
	} finally {
		await bridge.close();
	}
}
