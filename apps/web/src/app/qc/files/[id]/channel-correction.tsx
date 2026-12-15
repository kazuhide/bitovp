"use client";

import { useId, useMemo, useState } from "react";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import type { FileQcDetail } from "../file-qc-shared";
import {
	type ChannelData,
	channelData,
	channelLimits,
	db,
} from "./channel-data";
import { projectGain } from "./channel-gain";
import { type ReviewTrack, reviewMetadata } from "./review-clock";

type Levels = ChannelData["loudness"];
type Limits = ReturnType<typeof channelLimits>;

function projection(audio: Levels, limits: Limits) {
	if (
		limits?.target == null ||
		limits.maximum == null ||
		audio.truePeakIsNegativeInfinity
	)
		return null;
	return projectGain({
		integrated: audio.integratedCentiLufs,
		peak: audio.truePeakCentiDbTp,
		target: limits.target,
		maximum: limits.maximum,
	});
}

export function LevelSummary({
	audio,
	limits,
	output,
}: {
	audio: Levels;
	limits: Limits;
	output?: Levels;
}) {
	const ja = useT().locale === "ja";
	const estimate = projection(audio, limits);
	const label = ja ? "ゲイン補正の試算" : "Gain estimate";
	const values = [
		{
			name: output
				? ja
					? "入力の実測値"
					: "Measured input"
				: ja
					? "実測値"
					: "Measured",
			i: db(audio.integratedCentiLufs),
			p: db(audio.truePeakCentiDbTp, audio.truePeakIsNegativeInfinity),
		},
		{
			name: ja ? "基準" : "Profile",
			i:
				limits?.target == null
					? "—"
					: `${db(limits.target)}${limits.tolerance != null ? ` ± ${limits.tolerance / 100}` : ""}`,
			p: limits?.maximum == null ? "—" : `≤ ${db(limits.maximum)}`,
		},
		...(estimate
			? [
					{
						name: `${ja ? "補正予測" : "Predicted"} (${db(estimate.gain)} dB)`,
						i: db(estimate.integrated),
						p: db(estimate.peak),
					},
				]
			: []),
		...(output
			? [
					{
						name: ja ? "出力の実測値" : "Measured output",
						i: db(output.integratedCentiLufs),
						p: db(output.truePeakCentiDbTp, output.truePeakIsNegativeInfinity),
					},
				]
			: []),
	];
	const actual = output ?? audio;
	const differences = (n: number | null, u: number | undefined | null) =>
		n != null && u != null ? db(n - u) : "—";
	return (
		<div>
			<div className="flex flex-wrap items-center gap-2 text-zinc-200">
				<span>{label}</span>
				<InfoHint
					labelFor={label}
					text={
						ja
							? "全編の平均ラウドネスを目標に、トゥルーピークの上限を超えない範囲で音量を一律に変えた場合の予測です。音声の再圧縮やチャンネル構成の変更により、出力の実測値と異なることがあります。"
							: "A constant gain aims at the integrated target and respects the true peak ceiling. Re-encoding, gating and layout changes can alter measured results."
					}
				/>
				{estimate && estimate.integrated !== limits?.target ? (
					<span className="text-amber-200">
						{ja
							? "ピーク上限により目標に届きません"
							: "Peak ceiling limits the gain"}
					</span>
				) : null}
				{!estimate ? (
					<span className="text-zinc-400">
						{ja
							? "試算に必要な測定値か基準がありません"
							: "Missing levels or limits"}
					</span>
				) : null}
			</div>
			<table className="mt-2 w-full table-fixed text-right text-xs tabular-nums">
				<thead>
					<tr className="text-zinc-400">
						<th className="w-[40%] text-left font-normal">
							{ja ? "音声" : "Audio"}
						</th>
						<th className="font-normal">Integrated (LUFS)</th>
						<th className="font-normal">True Peak (dBTP)</th>
					</tr>
				</thead>
				<tbody>
					{values.map(({ name, i, p }) => (
						<tr key={name} className="border-zinc-800 border-t">
							<th
								scope="row"
								className="wrap-anywhere py-1 text-left font-normal text-zinc-300"
							>
								{name}
							</th>
							<td>{i}</td>
							<td>{p}</td>
						</tr>
					))}
					{estimate && output ? (
						<tr className="border-zinc-800 border-t text-sky-200">
							<th scope="row" className="py-1 text-left font-normal">
								{ja ? "出力と予測の差" : "Output − prediction"}
							</th>
							<td>
								{differences(actual.integratedCentiLufs, estimate.integrated)}{" "}
								LU
							</td>
							<td>{differences(actual.truePeakCentiDbTp, estimate.peak)} dB</td>
						</tr>
					) : null}
				</tbody>
			</table>
		</div>
	);
}

function useTrack(job: FileQcDetail, side: "input" | "output") {
	const ja = useT().locale === "ja";
	const id = useId();
	const [ordinal, choose] = useState<number>();
	const tracks = useMemo(() => reviewMetadata(job).tracks, [job]);
	const selected =
		tracks.length === 1 ? tracks[0] : tracks.find((t) => t.ordinal === ordinal);
	const value = useMemo(
		() => selected && channelData(job, selected)?.loudness,
		[job, selected],
	);
	const title =
		side === "input"
			? ja
				? "入力音声"
				: "Input track"
			: ja
				? "出力音声"
				: "Output track";
	const menu =
		tracks.length > 1 ? (
			<div className="flex flex-wrap items-center gap-2">
				<label htmlFor={id}>{title}</label>
				<SelectNative
					id={id}
					className="!w-auto"
					aria-label={title}
					value={selected?.ordinal ?? ""}
					onChange={(e) =>
						choose(e.target.value === "" ? undefined : Number(e.target.value))
					}
				>
					<option value="">
						{ja ? "選択してください" : "Select a stream"}
					</option>
					{tracks.map((t: ReviewTrack) => (
						<option key={t.ordinal} value={t.ordinal}>
							{ja ? "ストリーム" : "Stream"} {t.stream}
						</option>
					))}
				</SelectNative>
				<InfoHint
					labelFor={title}
					text={
						ja
							? "同じ番組音声に対応する入力と出力を選んでください。"
							: "Choose corresponding input and output program audio."
					}
				/>
			</div>
		) : null;
	return { value, menu };
}

export function AudioCorrection({
	input,
	output,
}: {
	input: FileQcDetail;
	output: FileQcDetail;
}) {
	const a = useTrack(input, "input"),
		b = useTrack(output, "output");
	if ((!a.value && !a.menu) || (!b.value && !b.menu)) return null;
	return (
		<div className="space-y-2 border-zinc-800 border-t p-3 text-xs text-zinc-100">
			{a.menu || b.menu ? (
				<div className="flex flex-wrap gap-3">
					{a.menu}
					{b.menu}
				</div>
			) : null}
			{a.value && b.value ? (
				<LevelSummary
					audio={a.value}
					limits={channelLimits(output.profileSnapshot)}
					output={b.value}
				/>
			) : null}
		</div>
	);
}
