import { z } from "zod";
import type { ReviewTrack } from "./review-clock";
import { avDelta } from "./review-measures";
import type { SubtitleCue } from "./subtitle-parser";

const index = z.int().nonnegative();
const timestamp = z.int().nullable().catch(null);
const stream = z.object({ index, startMs: timestamp, durationMs: timestamp });
const probeSchema = z.object({
	video: z.array(stream.extend({ attachedPicture: z.boolean() })).max(512),
	audio: z
		.array(
			stream.extend({
				skipAudioAnalysis: z.boolean(),
				isDolbyE: z.boolean().nullable(),
			}),
		)
		.max(128),
});
const inventory = z.object({
	audio: z
		.array(
			z.object({ track: z.object({ stream: index, isDolbyE: z.boolean() }) }),
		)
		.max(128),
});
const zero = z.literal(0);
const noErrors = z.object({ count: zero });
const fullReceipt = z.object({
	completed: z.literal(true),
	durationMs: z.int().positive(),
	progress: z.object({ ended: z.literal(true) }),
	processErrors: noErrors,
	decodeErrors: noErrors,
	truncated: z.object({
		stderrLines: zero,
		progressLines: zero,
		phaseLines: zero,
		intervals: zero,
		intervalEdges: zero,
		samples: zero,
		filterInstances: zero,
	}),
	audio: z.array(z.unknown()).max(128),
});
const span = z.object({
	startMs: z.int().nonnegative(),
	endMs: z.int().positive(),
});
type Span = z.infer<typeof span>;
const measuredAudio = z.object({
	observedEndMs: z.int().positive(),
	// The worker only enables silencedetect and astats together on full scans.
	// Targeted loudness scans also store an empty silence array.
	overall: z.object({ sampleCount: z.int().positive() }),
	silence: z.array(span).max(3200),
	openSilenceAtMs: z.null(),
});

function silenceEvidence(signal: unknown, ordinal: number) {
	const receipt = fullReceipt.safeParse(signal).data;
	if (!receipt) return null;
	const measurement = measuredAudio.safeParse(receipt.audio[ordinal]).data;
	if (!measurement) return null;
	const end = Math.min(receipt.durationMs, measurement.observedEndMs);
	return measurement.silence.every((s) => s.startMs < s.endMs && s.endMs <= end)
		? measurement.silence
		: null;
}

export function audioSyncEvidence(
	structure: unknown,
	signal: unknown,
	selected: Pick<ReviewTrack, "ordinal" | "stream">,
) {
	const probe = probeSchema.safeParse(structure).data;
	const summary = inventory.safeParse(signal).data;
	const { ordinal, stream } = selected;
	const sound = probe?.audio[ordinal];
	const track = summary?.audio[ordinal]?.track;
	if (
		!probe ||
		!summary ||
		!sound ||
		!track ||
		sound.index !== stream ||
		track.stream !== stream ||
		sound.skipAudioAnalysis ||
		sound.isDolbyE ||
		track.isDolbyE ||
		probe.audio.some((item, n) => n !== ordinal && item.index === stream) ||
		summary.audio.some(
			(item, n) => n !== ordinal && item.track.stream === stream,
		) ||
		probe.video.some((item) => item.index === stream)
	)
		return null;
	const pictures = probe.video.filter((item) => !item.attachedPicture);
	const candidate = pictures.length === 1 ? pictures[0] : undefined;
	const picture =
		candidate &&
		!probe.video.some(
			(row) => row !== candidate && row.index === candidate.index,
		) &&
		!probe.audio.some((row) => row.index === candidate.index)
			? candidate
			: undefined;
	const delta =
		picture && picture.startMs !== null && sound.startMs !== null
			? avDelta(
					{ startMs: picture.startMs, durationMs: picture.durationMs },
					{ startMs: sound.startMs, durationMs: sound.durationMs },
				)
			: null;
	return {
		videoIndex: picture?.index,
		delta,
		silence: silenceEvidence(signal, ordinal),
	};
}

type CueWindow = Pick<SubtitleCue, "number" | "from" | "to">;

/** Worker silence positions are already presentation-relative. Do not shift by stream start.
 * Index the interval union once. Two binary searches per cue bound work even for nested cues.
 */
export function silenceOverlaps(
	cues: readonly CueWindow[],
	silence: readonly Span[],
) {
	const spans: Span[] = [];
	for (const row of [...silence].sort((a, b) => a.startMs - b.startMs)) {
		const last = spans.at(-1);
		if (last && last.endMs >= row.startMs)
			last.endMs = Math.max(last.endMs, row.endMs);
		else spans.push({ ...row });
	}
	let total = 0;
	const lengths = spans.map(({ startMs, endMs }) => {
		total += endMs - startMs;
		return total;
	});
	const before = (time: number) => {
		let lo = 0,
			hi = spans.length;
		while (lo < hi) {
			const mid = Math.floor((lo + hi) / 2);
			const row = spans[mid];
			if (row && row.endMs <= time) lo = mid + 1;
			else hi = mid;
		}
		const next = spans[lo];
		return {
			at: next ? Math.max(time, next.startMs) : time,
			sum:
				(lengths[lo - 1] ?? 0) + (next ? Math.max(0, time - next.startMs) : 0),
		};
	};
	return cues.flatMap(({ number, from, to }) => {
		const start = before(from);
		const ms = before(to).sum - start.sum;
		return ms > 0 ? [{ number, at: start.at, ms }] : [];
	});
}
