import type { FileQcAnalysis } from "../parser";
import type { FileQcVideoTimeline } from "../timeline";
import { buildDraft, type DraftStream } from "./budget";
import { BoundaryClock, reconcile, type Span } from "./compare";
import {
	centiLufs,
	compare,
	delta,
	measurement,
	ms,
	ShortTerm,
	type Time,
	ticks,
} from "./math";
import { MAX_EVENTS, type TrackSpec, WireTrack } from "./wire";

const FILTER =
	/^(videoqc|audioqc|tpad)@(v9|a9\d{3})_([0-9a-f]{32}) @ (0x[0-9a-f]+)$/iu;
const PREFIX = /^\[(?:videoqc|audioqc|tpad)@(v9|a9\d{3})_([0-9a-f]{32})\b/iu;
type Source = {
	ffmpegVersion: string;
	suffix: string;
	tracks: TrackSpec[];
	minimumBlackMs: number;
	minimumSilenceMs: number;
	captureAudioClock: boolean;
	loudness: boolean;
};
type Entry = { level: string; context: string; message: string };

export class ShadowSession {
	readonly clock = new BoundaryClock();
	private tracks = new Map<string, WireTrack>();
	private windows = new Map<number, ShortTerm>();
	private windowReceipts = new Map<number, number | null>();
	private black: Span[] = [];
	private blackOverflow = false;
	// A short pre-threshold span consumes only comparison storage.
	private rawBlackOverflow = false;
	private readonly silenceOverflows = new Set<number>();
	videoOverflow() {
		this.blackOverflow = true;
	}
	silenceOverflow(stream: number) {
		this.silenceOverflows.add(stream);
	}
	private end: Time | null = null;
	private clamped = 0;
	constructor(private readonly source: Source) {
		for (const spec of source.tracks) {
			this.tracks.set(spec.tag, new WireTrack(spec));
			if (source.loudness && spec.detector === "AUDIOQC" && spec.sr)
				this.windows.set(spec.streamIndex, new ShortTerm(spec.sr));
		}
	}
	private reject(tag: string, reason: string) {
		const track = this.tracks.get(tag);
		if (track) track.fail(reason);
		else for (const t of this.tracks.values()) t.fail("unexpected_instance");
	}
	dropped(prefix: string) {
		const match = PREFIX.exec(prefix);
		if (!match?.[1] || match[2] !== this.source.suffix) return false;
		this.reject(match[1], "overlong_line");
		return true;
	}
	route(entry: Entry, terminated: boolean) {
		const m = FILTER.exec(entry.context);
		if (!m?.[2] || !m[4] || m[3] !== this.source.suffix) return false;
		const track = this.tracks.get(m[2]);
		if (
			!track ||
			!terminated ||
			entry.level !== "info" ||
			entry.message.length > 1023
		) {
			this.reject(m[2], "invalid_line");
			return true;
		}
		if (!entry.message || m[1] === "tpad") return true;
		if ((track.video ? "videoqc" : "audioqc") !== m[1])
			track.fail("unexpected_instance");
		else track.observe(m[4], entry.message);
		return true;
	}
	videoRange(rawStart: string, rawEnd: string, num: string, den: string) {
		const start = ticks(BigInt(rawStart), Number(num), Number(den));
		const end = ticks(BigInt(rawEnd), Number(num), Number(den));
		if (compare(start, end) >= 0) return;
		if (this.black.length >= MAX_EVENTS) {
			this.rawBlackOverflow = true;
			return;
		}
		if (start.n < 0n) this.clamped++;
		this.black.push({ id: this.black.length, start, end });
		this.clock.request(start);
		this.clock.request(end);
	}
	videoEnd(end: { numerator: bigint; denominator: bigint }) {
		this.end = { n: end.numerator, d: end.denominator };
	}
	badWindow(stream: number) {
		this.windows.get(stream)?.invalidate();
	}
	window(stream: number, row: number, value: string | undefined) {
		this.windows.get(stream)?.observe(row, centiLufs(value));
	}
	receipt(stream: number, windows: number | null) {
		this.windowReceipts.set(stream, windows);
	}
	async build(analysis: FileQcAnalysis, timeline: FileQcVideoTimeline | null) {
		const streams: DraftStream[] = [];
		const ok =
			analysis.completed &&
			analysis.progress.ended &&
			!analysis.processErrors.count &&
			!analysis.decodeErrors.count;
		// Lost lines cannot be attributed reliably. Interval caps can, and
		// sample, phase and freeze counters are unrelated to black/silence.
		const v2Complete =
			ok &&
			!analysis.truncated.stderrLines &&
			!analysis.truncated.progressLines;
		for (const track of this.tracks.values()) {
			const { spec, init, done, events, spans } = track;
			if (!ok) track.fail("incomplete_scan");
			if (spec.channelConflict && !init) track.fail("unknown_layout");
			if (!init || !done) track.fail("incomplete_receipt");
			const receipt: Record<string, unknown> = {
				init,
				done,
				observedCount: events.length,
			};
			let comparison: DraftStream["comparison"] | null = null;
			let v2Count: number | null = null;
			if (track.video) {
				// Keep the v2 count even when only the new filter failed. Use the
				// parser's final list after its own threshold and EOF handling.
				if (v2Complete && !this.blackOverflow && this.end)
					v2Count =
						analysis.video.find((v) => v.stream === spec.streamIndex)?.black
							.length ?? null;
				if (!track.reason && !track.videoMatches(timeline, this.end))
					track.fail("video_clock");
				if (this.end && timeline && !track.reason) {
					const end = this.end;
					const base = this.black
						.map((x) => ({ ...x, end: compare(x.end, end) > 0 ? end : x.end }))
						.filter((x) => compare(x.start, x.end) < 0);
					if (v2Count !== null && !this.rawBlackOverflow && !track.cDropped) {
						const width = this.clock.finish(end, timeline.cadenceTicks);
						const result = reconcile(
							base,
							spans,
							this.source.minimumBlackMs,
							0,
							width,
						);
						comparison = result;
					}
				}
			} else {
				const audio = analysis.audio.find(
					(a) => a.track.stream === spec.streamIndex,
				);
				const clock = audio?.observedClock,
					stats = audio?.overall;
				const samples = stats?.sampleCount ?? null;
				if (
					!done ||
					!audio ||
					!samples ||
					samples !== track.samples ||
					(this.source.captureAudioClock && !clock) ||
					(!track.reason &&
						clock &&
						(clock.sampleRate !== spec.sr ||
							BigInt(clock.firstPts) !== BigInt(done.origin_pts ?? "0") ||
							BigInt(clock.endPts) !== BigInt(done.end_pts ?? "0")))
				)
					track.fail("audio_clock");
				const st = this.windows.get(spec.streamIndex);
				const independentCount = clock
					? clock.endPts - clock.firstPts
					: track.samples;
				const consistentSamples =
					ok &&
					!!samples &&
					(!clock || clock.sampleRate === spec.sr) &&
					(independentCount === null || independentCount === samples) &&
					(track.samples === null || track.samples === samples);
				const nonfinite =
					track.reason === "nonfinite" ||
					(done?.nonfinite !== undefined && done.nonfinite !== "0") ||
					!!stats?.nanCount ||
					!!stats?.infCount ||
					audio?.channels.some(
						({ stats }) => !!stats.nanCount || !!stats.infCount,
					);
				receipt.shortTerm = st
					? st.finish(
							consistentSamples &&
								audio?.loudness &&
								!nonfinite &&
								!analysis.truncated.stderrLines
								? samples
								: null,
							this.windowReceipts.get(spec.streamIndex) ?? null,
						)
					: { status: "NOT_APPLICABLE" };
				// A partial astats block must never overrule a conflicting end clock.
				// Overall counts are channel averages and may round away a single NaN.
				const completeStats =
					consistentSamples &&
					samples === independentCount &&
					stats?.nanCount === 0 &&
					stats.infCount === 0 &&
					!nonfinite &&
					!analysis.truncated.stderrLines &&
					!analysis.truncated.filterInstances &&
					!spec.channelConflict;
				receipt.allDigitalZero =
					!nonfinite && !track.reason && !track.cDropped && done
						? done.total_zero_s === done.samples
							? "TRUE"
							: "FALSE"
						: completeStats && stats?.peakIsNegativeInfinity
							? "TRUE"
							: completeStats && stats?.peakCentiDb != null
								? "FALSE"
								: "UNKNOWN";
				if (
					v2Complete &&
					!this.silenceOverflows.has(spec.streamIndex) &&
					audio?.openSilenceAtMs === null
				)
					v2Count = audio.silence.length;
				if (v2Count !== null && !track.reason && !track.cDropped && audio) {
					const base = audio.silence.map((x, id) => ({
						id,
						start: ms(x.startMs),
						end: ms(x.endMs),
					}));
					const result = reconcile(
						base,
						spans,
						this.source.minimumSilenceMs,
						2000,
						() => ms(51),
					);
					comparison = result;
				}
			}
			receipt.reason = track.reason;
			const status = measurement(!!track.reason, track.cDropped);
			streams.push({
				spec,
				events,
				status,
				receipt,
				comparison: {
					v2Count,
					...(track.video
						? {
								tier: "T1",
								precision: "EXACT_RATIONAL_PRE_CLAMP",
								v2ClampedNegativeCount: this.clamped,
								v2EffectiveMinMs: this.source.minimumBlackMs,
								shadowCollectMinMs: 0,
								reconcileMinMs: this.source.minimumBlackMs,
								novelObservations: {
									shortBlack: spans.filter(
										(x) =>
											compare(
												delta(x.end, x.start),
												ms(this.source.minimumBlackMs),
											) < 0,
									).length,
								},
							}
						: {
								tier: "T2",
								shadowPrecision: "EXACT_RATIONAL_SIGNED",
								precision: "MILLISECOND_NONNEG_ROUNDED",
								crossDefinition: true,
								shadowNegativeOriginCount: spans.filter((x) => x.start.n < 0)
									.length,
								v2EffectiveMinMs: this.source.minimumSilenceMs,
								shadowCollectMinMs: 2000,
								reconcileMinMs: Math.max(this.source.minimumSilenceMs, 2000),
								novelObservations: {
									mute: events.filter(
										(x) => "kind" in x && x.kind === "aqc_mute",
									).length,
									channelDrop: events.filter(
										(x) => "kind" in x && x.kind === "aqc_ch_drop",
									).length,
								},
							}),
					...(comparison ?? {
						unevaluableStreams: 1,
						observedCount: events.length,
						observedOnly: true,
					}),
				},
			});
		}
		return buildDraft(this.source.ffmpegVersion, streams);
	}
}
