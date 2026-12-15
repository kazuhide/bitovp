"use client";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useNamespace, useT } from "@/lib/i18n/context";
import type { FileQcDetail, FileQcFindingItem } from "../file-qc-shared";
import { clock } from "./review-clock";
import { pictureDifferences, reviewScenes } from "./scene-index";

export function ScenePanel({
	items,
	more,
	select,
}: {
	items: FileQcFindingItem[];
	more: boolean;
	select: (f: FileQcFindingItem) => void;
}) {
	const ja = useT().locale === "ja";
	const labels = useNamespace("fileQc").studio.rule;
	const rows = useMemo(() => reviewScenes(items), [items]);
	const [size, grow] = useState(12);
	if (!rows.length) return null;
	const total = rows.reduce((n, row) => n + 1 + row.related.length, 0);
	const title = ja
		? "黒画面・静止を場面ごとに確認"
		: "Review black frames and freezes by scene";
	return (
		<div className="border-zinc-800 border-b px-3 py-2 text-xs">
			<div className="flex items-start gap-2">
				<details className="min-w-0 flex-1">
					<summary className="cursor-pointer font-medium text-zinc-200 focus-visible:outline-2">
						{title}
						{" · "}
						{ja
							? `${rows.length} 場面（${total} 件）`
							: `${rows.length} scenes (${total} findings)`}
						{more ? " +" : ""}
					</summary>
					<ol className="mt-2 max-h-64 divide-y divide-zinc-800 overflow-y-auto">
						{rows.slice(0, size).map((row) => (
							<li
								key={row.item.id}
								className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 tabular-nums"
							>
								<button
									type="button"
									className="text-left text-emerald-200 hover:underline"
									onClick={() => select(row.item)}
								>
									{clock(row.startMs)} – {clock(row.endMs)}　
									{row.item.ruleId === "VIDEO_BLACK"
										? labels.VIDEO_BLACK
										: labels.VIDEO_FREEZE}{" "}
									· {((row.endMs - row.startMs) / 1000).toFixed(3)} s
								</button>
								{row.silent && (
									<span className="text-amber-200">
										{ja ? "無音と重複" : "Overlaps silence"}
									</span>
								)}
								{row.related.map((f) => (
									<button
										type="button"
										className="text-sky-200 hover:underline"
										key={f.item.id}
										onClick={() => select(f.item)}
									>
										{labels.VIDEO_FREEZE} {clock(f.startMs)} – {clock(f.endMs)}
									</button>
								))}
							</li>
						))}
					</ol>
					{rows.length > size && (
						<Button
							size="sm"
							variant="ghost"
							type="button"
							onClick={() => grow((n) => n + 30)}
						>
							{ja ? "さらに表示" : "Show more"}
						</Button>
					)}
				</details>
				<InfoHint
					labelFor={title}
					text={
						ja
							? "読み込んだ指摘のうち、無音と重なる場面、長い場面の順です。黒画面に収まる静止は同じ行にまとめ、確認結果は個別に記録します。"
							: "Loaded findings with overlapping silence come first, then longer scenes. Contained freezes share a row with black frames. Review each separately."
					}
				/>
			</div>
		</div>
	);
}

export function SceneDifferences({
	input,
	output,
	select,
}: {
	input: FileQcDetail;
	output: FileQcDetail;
	select?: (f: FileQcFindingItem) => void;
}) {
	const ja = useT().locale === "ja";
	const labels = useNamespace("fileQc").studio.rule;
	const rows = useMemo(
		() => pictureDifferences(input, output),
		[input, output],
	);
	const [size, grow] = useState(16);
	const label = ja ? "黒画面・静止の時間差" : "Black and freeze differences";
	if (!rows) return null;
	return (
		<div className="flex items-start gap-2 border-zinc-800 border-t p-3 text-xs">
			<details className="min-w-0 flex-1">
				<summary className="cursor-pointer font-medium text-zinc-200">
					{label}
					{" · "}
					{ja ? "出力のみ" : "Output only"}{" "}
					{rows.filter((x) => x.side === "B").length} ·{" "}
					{ja ? "入力のみ" : "Input only"}{" "}
					{rows.filter((x) => x.side === "A").length}
				</summary>
				<ul className="mt-2 max-h-60 divide-y divide-zinc-800 overflow-auto">
					{rows.slice(0, size).map((r) => {
						const label =
							r.kind === "black" ? labels.VIDEO_BLACK : labels.VIDEO_FREEZE;
						const target =
							r.side === "B" && select
								? output.findings.find(
										(f) =>
											f.ruleId ===
												(r.kind === "black" ? "VIDEO_BLACK" : "VIDEO_FREEZE") &&
											f.category === "VIDEO_DEFECT" &&
											f.startSec != null &&
											f.endSec != null &&
											Math.round(f.startSec * 1000) < r.endMs &&
											Math.round(f.endSec * 1000) > r.startMs,
									)
								: null;
						return (
							<li
								key={r.side + r.kind + r.startMs}
								className="flex flex-wrap items-center gap-2 py-1.5 tabular-nums"
							>
								<span
									className={r.side === "B" ? "text-amber-200" : "text-sky-200"}
								>
									{r.side} · {label}
								</span>
								{clock(r.startMs)} – {clock(r.endMs)}　
								{((r.endMs - r.startMs) / 1000).toFixed(3)} s
								{target && select && (
									<button
										type="button"
										className="text-emerald-300 underline"
										onClick={() => select(target)}
									>
										{ja ? "出力の指摘を開く" : "Open output finding"}
									</button>
								)}
							</li>
						);
					})}
				</ul>
				{rows.length > size && (
					<Button
						variant="ghost"
						size="sm"
						type="button"
						onClick={() => grow((n) => n + 30)}
					>
						{ja ? "さらに表示" : "Show more"}
					</Button>
				)}
			</details>
			<InfoHint
				labelFor={label}
				text={
					ja
						? "先頭から同じ時刻で比べ、片側だけで検出した区間を表示します。編集点や検出条件の違いも含むため、映像で確認してください。"
						: "These intervals were detected on only one side at the same elapsed time. Edits or different detection thresholds can also cause differences. Check the picture."
				}
			/>
		</div>
	);
}
