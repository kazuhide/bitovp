import type { SubtitleCue } from "./subtitle-parser";
import { type SyncLimits, subtitleSpeechDelta } from "./subtitle-timing";
import { annotation } from "./subtitle-transcript";

export type VoiceInterval = { from: number; to: number };
export type VoiceActivity = {
	durationMs: number;
	levels: Float32Array;
	regions: VoiceInterval[];
	thresholdDb: number;
};

export const frameMs = 20;
const frameSize = 160; // 8 kHz
export const maxSeconds = 4 * 60 * 60;

// Provisional acoustic activity only. A speech-band signal may also be
// music or effects. Neither a quiet frame nor a missed onset is ASR evidence.
export class VoiceDetector {
	private cursor = 0;
	private levels: Float32Array;
	private crossing: Uint8Array;
	private history = new Uint32Array(101);
	constructor(frames: number) {
		if (!Number.isSafeInteger(frames) || frames < 1 || frames > maxSeconds * 50)
			throw new RangeError("Invalid observation length");
		this.levels = new Float32Array(frames);
		this.crossing = new Uint8Array(frames);
	}
	push(samples: Float32Array) {
		if (
			samples.length % frameSize ||
			this.cursor + samples.length / frameSize > this.levels.length
		)
			throw new RangeError("Incomplete observation");
		for (let i = 0; i < samples.length; i += frameSize) {
			let sum = 0,
				changes = 0,
				prev = 0,
				dc = 0;
			for (let j = i; j < i + frameSize; j++) {
				const value = samples[j] ?? NaN;
				// Remove slow DC components. Count polarity changes after filtering.
				dc += (value - dc) * 0.06;
				const filtered = value - dc;
				if (prev * filtered < 0) changes++;
				sum += filtered * filtered;
				prev = filtered;
			}
			if (!Number.isFinite(sum)) throw new RangeError("Invalid sample");
			const level = Math.min(
				0,
				Math.max(-100, 10 * Math.log10(sum / frameSize)),
			);
			this.levels[this.cursor] = level;
			this.crossing[this.cursor++] = changes;
			const bucket = 100 + Math.round(level);
			this.history[bucket] = (this.history[bucket] ?? 0) + 1;
		}
	}
	finish(): VoiceActivity {
		if (this.cursor !== this.levels.length)
			throw new RangeError("Incomplete observation");
		let noise = -100,
			seen = 0;
		for (const count of this.history) {
			seen += count;
			if (seen >= this.levels.length * 0.15) break;
			noise++;
		}
		const thresholdDb = Math.max(-52, Math.min(-36, noise + 9));
		const regions: VoiceInterval[] = [];
		let first = -1,
			last = -1,
			voiced = 0;
		let low = 0,
			high = -100,
			few = 200,
			many = 0;
		const close = () => {
			// Require a sustained, modulated signal. Reject isolated clicks,
			// stationary tones and near-white noise rather than labeling them speech.
			if (first >= 0 && voiced >= 9 && (high - low >= 4 || many - few >= 4))
				regions.push({ from: first * frameMs, to: (last + 1) * frameMs });
			first = -1;
			voiced = 0;
			low = 0;
			high = -100;
			few = 200;
			many = 0;
		};
		for (let i = 0; i < this.cursor; i++) {
			if (first >= 0 && i - last > 10) close();
			const level = this.levels[i] ?? -100;
			const changes = this.crossing[i] ?? 0;
			if (level < thresholdDb || changes < 3 || changes > 55) continue;
			if (first < 0) first = i;
			last = i;
			voiced++;
			low = Math.min(low, level);
			high = Math.max(high, level);
			few = Math.min(few, changes);
			many = Math.max(many, changes);
		}
		close();
		return {
			durationMs: this.cursor * frameMs,
			levels: this.levels,
			regions,
			thresholdDb,
		};
	}
}

export type VoiceRow = {
	window: VoiceInterval;
	voice: VoiceInterval[];
	cues: SubtitleCue[];
	relation:
		| "isolated"
		| "multiple"
		| "noActivity"
		| "noCaption"
		| "unobserved"
		| "annotation";
	delta: ReturnType<typeof subtitleSpeechDelta>;
};

// Sweep connected overlap components once. Only isolated, fully observed
// pairs have comparable edges. Never allocate one row per pair of overlaps.
export function compareVoice(
	cues: readonly SubtitleCue[],
	audio: VoiceActivity,
	limits: SyncLimits,
) {
	const rows: VoiceRow[] = [];
	let current: VoiceRow | undefined;
	let i = 0,
		j = 0;
	while (i < cues.length || j < audio.regions.length) {
		const cue = cues[i],
			voice = audio.regions[j];
		const target = cue && (!voice || cue.from <= voice.from) ? cue : undefined;
		const item = target ?? voice;
		if (!item) break;
		if (target) i++;
		else j++;
		if (!current || item.from >= current.window.to) {
			current = {
				window: { from: item.from, to: item.to },
				cues: [],
				voice: [],
				relation: "multiple",
				delta: null,
			};
			rows.push(current);
		}
		if (target) current.cues.push(target);
		else current.voice.push(item);
		current.window.to = Math.max(current.window.to, item.to);
	}
	for (const row of rows) {
		const cue = row.cues[0],
			region = row.voice[0];
		if (
			row.window.to > audio.durationMs ||
			row.window.from < 0 ||
			!Number.isSafeInteger(audio.durationMs)
		)
			row.relation = "unobserved";
		else if (cue && row.cues.every(annotation)) row.relation = "annotation";
		else if (!cue) row.relation = "noCaption";
		else if (!region) row.relation = "noActivity";
		else if (row.voice.length === 1 && row.cues.length === 1) {
			row.relation = "isolated";
			row.delta = subtitleSpeechDelta(cue, region, limits);
		}
	}
	return rows;
}
