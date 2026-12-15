"use client";

import { z } from "zod";
import { InfoHint } from "@/components/ui/info-hint";
import { observationsSchema } from "@/lib/file-qc-assessment";
import { useNamespace, useT } from "@/lib/i18n/context";
import type {
	FileQcDetail,
	FileQcFindingItem as Finding,
} from "../file-qc-shared";
import { clock, reviewMetadata } from "./review-clock";
import { findingLabel, isLowLevelAudio } from "./review-label";
import { blocking, deviation, pending, reportRules } from "./review-priority";

const source = z.object({
	audio: z
		.array(
			z.object({
				codec: z.string().nullish(),
				channelLayout: z.string().nullish(),
				channels: z.int().positive().nullish(),
			}),
		)
		.optional(),
});
export function ReviewOverview({
	job,
	items,
	more,
}: {
	job: FileQcDetail;
	items: Finding[];
	more: boolean;
}) {
	const { t, locale } = useT();
	const ja = locale === "ja";
	const meta = reviewMetadata(job);
	const profile = reportRules.safeParse(job.profileSnapshot).data?.rules;
	const tracks = source.safeParse(job.structuralProbe).data?.audio;
	const audio = tracks?.[0];
	const custom =
		profile &&
		(profile.rules.length > 0 ||
			profile.ignoreRegions.headSec ||
			profile.ignoreRegions.tailSec ||
			profile.ignoreRegions.explicitRanges.length);
	const format = [
		meta.video?.width && meta.video.height
			? `${meta.video.width}×${meta.video.height}`
			: null,
		meta.video?.codec?.toUpperCase(),
		meta.fps ? `${Number(meta.fps.toFixed(3))} fps` : null,
		tracks && tracks.length > 1
			? `${tracks.length} ${ja ? "音声トラック" : "audio tracks"}`
			: [
					audio?.codec?.toUpperCase(),
					audio?.channelLayout ??
						(audio?.channels ? `${audio.channels} ch` : null),
				]
					.filter(Boolean)
					.join(" "),
		meta.durationMs != null ? clock(meta.durationMs) : null,
	].filter(Boolean);
	const counts = [
		[ja ? "エラー" : "Errors", items.filter(blocking).length, "text-rose-200"],
		[
			ja ? "警告" : "Warnings",
			items.filter((x) => x.severity === "WARN" && !x.ignoredByRegion).length,
			"text-amber-200",
		],
		[
			"Info",
			items.filter((x) => x.severity === "INFO" && !x.ignoredByRegion).length,
			"text-sky-200",
		],
	] as const;
	return (
		<div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-zinc-700 border-b bg-zinc-900 px-3 py-2 text-xs text-zinc-300 tabular-nums">
			{format.length ? (
				<span className="wrap-anywhere">{format.join("  /  ")}</span>
			) : null}
			{profile ? (
				<span className="inline-flex items-center gap-1">
					<span>{t("fileQc.profile")}</span>
					<span className="font-medium text-zinc-100">
						{t(`fileQc.standards.${profile.standardProfile}`)}
					</span>
					{custom ? (ja ? "（変更あり）" : " (custom)") : null}
					<InfoHint
						labelFor={t("fileQc.profile")}
						text={t("fileQc.profileHelp")}
					/>
				</span>
			) : null}
			{items.length > 0 ? (
				<div className="ml-auto flex flex-wrap items-center gap-x-3">
					{more ? <span>{ja ? "表示中" : "Loaded"}</span> : null}
					{counts.map(([label, count, color]) =>
						count ? (
							<span key={label} className={color}>
								{label} {count}
							</span>
						) : null,
					)}
					<span>
						{t("fileQc.review.OPEN")} {items.filter(pending).length}
					</span>
				</div>
			) : null}
		</div>
	);
}

const evidence = z.object({
	sceneReview: z.string().optional(),
	sceneEvidence: observationsSchema
		.extend({ lowLevelOverlap: z.boolean().optional() })
		.optional(),
	referenceComparison: z.object({ status: z.string() }).optional(),
});
const captions = {
	OPENING_FADE: [
		"冒頭で映像と音声がフェードインしています。",
		"The picture and sound fade in at the start.",
	],
	FREEZE_INSIDE_OPENING_FADE: [
		"冒頭のフェードに静止区間が含まれます。",
		"The freeze falls inside the opening fade.",
	],
	CINEMATIC_FADE: [
		"時刻が連続し、暗転の前後にフェードがあります。",
		"Continuous timestamps with a fade out and back in.",
	],
	EDGE_FADE: [
		"冒頭または末尾のフェードです。余白の指定を確認してください。",
		"Check the opening or closing fade against the padding limits.",
	],
	FADE_SILENCE: [
		"暗転と無音が重なっています。前後の音を確認してください。",
		"Listen across the fade and the overlapping silence.",
	],
	LOW_LEVEL_AUDIO: [
		"左右のチャンネルで小さな音を検出しました。",
		"Low-level audio was detected in both channels.",
	],
	SOUNDED_TRANSITION: [
		"暗転中も音声が続き、音量が変化しています。",
		"Audio continues during the blackout and changes in level.",
	],
	SOUNDED_BLACK: [
		"暗転中も音声が続いています。",
		"Audio continues during the blackout.",
	],
	PICTURE_SILENCE: [
		"映像が続く間に無音があります。",
		"The picture continues during silence.",
	],
	FREEZE_INSIDE_CINEMATIC_FADE: [
		"静止区間は暗転に含まれます。",
		"The freeze falls inside the fade.",
	],
	FREEZE_INSIDE_FADE_SILENCE: [
		"無音の暗転に静止区間が含まれます。",
		"A freeze falls inside a silent fade.",
	],
	FREEZE_INSIDE_SOUNDED_BLACK: [
		"静止区間は音声が続く暗転に含まれます。",
		"The freeze falls inside a blackout with continuing sound.",
	],
} as const;

const comparisons = {
	CINEMATIC_MATCH: [
		"入力と同じフェードを検出",
		"Same measured transition as input",
	],
	NEW: ["出力で新たに検出", "New in output"],
	EXTENDED: ["入力の区間を超えて検出", "Extends beyond input"],
	UNAPPROVED: ["入力の同じ区間は未承認です", "Matching input has no approval"],
	UNVERIFIED: ["入力との一致を確認できません", "Input match unverified"],
	MATCHED: ["承認済みの入力と一致", "Matches approved input"],
} as const;

export function ReviewReason({
	item,
	job,
	related,
	open,
}: {
	item: Finding;
	job: FileQcDetail;
	related: Finding[];
	open: (item: Finding) => void;
}) {
	const { locale } = useT();
	const ja = locale === "ja";
	const labels = useNamespace("fileQc").studio.rule;
	const value = deviation(item, job.profileSnapshot);
	const scene = evidence.safeParse(item.measured).data;
	const proof = scene?.sceneEvidence;
	const code = scene?.sceneReview;
	const matches =
		code === "LOW_LEVEL_AUDIO"
			? isLowLevelAudio(item) && proof?.sound === "PRESENT"
			: code !== "SOUNDED_TRANSITION" ||
				(item.ruleId === "VIDEO_BLACK" &&
					item.category === "VIDEO_DEFECT" &&
					item.severity === "INFO" &&
					proof?.sound === "PRESENT");
	const context =
		matches && code && Object.hasOwn(captions, code)
			? captions[code as keyof typeof captions][ja ? 0 : 1]
			: null;
	const overlap =
		item.ruleId === "AUDIO_SILENCE"
			? ja
				? "黒画面と重複"
				: "Black overlap"
			: proof?.lowLevelOverlap && proof.sound === "PRESENT"
				? ja
					? "低音量区間と重複"
					: "Low-level audio overlap"
				: ja
					? "無音と重複"
					: "Silent overlap";
	const diff = scene?.referenceComparison?.status;
	const precision = value?.unit === "s" ? 3 : 1;
	if (!value && !context && !proof && !related.length && !diff) return null;
	return (
		<div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-zinc-800 border-t bg-zinc-900 px-3 py-2 text-xs text-zinc-300 tabular-nums">
			{context ? <span className="text-zinc-100">{context}</span> : null}
			{diff && Object.hasOwn(comparisons, diff) ? (
				<span
					className={
						diff === "MATCHED" || diff === "CINEMATIC_MATCH"
							? "font-medium text-sky-200"
							: "font-medium text-amber-200"
					}
				>
					{comparisons[diff as keyof typeof comparisons][ja ? 0 : 1]}
				</span>
			) : null}
			{proof ? (
				<span>
					{proof.continuousPts
						? ja
							? "PTS 連続"
							: "Continuous PTS"
						: ja
							? "PTS の連続性を確認できません"
							: "PTS continuity unverified"}
					{proof.soundFade
						? ja
							? " · 音声フェード"
							: " · Audio fade"
						: proof.sound === "PRESENT"
							? ja
								? " · 音声あり"
								: " · Audio present"
							: proof.sound === "SILENT"
								? ja
									? " · 無音"
									: " · Silent"
								: ""}
					{proof.overlapMs
						? ` · ${overlap} ${(proof.overlapMs / 1000).toFixed(3)} s`
						: ""}
				</span>
			) : null}
			{value ? (
				<>
					<span className="text-zinc-100">
						{ja ? "実測" : "Measured"} {value.actual.toFixed(precision)}{" "}
						{value.unit}
					</span>
					<span>
						{ja ? (value.unit === "s" ? "検出条件" : "基準") : "Threshold"}{" "}
						{value.bound} {value.unit}
					</span>
					<span>
						{ja ? "差" : "Delta"} {value.delta > 0 ? "+" : ""}
						{value.delta.toFixed(precision)} {value.deltaUnit}
					</span>
				</>
			) : null}
			{related.length ? (
				<span className="flex flex-wrap items-center gap-x-2">
					{ja ? "同じ場面" : "Same scene"}
					{related.map((f) => (
						<button
							type="button"
							key={f.id}
							className="text-emerald-300 underline underline-offset-4"
							onClick={() => open(f)}
						>
							{findingLabel(f, labels)} {clock((f.startSec ?? 0) * 1000)}
						</button>
					))}
				</span>
			) : null}
		</div>
	);
}
