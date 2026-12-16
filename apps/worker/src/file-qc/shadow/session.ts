import type { FileQcAnalysis } from "../parser";
import type { FileQcVideoTimeline } from "../timeline";
import { buildDraft, type DraftStream } from "./budget";
import { BoundaryClock, reconcile, type Span } from "./compare";
import {
	centiLufs,
	compare,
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
			this.blackOverflow = true;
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
		const v2Complete =
			ok && Object.values(analysis.truncated).every((n) => n === 0);
		for (const track of this.tracks.values()) {
			const { spec, init, done, events, spans } = track;
			if (!ok) track.fail("incomplete_scan");
			if (!init || !done) track.fail("incomplete_receipt");
			const receipt: Record<string, unknown> = {
				init,
				done,
				observedCount: events.length,
			};
			let comparison: DraftStream["comparison"] | null = null;
			let v2Count = 0;
			if (track.video) {
				if (!track.reason && !track.videoMatches(timeline, this.end))
					track.fail("video_clock");
				if (this.end && timeline && !track.reason) {
					const end = this.end;
					const base = this.black
						.map((x) => ({ ...x, end: compare(x.end, end) > 0 ? end : x.end }))
						.filter((x) => compare(x.start, x.end) < 0);
					v2Count = base.length;
					if (v2Complete && !this.blackOverflow && !track.cDropped) {
						const width = this.clock.finish(end, timeline.cadenceTicks);
						const result = reconcile(
							base,
							spans,
							this.source.minimumBlackMs,
							0,
							width,
						);
						if (result)
							comparison = {
								...result,
								tier: "T1",
								precision: "EXACT_RATIONAL_PRE_CLAMP",
								v2ClampedNegativeCount: this.clamped,
								novelObservations: {
									shortBlack:
										result.intervalCounts.shadowExcludedByMinDurationCount,
								},
							};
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
				receipt.shortTerm = st
					? st.finish(
							samples,
							this.windowReceipts.get(spec.streamIndex) ?? null,
						)
					: { status: "NOT_APPLICABLE" };
				const completeStats =
					ok &&
					!!samples &&
					stats?.nanCount !== undefined &&
					!stats.nanCount &&
					!stats.infCount &&
					!analysis.truncated.stderrLines &&
					!analysis.truncated.filterInstances;
				receipt.allDigitalZero =
					!track.reason && !track.cDropped && done
						? done.total_zero_s === done.samples
							? "TRUE"
							: "FALSE"
						: completeStats && stats?.peakIsNegativeInfinity
							? "TRUE"
							: completeStats && stats?.peakCentiDb != null
								? "FALSE"
								: "UNKNOWN";
				v2Count = audio?.silence.length ?? 0;
				if (
					v2Complete &&
					!track.reason &&
					!track.cDropped &&
					audio &&
					audio.openSilenceAtMs === null
				) {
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
					if (result)
						comparison = {
							...result,
							tier: "T2",
							shadowPrecision: "EXACT_RATIONAL_SIGNED",
							precision: "MILLISECOND_NONNEG_ROUNDED",
							crossDefinition: true,
							shadowNegativeOriginCount: spans.filter((x) => x.start.n < 0)
								.length,
							novelObservations: {
								mute: events.filter((x) => "kind" in x && x.kind === "aqc_mute")
									.length,
								channelDrop: events.filter(
									(x) => "kind" in x && x.kind === "aqc_ch_drop",
								).length,
							},
						};
				}
			}
			receipt.reason = track.reason;
			const status = measurement(!!track.reason, track.cDropped);
			streams.push({
				spec,
				events,
				status,
				receipt,
				comparison: comparison ?? {
					unevaluableStreams: 1,
					v2Count,
					observedCount: events.length,
				},
			});
		}
		return buildDraft(this.source.ffmpegVersion, streams);
	}
}
