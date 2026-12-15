import { qcProfileRulesSchema } from "@bitovp/core";
import { z } from "zod";
import type { FileQcDetail } from "../file-qc-shared";
import type { ReviewTrack } from "./review-clock";

const profile = z.object({
	formatVersion: z.literal(1),
	rules: qcProfileRulesSchema,
});
export function channelLimits(value: unknown) {
	const parsed = profile.safeParse(value).data;
	if (!parsed) return null;
	function read(ruleId: string, key: string, fallback: number) {
		const rule = parsed?.rules.rules.find((r) => r.id === ruleId);
		if (rule?.enabled === false) return null;
		const raw = rule?.thresholds[key];
		const n =
			typeof raw === "number" ? raw : raw ? raw.num / raw.den : fallback;
		return Number.isFinite(n) && Math.abs(n) <= 100_000 ? n : null;
	}
	const target = read("AUDIO_LOUDNESS_TARGET", "targetCentiLufs", -2400);
	const tolerance = read("AUDIO_LOUDNESS_TARGET", "toleranceCentiLu", 200);
	const maximum = read("AUDIO_TRUE_PEAK", "maximumCentiDbTp", -200);
	return {
		target,
		tolerance: tolerance === null ? null : Math.max(0, tolerance),
		maximum,
	};
}

const idx = z.int().nonnegative();
const count = z.int().min(1).max(64);
const source = z.object({
	audio: z
		.array(
			z.object({
				index: idx,
				channels: count.nullish(),
				channelLayout: z.string().nullish(),
				skipAudioAnalysis: z.boolean(),
				isDolbyE: z.boolean().nullable(),
			}),
		)
		.max(128),
});
const zero = z.literal(0);
const summary = z.object({
	completed: z.literal(true),
	progress: z.object({ ended: z.literal(true) }),
	processErrors: z.object({ count: zero }),
	decodeErrors: z.object({ count: zero }),
	truncated: z.object({ stderrLines: zero, samples: zero }).catchall(zero),
	audio: z
		.array(
			z
				.object({ track: z.object({ stream: idx, isDolbyE: z.boolean() }) })
				.passthrough(),
		)
		.max(128),
});
const level = z.int().min(-100_000).max(100_000).nullable();
const corr = z.int().min(-1000).max(1000);
const signed = z.int().min(-16_000_000).max(16_000_000);
const waveSchema = z.object({
	startMs: idx,
	endMs: idx,
	stepMs: z.int().min(1000).max(64000),
	columns: z
		.array(
			z
				.array(z.tuple([signed, signed]))
				.min(1)
				.max(256),
		)
		.min(1)
		.max(8),
});
const meter = z.object({
	firstEndMs: idx.min(98),
	lastEndMs: idx,
	windows: z.int().min(1).max(144000),
	stride: z.int().min(1).max(512),
	channels: z
		.array(
			z.object({
				peakCentiDbTp: level,
				peakEndMs: idx.nullable(),
				quietMs: idx,
				quietEndMs: idx.nullable(),
				envelope: z.array(level).min(1).max(512),
			}),
		)
		.min(1)
		.max(64),
	phase: z
		.array(
			z.object({
				left: idx,
				right: idx,
				windows: z.int().positive(),
				minimumMilli: corr,
				minimumAtMs: idx,
				meanMilli: corr,
			}),
		)
		.max(3),
});
const measured = z.object({
	observedEndMs: idx.positive(),
	loudness: z.object({
		integratedCentiLufs: level,
		truePeakCentiDbTp: level,
		truePeakIsNegativeInfinity: z.boolean(),
	}),
	channels: z
		.array(
			z.object({
				channel: count,
				stats: z.object({
					peakCentiDb: level,
					rmsCentiDb: level,
					peakIsNegativeInfinity: z.boolean(),
					rmsIsNegativeInfinity: z.boolean(),
				}),
			}),
		)
		.max(64),
	channelReview: meter.optional().catch(undefined),
	signedWave: waveSchema.optional().catch(undefined),
});
const layouts = new Map<string, string[]>([
	["mono", ["M"]],
	["stereo", ["L", "R"]],
	["quad", ["L", "R", "Lb", "Rb"]],
	["5.0", ["L", "R", "C", "Lb", "Rb"]],
	["5.0(side)", ["L", "R", "C", "Ls", "Rs"]],
	["5.1", ["L", "R", "C", "LFE", "Lb", "Rb"]],
	["5.1(side)", ["L", "R", "C", "LFE", "Ls", "Rs"]],
	["7.1", ["L", "R", "C", "LFE", "Lb", "Rb", "Ls", "Rs"]],
]);

function validatedMeter(t: z.infer<typeof measured>, n: number) {
	const m = t.channelReview;
	if (
		!m ||
		m.channels.length !== n ||
		Math.abs(m.lastEndMs - m.firstEndMs - (m.windows - 1) * 100) > 2 ||
		t.observedEndMs - m.lastEndMs > 102 ||
		t.observedEndMs < m.lastEndMs - 2
	)
		return;
	const slot = (at: number) => Math.round((at - m.firstEndMs) / 100);
	const goodTime = (at: number) =>
		at >= m.firstEndMs &&
		at <= m.lastEndMs &&
		Math.abs(at - m.firstEndMs - slot(at) * 100) <= 2;
	const max = (bins: (number | null)[]) =>
		Math.max(...bins.map((x) => x ?? -Infinity));
	if (
		m.channels.some(
			(c) =>
				c.envelope.length !== Math.ceil(m.windows / m.stride) ||
				max(c.envelope) !== (c.peakCentiDbTp ?? -Infinity) ||
				(c.peakCentiDbTp === null
					? c.peakEndMs !== null
					: c.peakEndMs === null ||
						!goodTime(c.peakEndMs) ||
						c.envelope[Math.floor(slot(c.peakEndMs) / m.stride)] !==
							c.peakCentiDbTp) ||
				c.quietMs > m.windows * 100 ||
				c.quietMs % 100 !== 0 ||
				(c.quietMs === 0
					? c.quietEndMs !== null
					: c.quietEndMs === null ||
						!goodTime(c.quietEndMs) ||
						slot(c.quietEndMs) + 1 < c.quietMs / 100),
		)
	)
		return;
	const highest = max(m.channels.map((c) => c.peakCentiDbTp));
	if (
		highest !== (t.loudness.truePeakCentiDbTp ?? -Infinity) ||
		(highest === -Infinity) !== t.loudness.truePeakIsNegativeInfinity
	)
		return;
	return m;
}

/** A channel number is local to a measured stream. Never carry a channel
 * label, peak or audition choice across a missing or changed inventory. */
export function channelData(
	job: Pick<FileQcDetail, "structuralProbe" | "signalSummary">,
	selected: Pick<ReviewTrack, "ordinal" | "stream">,
) {
	const probe = source.safeParse(job.structuralProbe).data?.audio;
	const audio = summary.safeParse(job.signalSummary).data?.audio;
	const { stream, ordinal } = selected;
	const src = probe?.[ordinal];
	const t = audio?.[ordinal];
	const n = src?.channels;
	if (
		!n ||
		!probe ||
		!audio ||
		probe.length !== audio.length ||
		src.index !== stream ||
		src.skipAudioAnalysis ||
		src.isDolbyE ||
		t?.track.stream !== stream ||
		t.track.isDolbyE ||
		probe.some((v, i) => i !== ordinal && v.index === stream) ||
		audio.some((v, i) => i !== ordinal && v.track.stream === stream)
	)
		return null;
	const track = measured.safeParse(t).data;
	if (!track) return null;
	const labels = layouts.get(src.channelLayout ?? "");
	const signal = validatedMeter(track, n);
	const wave = track.signedWave;
	const signedWave =
		wave &&
		wave.columns.length === n &&
		wave.endMs === track.observedEndMs &&
		wave.endMs > wave.startMs &&
		wave.stepMs % 1000 === 0 &&
		wave.columns.every(
			(row) =>
				row.length === Math.ceil((wave.endMs - wave.startMs) / wave.stepMs) &&
				row.every(([min, max]) => min <= max),
		)
			? wave
			: undefined;
	const stats = new Map(track.channels.map((c) => [c.channel, c.stats]));
	const known =
		stats.size === n &&
		track.channels.length === n &&
		track.channels.every((c) => c.channel <= n);
	const rows = Array.from({ length: n }, (_, i) => ({
		index: i,
		label: labels?.length === n ? (labels[i] ?? `Ch ${i + 1}`) : `Ch ${i + 1}`,
		stats: known ? stats.get(i + 1) : undefined,
		levels: signal?.channels[i],
	}));
	// RMS remains meaningful on historical reports without pair correlation.
	// Only the documented neighboring channels can supply a stereo pair.
	const pairs = rows.flatMap((left, i) => {
		const right = rows[i + 1];
		if (
			!right ||
			!["L", "Ls", "Lb"].includes(left.label) ||
			right.label !== `R${left.label.slice(1)}`
		)
			return [];
		const matches = signal?.phase.filter(
			(p) => p.left === i && p.right === i + 1,
		);
		const candidate = matches?.length === 1 ? matches[0] : undefined;
		const phase =
			candidate &&
			signal &&
			candidate.minimumMilli <= candidate.meanMilli &&
			candidate.windows <= Math.floor(signal.windows / 10) &&
			candidate.minimumAtMs + 1000 <= signal.lastEndMs + 2 &&
			candidate.minimumAtMs >= signal.firstEndMs - 102
				? candidate
				: undefined;
		const l = left.stats?.rmsCentiDb,
			r = right.stats?.rmsCentiDb;
		const balance = l != null && r != null ? l - r : null;
		return phase || balance !== null
			? [{ name: `${left.label}/${right.label}`, balance, phase }]
			: [];
	});
	return {
		signedWave,
		rows,
		pairs,
		loudness: track.loudness,
		layout: src.channelLayout,
		first: signal ? Math.max(0, signal.firstEndMs - 100) : undefined,
		last: signal?.lastEndMs,
		stride: signal?.stride,
		windows: signal?.windows,
		end: track.observedEndMs,
	};
}
export type ChannelData = NonNullable<ReturnType<typeof channelData>>;

export function db(v: number | null | undefined, negativeInfinity = false) {
	return v == null
		? negativeInfinity
			? "−∞"
			: "—"
		: `${v > 0 ? "+" : ""}${Number((v / 100).toFixed(2))}`;
}
