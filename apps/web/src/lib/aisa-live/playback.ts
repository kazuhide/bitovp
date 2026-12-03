export type AisaPlaybackMoment = {
	startInSeconds: number;
	endInSeconds: number;
	anchorInSeconds: number;
};
export type AisaMediaFragment = {
	start: number;
	programDateTime?: number | null;
	rawProgramDateTime?: string | null;
	cc?: number;
	duration: number;
	tagList?: readonly (readonly string[])[];
	gap?: boolean;
};
export type AisaPlaybackRange = { start: number; end: number; anchor: number };

/** PDT is read at millisecond precision, while EXTINF and moments can be fractional. */
export const AISA_PDT_TOLERANCE_SECONDS = 0.001;
// Combining an anchor offset and elapsed time can leave sub-nanosecond roundoff.
const AISA_PDT_ROUNDOFF_SECONDS = 1e-9;

/** Compare times derived from PDT offsets and fractional durations. */
export function exceedsPdtTolerance(time: number, reference: number): boolean {
	return (
		time - reference > AISA_PDT_TOLERANCE_SECONDS + AISA_PDT_ROUNDOFF_SECONDS
	);
}

export function createPdtClock() {
	let anchor: number | null = null;
	let elapsed = 0;
	let roundoff = 0;
	return {
		get anchor() {
			return anchor;
		},
		get elapsed() {
			return elapsed;
		},
		setAnchor(pdt: number | null) {
			anchor = pdt;
			elapsed = 0;
			roundoff = 0;
		},
		advance(duration: number) {
			// Compensate each addition when an anchor spans many EXTINF durations.
			const adjusted = duration - roundoff;
			const next = elapsed + adjusted;
			roundoff = next - elapsed - adjusted;
			elapsed = next;
		},
		secondsFrom(origin: number) {
			return anchor === null ? NaN : (anchor - origin) / 1000 + elapsed;
		},
	};
}

/** Reconstruct inferred PDT from declared durations in relative seconds. */
export function* recordingFragmentTimes(
	fragments: readonly AisaMediaFragment[],
	origin: number,
) {
	const clock = createPdtClock();
	let continuity: number | undefined;
	for (const fragment of fragments) {
		const { programDateTime, rawProgramDateTime, cc } = fragment;
		const duration = Number(
			fragment.tagList?.find((tag) => tag[0] === "INF")?.[1] ??
				fragment.duration,
		);
		if (
			typeof programDateTime !== "number" ||
			!Number.isFinite(programDateTime) ||
			!Number.isFinite(duration) ||
			duration <= 0
		) {
			clock.setAnchor(null);
			yield null;
			continue;
		}
		// hls.js uses null for inferred PDT. A new continuity sequence or a
		// view starting mid-playlist may have only its supplied numeric anchor.
		if (
			rawProgramDateTime !== null ||
			cc !== continuity ||
			clock.anchor === null
		)
			clock.setAnchor(programDateTime);
		continuity = cc;
		const beginning = clock.secondsFrom(origin);
		clock.advance(duration);
		const ending = clock.secondsFrom(origin);
		yield Number.isFinite(beginning) && Number.isFinite(ending)
			? { fragment, beginning, ending, duration }
			: null;
	}
}

/** Map only a fully represented analysis interval; never clamp it to another recording interval. */
export function resolveMomentPlaybackRange(
	moment: AisaPlaybackMoment,
	origin: number,
	fragments: readonly AisaMediaFragment[],
): AisaPlaybackRange | null {
	const {
		startInSeconds: start,
		endInSeconds: end,
		anchorInSeconds: anchor,
	} = moment;
	if (
		![start, end, anchor, origin].every(Number.isFinite) ||
		origin <= 0 ||
		start < 0 ||
		end <= start ||
		anchor < start ||
		anchor > end
	)
		return null;
	let coverage = start;
	let from: number | null = null;
	let peak: number | null = null;
	let previousEnd: number | undefined;
	let continuity: number | undefined;
	let range: AisaPlaybackRange | null = null;
	for (const timing of recordingFragmentTimes(fragments, origin)) {
		if (!timing) return null;
		const { fragment, beginning, ending, duration } = timing;
		// hls.js may backfill an unanchored start or accept overlapping PDTs.
		if (
			(fragment.rawProgramDateTime === null &&
				(previousEnd === undefined || fragment.cc !== continuity)) ||
			(previousEnd !== undefined && exceedsPdtTolerance(previousEnd, beginning))
		)
			return null;
		previousEnd = ending;
		continuity = fragment.cc;
		if (
			range ||
			fragment.gap ||
			!Number.isFinite(fragment.start) ||
			fragment.start < 0
		)
			continue;
		if (ending <= coverage) continue;
		if (exceedsPdtTolerance(beginning, coverage) || beginning >= end)
			return null;
		// A rounded PDT boundary may land within 1 ms of the moment. Map
		// only the overlap with media so the seek never leaves the fragment.
		if (from === null) from = fragment.start + Math.max(0, start - beginning);
		if (
			!exceedsPdtTolerance(beginning, anchor) &&
			!exceedsPdtTolerance(anchor, ending)
		)
			peak =
				fragment.start + Math.min(duration, Math.max(0, anchor - beginning));
		coverage = ending;
		if (!exceedsPdtTolerance(end, coverage)) {
			const to = fragment.start + Math.min(duration, end - beginning);
			if (
				from >= 0 &&
				to > from &&
				peak !== null &&
				peak >= from &&
				peak <= to
			) {
				range = { start: from, end: to, anchor: peak };
			} else return null;
		}
	}
	return range;
}

export function clampMomentSeek(
	seconds: number,
	range: AisaPlaybackRange,
): number {
	const lastFrame = range.end - Math.min(0.04, (range.end - range.start) / 2);
	return Math.max(
		range.start,
		Math.min(lastFrame, Number.isFinite(seconds) ? seconds : range.start),
	);
}

export type BoundedPlaybackState = {
	ready: boolean;
	playing: boolean;
	ended: boolean;
	elapsed: number;
	duration: number;
};

/** Playback reads existing media; this controller only constrains its presentation range. */
export function createBoundedMomentPlayback(
	video: HTMLVideoElement,
	getRange: () => AisaPlaybackRange | null,
	changed: (state: BoundedPlaybackState) => void,
) {
	let pending = false;
	let ended = false;
	let ready = false;
	let disposed = false;
	let frame: number | undefined;
	const sync = () => {
		if (disposed) return;
		const range = getRange();
		if (!range || video.readyState < 1) {
			ready = false;
			video.pause();
			changed({
				ready: false,
				playing: false,
				ended,
				elapsed: 0,
				duration: range ? range.end - range.start : 0,
			});
			return;
		}
		const first = !ready;
		ready = true;
		if (first || video.currentTime < range.start - 0.001)
			video.currentTime = range.start;
		if (video.currentTime >= range.end) {
			ended = true;
			pending = false;
			video.pause();
			video.currentTime = clampMomentSeek(range.end, range);
		}
		if (pending) {
			pending = false;
			void video.play().catch(() => {
				if (!disposed) sync();
			});
		}
		changed({
			ready,
			playing: !video.paused,
			ended,
			elapsed: ended
				? range.end - range.start
				: Math.max(
						0,
						Math.min(range.end - range.start, video.currentTime - range.start),
					),
			duration: range.end - range.start,
		});
		if (!video.paused && frame === undefined && video.requestVideoFrameCallback)
			frame = video.requestVideoFrameCallback(() => {
				frame = undefined;
				sync();
			});
	};
	const events = [
		"loadedmetadata",
		"progress",
		"timeupdate",
		"seeking",
		"play",
		"pause",
		"ended",
	] as const;
	for (const event of events) video.addEventListener(event, sync);
	return {
		sync,
		play() {
			const range = getRange();
			if (ended && range) video.currentTime = range.start;
			ended = false;
			pending = true;
			sync();
		},
		pause() {
			pending = false;
			video.pause();
			sync();
		},
		seek(seconds: number) {
			const range = getRange();
			if (!range || !ready) return;
			ended = false;
			video.currentTime = clampMomentSeek(range.start + seconds, range);
			sync();
		},
		destroy() {
			disposed = true;
			pending = false;
			if (frame !== undefined) video.cancelVideoFrameCallback?.(frame);
			for (const event of events) video.removeEventListener(event, sync);
			video.pause();
		},
	};
}
