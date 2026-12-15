"use client";

import {
	ChevronDown,
	ChevronRight,
	Headphones,
	LocateFixed,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import { type FileQcDetail, fileQcPlaybackVideo } from "../file-qc-shared";
import { ChannelAudition, type ListenAt } from "./channel-audition";
import { LevelSummary } from "./channel-correction";
import {
	type ChannelData,
	channelData,
	channelLimits,
	db,
} from "./channel-data";
import { clock, type ReviewTrack } from "./review-clock";
import { Scrubber } from "./review-scrubber";

type Props = {
	job: FileQcDetail;
	track: ReviewTrack;
	org: string;
	cursor: number;
	seek: (ms: number) => void;
	canPreview: boolean;
	beforeListen?: () => void;
	priority?: boolean;
};

function interval(end: number, length: number) {
	return `${clock(Math.max(0, end - length))} – ${clock(end)}`;
}

const Waveform = memo(function Waveform({
	label,
	row,
	stepMs,
	durationMs,
}: {
	label: string;
	row: [number, number][];
	stepMs: number;
	durationMs: number;
}) {
	const ja = useT().locale === "ja";
	// Fixed full-scale amplitude, so quiet channels stay visibly quieter.
	const y = (n: number) => 50 - 50 * Math.max(-1, Math.min(1, n / 1_000_000));
	const path = row
		.map(([low, high], i) => {
			const x = i * stepMs,
				start = y(high),
				span = Math.max(0.5, y(low) - start);
			return `M${x} ${start}v${span}h${Math.min(stepMs, durationMs - x)}v-${span}Z`;
		})
		.join("");
	return (
		<svg
			role="img"
			preserveAspectRatio="none"
			viewBox={`0 0 ${durationMs} 100`}
			className="h-12 w-full bg-zinc-950"
		>
			<title>
				{label} · {ja ? "音声波形" : "Audio waveform"}
			</title>
			<path d={path} className="fill-emerald-300" />
		</svg>
	);
});

// Each bar is a measured maximum. The final bin may be shorter than the others.
const Envelope = memo(function Envelope({
	label,
	values,
	stride,
	windows,
}: {
	label: string;
	values: (number | null)[];
	stride: number;
	windows: number;
}) {
	const ja = useT().locale === "ja";
	const path = values
		.map((peak, i) => {
			if (peak === null) return "";
			const height = Math.min(66, Math.max(0.5, 60 + peak / 100));
			return `M${i * stride} 66v-${height}h${Math.min(stride, windows - i * stride)}v${height}Z`;
		})
		.join("");
	return (
		<svg
			className="h-9 w-full bg-zinc-950"
			role="img"
			viewBox={`0 0 ${windows} 66`}
			preserveAspectRatio="none"
		>
			<title>
				{label} · {ja ? "トゥルーピークの推移" : "True peak envelope"}
			</title>
			<path className="fill-emerald-300/70" d={path} />
		</svg>
	);
});

function PairLevels({
	pairs,
	seek,
}: {
	pairs: ChannelData["pairs"];
	seek: Props["seek"];
}) {
	const ja = useT().locale === "ja";
	if (!pairs.length) return null;
	const label = ja
		? "左右のレベル差と位相相関"
		: "Balance and phase correlation";
	return (
		<div className="space-y-1 border-zinc-800 border-t pt-2">
			<div className="flex items-center gap-1 text-zinc-200">
				{label}
				<InfoHint
					labelFor={label}
					text={
						ja
							? "左右のレベル差は左の RMS から右の RMS を引いた値です。位相相関は左右に同時に音がある区間を 1 秒ごとに測定し、平均と最小値を示します。−1 に近いほど逆相に近づきます。"
							: "Balance is left RMS minus right RMS. Mean and minimum correlation use one-second windows with sound in both channels. Values near −1 indicate phase opposition."
					}
				/>
			</div>
			{pairs.map(({ name, balance, phase }) => (
				<div key={name} className="flex flex-wrap items-center gap-x-4 gap-y-1">
					<b className="font-medium text-zinc-100">{name}</b>
					<span>{db(balance)} dB</span>
					{phase ? (
						<>
							<span>
								{ja ? "平均" : "Mean"} {(phase.meanMilli / 1000).toFixed(3)}
							</span>
							<Button
								size="sm"
								type="button"
								variant="ghost"
								onClick={() => seek(phase.minimumAtMs)}
							>
								<LocateFixed size={14} aria-hidden />
								{ja ? "最小" : "Min"} {(phase.minimumMilli / 1000).toFixed(3)} ·{" "}
								{clock(phase.minimumAtMs)}
							</Button>
						</>
					) : (
						<span>{ja ? "位相相関" : "Correlation"} —</span>
					)}
				</div>
			))}
		</div>
	);
}

function Channels({
	job,
	track,
	org,
	cursor,
	seek,
	priority,
	beforeListen,
	data,
	previewEnd,
}: Omit<Props, "canPreview"> & {
	data: ChannelData;
	previewEnd: number;
}) {
	const ja = useT().locale === "ja";
	const [open, show] = useState(Boolean(priority));
	const [choice, listen] = useState<ListenAt & { attempt: number }>();
	const [peaks, showPeaks] = useState(false);
	const limits = useMemo(
		() => channelLimits(job.profileSnapshot),
		[job.profileSnapshot],
	);
	const title = ja ? "チャンネル別の音声" : "Audio channels";
	const { first, last, windows, stride, rows, pairs, loudness, signedWave } =
		data;
	const wave = peaks && first != null ? undefined : signedWave;
	const from = wave?.startMs ?? first,
		to = wave?.endMs ?? last;
	// FTPK covers complete 100 ms blocks. The last partial block may still
	// contain signed PCM even if another channel owns the overall maximum.
	const partial = first !== (signedWave?.startMs ?? 0) || last !== data.end;
	const qualifier = partial ? (ja ? "区間最大 " : "Window peak ") : "";
	const loudest = rows.find(
		(r) =>
			r.levels?.peakEndMs != null &&
			r.levels.peakCentiDbTp === loudness.truePeakCentiDbTp,
	);
	const peak = loudest?.levels?.peakEndMs;
	const at = Math.round(cursor);
	const allowed = at >= 0 && at < previewEnd;
	const Toggle = open ? ChevronDown : ChevronRight;
	return (
		<div className="min-w-0 border-zinc-800 border-t px-3 py-2 text-xs text-zinc-300 tabular-nums">
			<div className="flex flex-wrap items-center gap-1">
				<Button
					size="sm"
					type="button"
					variant="ghost"
					aria-expanded={open}
					onClick={() => {
						show(!open);
						listen(undefined);
					}}
				>
					<Toggle size={14} aria-hidden />
					{title} · {data.layout ?? `${rows.length} ch`}
				</Button>
				<InfoHint
					labelFor={title}
					text={
						ja
							? "サンプルピークは全サンプルの最大値です。チャンネル別のトゥルーピークは、サンプル間も含めて 0.1 秒ごとに測定します。末尾の 0.1 秒に満たない端数は対象外です。静音は測定範囲内で −50 dBTP 以下が最も長く続いた区間です。"
							: "Sample peak includes all samples. Channel true peaks include estimates between samples in complete 100 ms blocks. Any shorter tail is outside the measured range. Quiet marks the longest run at or below −50 dBTP within that range."
					}
				/>
				{loudest && peak != null ? (
					<Button
						size="sm"
						type="button"
						variant="secondary"
						className="max-w-full whitespace-normal"
						onClick={() => seek(peak - 50)}
					>
						<LocateFixed aria-hidden size={14} />
						{loudest.label} · {qualifier}
						{db(loudness.truePeakCentiDbTp)} dBTP · {interval(peak, 100)}
					</Button>
				) : null}
				{first != null && last != null && (open || partial) ? (
					<span className="ml-auto text-zinc-400">
						{ja ? "トゥルーピーク測定範囲" : "True peak coverage"}{" "}
						{clock(first)} – {clock(last)}
						{last < data.end
							? ` · ${ja ? `末尾 ${data.end - last} ms は範囲外` : `last ${data.end - last} ms not covered`}`
							: null}
					</span>
				) : null}
			</div>
			{open ? (
				<div className="mt-2 space-y-3">
					{signedWave ? (
						<div className="flex flex-wrap items-center gap-2">
							<Button
								size="sm"
								type="button"
								variant={wave ? "secondary" : "ghost"}
								aria-pressed={!!wave}
								onClick={() => showPeaks(false)}
							>
								{ja ? "波形" : "Waveform"}
							</Button>
							{first != null ? (
								<Button
									size="sm"
									type="button"
									variant={wave ? "ghost" : "secondary"}
									aria-pressed={!wave}
									onClick={() => showPeaks(true)}
								>
									{ja ? "トゥルーピーク" : "True Peak"}
								</Button>
							) : null}
							<InfoHint
								labelFor={ja ? "波形" : "Waveform"}
								text={
									ja
										? "全チャンネルを同じ縮尺で表示します。波形は各区間の音声サンプルの最大値と最小値です。試聴すると、選択位置の前後 5 秒の波形を詳しく確認できます。"
										: "All channels share the same scale. The waveform shows signed sample extrema per interval. Audition a channel to inspect the samples within five seconds of the cursor."
								}
							/>
							{wave ? (
								<span className="ml-auto text-zinc-400">
									{ja ? "波形" : "Waveform"} {clock(wave.startMs)} –{" "}
									{clock(wave.endMs)}
								</span>
							) : null}
						</div>
					) : null}
					{first === undefined ? (
						<span className="text-zinc-400">
							{ja
								? "ピーク時刻の記録がありません。再検査で確認してください。"
								: "Recheck the file to measure channel peak times."}
						</span>
					) : null}
					<div className="divide-y divide-zinc-800">
						{rows.map(({ index, label, stats, levels }) => {
							const quiet = levels?.quietEndMs;
							const end = levels?.peakEndMs;
							const pcm = wave?.columns[index];
							const solo = ja ? `${label} だけ試聴` : `Audition ${label}`;
							return (
								<div
									key={index}
									className="grid grid-cols-[3rem_minmax(0,1fr)] items-center gap-2 py-2"
								>
									<span className="font-medium text-sm text-zinc-100">
										{label}
									</span>
									<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
										<span>
											{ja ? "サンプルピーク" : "Sample Peak"}{" "}
											{db(stats?.peakCentiDb, stats?.peakIsNegativeInfinity)}{" "}
											dBFS
										</span>
										<span>
											RMS {db(stats?.rmsCentiDb, stats?.rmsIsNegativeInfinity)}{" "}
											dBFS
										</span>
										{levels && end != null ? (
											<Button
												className="max-w-full whitespace-normal"
												size="sm"
												variant="ghost"
												type="button"
												onClick={() => seek(end - 50)}
											>
												<LocateFixed size={14} aria-hidden />
												{qualifier}
												{db(levels.peakCentiDbTp)} dBTP · {interval(end, 100)}
											</Button>
										) : levels ? (
											<span>
												{!partial &&
												stats?.peakIsNegativeInfinity &&
												stats.peakCentiDb === null
													? "−∞ dBTP"
													: ja
														? "トゥルーピークを特定できません"
														: "True Peak unavailable"}
											</span>
										) : null}
										{levels && quiet != null ? (
											<Button
												size="sm"
												type="button"
												className="max-w-full whitespace-normal"
												variant="ghost"
												onClick={() =>
													seek(Math.max(0, quiet - levels.quietMs))
												}
											>
												{ja ? "静音" : "Quiet"} {levels.quietMs / 1000} s ·{" "}
												{interval(quiet, levels.quietMs)}
											</Button>
										) : null}
										<Button
											size="sm"
											type="button"
											variant="secondary"
											aria-label={solo}
											disabled={!allowed}
											className="ml-auto"
											onClick={() => {
												beforeListen?.();
												listen((prev) => ({
													index,
													label,
													ms: at,
													attempt: (prev?.attempt ?? 0) + 1,
												}));
											}}
										>
											<Headphones size={14} aria-hidden />
											{ja ? "試聴" : "Solo"}
										</Button>
									</div>
									{from != null && to != null && to > from ? (
										<div className="col-span-2">
											<Scrubber seek={seek} domain={{ from, to }}>
												{pcm && wave ? (
													<Waveform
														label={label}
														row={pcm}
														stepMs={wave.stepMs}
														durationMs={to - from}
													/>
												) : levels && stride && windows ? (
													<Envelope
														label={label}
														values={levels.envelope}
														stride={stride}
														windows={windows}
													/>
												) : null}
												{at >= from && at <= to ? (
													<i
														className="absolute inset-y-0 border-white border-l"
														style={{
															left: `${(100 * (at - from)) / (to - from)}%`,
														}}
													/>
												) : null}
											</Scrubber>
										</div>
									) : null}
								</div>
							);
						})}
					</div>
					{!allowed ? (
						<span className="text-zinc-400">
							{ja
								? "この位置ではチャンネル別の試聴を利用できません。"
								: "Channel audition is unavailable here."}
						</span>
					) : null}
					{choice && choice.ms < previewEnd ? (
						<ChannelAudition
							key={choice.attempt}
							choice={choice}
							stream={track.stream}
							jobId={job.id}
							org={org}
							close={() => listen(undefined)}
						/>
					) : null}
					<PairLevels pairs={pairs} seek={seek} />
					<LevelSummary audio={loudness} limits={limits} />
				</div>
			) : null}
		</div>
	);
}

export function ChannelReview(props: Props) {
	const { job, track, canPreview, org, priority } = props;
	const ja = useT().locale === "ja";
	const data = useMemo(() => channelData(job, track), [job, track]);
	const video = useMemo(
		() =>
			canPreview && job.canPreviewFindings && job.objectKey
				? fileQcPlaybackVideo(job.objectKey, job.structuralProbe)
				: null,
		[canPreview, job],
	);
	if (!data)
		return (
			<p className="border-zinc-800 border-t p-3 text-xs text-zinc-400">
				{ja
					? "チャンネル別の測定値を確認できません。"
					: "Channel measurements are unavailable."}
			</p>
		);
	const end = video?.tracks.some(
		(t) => t.index === track.stream && t.channels === data.rows.length,
	)
		? Math.min(data.end, Math.round(video.durationSec * 1000))
		: 0;
	return (
		<Channels
			key={JSON.stringify([
				org,
				job.id,
				track.stream,
				track.ordinal,
				end,
				priority,
			])}
			data={data}
			previewEnd={end}
			{...props}
		/>
	);
}
