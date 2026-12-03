import {
	type AisaMediaFragment,
	type AisaPlaybackMoment,
	exceedsPdtTolerance,
	recordingFragmentTimes,
} from "./playback";

export function recordingTimeCoverage(
	fragments: readonly AisaMediaFragment[],
	origin: number,
) {
	const windows: { start: number; end: number }[] = [];
	let start: number | undefined;
	let end: number | undefined;
	for (const timing of recordingFragmentTimes(fragments, origin)) {
		if (start === undefined) {
			if (!timing) return undefined;
			start = timing.beginning;
		}
		end = timing?.ending;
		if (!timing || timing.fragment.gap) continue;
		const { beginning, ending } = timing;
		const previous = windows.at(-1);
		if (
			previous &&
			!exceedsPdtTolerance(previous.end, beginning) &&
			!exceedsPdtTolerance(beginning, previous.end)
		)
			previous.end = ending;
		else windows.push({ start: beginning, end: ending });
	}
	if (start === undefined || end === undefined || end <= start)
		return undefined;
	return { start, end, windows };
}

type Moment = AisaPlaybackMoment & { id: string };
export type TimelineMarker = {
	id: string;
	lane: number;
	startPercent: number;
	endPercent: number;
	anchorPercent: number;
	hitLeftPercent: number;
	hitWidthPercent: number;
};

/** A minimum 28.8px hit area at the timeline's 640px minimum width. */
const HIT_WIDTH = 4.5;

export function layoutMomentTracks(
	moments: readonly Moment[],
	duration: number,
) {
	const until: number[] = [];
	const percent = (time: number) =>
		Math.max(0, Math.min(100, (time / duration) * 100));
	const markers: TimelineMarker[] = [...moments]
		.sort(
			(a, b) => a.startInSeconds - b.startInSeconds || a.id.localeCompare(b.id),
		)
		.map((moment) => {
			const startPercent = percent(moment.startInSeconds);
			const endPercent = percent(moment.endInSeconds);
			const anchorPercent = percent(moment.anchorInSeconds);
			const hitLeftPercent = Math.max(
				0,
				Math.min(100 - HIT_WIDTH, anchorPercent - HIT_WIDTH / 2),
			);
			const beginning = Math.min(startPercent, hitLeftPercent);
			const ending = Math.max(endPercent, hitLeftPercent + HIT_WIDTH);
			let lane = until.findIndex((end) => end <= beginning);
			if (lane < 0) lane = until.length;
			until[lane] = ending;
			return {
				id: moment.id,
				lane,
				startPercent,
				endPercent,
				anchorPercent,
				hitLeftPercent,
				hitWidthPercent: HIT_WIDTH,
			};
		});
	return { moments: markers, lanes: until.length };
}

export function formatMomentTime(seconds: number) {
	if (!Number.isFinite(seconds)) return "—";
	const tenths = Math.round(Math.max(0, seconds) * 10);
	const whole = Math.floor(tenths / 10);
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor(whole / 60) % 60;
	const clock = hours
		? `${hours}:${String(minutes).padStart(2, "0")}`
		: String(minutes);
	return `${clock}:${String(whole % 60).padStart(2, "0")}.${tenths % 10}`;
}
