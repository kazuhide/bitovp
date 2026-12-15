"use client";
import { Download, FolderOpen, ListVideo } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { clock } from "./[id]/review-clock";
import {
	inspectPackage,
	issueCode,
	type PackageReport,
	packageFolder,
} from "./package-inspection";
import { decodeSegment } from "./package-media";
import type { PackageProblem } from "./package-types";

const problems: Record<PackageProblem, [string, string]> = {
	invalid: ["マニフェストの記述に誤りがあります", "Invalid manifest"],
	unsupported: ["この形式は検査できません", "Unsupported manifest feature"],
	limit: [
		"検査できる件数・サイズの上限を超えました",
		"Inspection limit exceeded",
	],
	live: ["ライブ配信は対象外です", "Live stream"],
	timeline: ["時刻に空きや重なりがあります", "Gap or overlap in the timeline"],
	duration: ["再生時間が一致しません", "Invalid or mismatched duration"],
	encrypted: [
		"暗号化のため中身は未検査です",
		"Encrypted media, contents not inspected",
	],
	outside: [
		"フォルダー内の参照を特定できません",
		"Reference outside the package or ambiguous",
	],
	missing: ["参照先のファイルがありません", "Referenced file missing"],
	empty: ["ファイルが空です", "Empty file"],
	range: [
		"読み取り範囲が重複しているか、ファイルの範囲外です",
		"Overlapping or invalid byte range",
	],
	alignment: [
		"切り替え位置が他の画質と異なります",
		"Rendition boundaries differ",
	],
	unsupportedMedia: [
		"このメディア形式は未検査です",
		"Media format not inspected",
	],
	badMedia: ["メディアの構成に誤りがあります", "Invalid media structure"],
	unreadable: ["ファイルを読み取れません", "File cannot be read"],
	ambiguous: ["参照先を一つに絞れません", "Ambiguous or duplicate reference"],
	noManifest: [
		"HLS または DASH のマニフェストが見つかりません",
		"No HLS or DASH manifest found",
	],
	incomplete: ["検査できるトラックがありません", "No track could be inspected"],
	discontinuity: [
		"映像または音声の切り替わりを確認してください",
		"Check the declared discontinuity",
	],
};
type Playback = "decoded" | "unavailable" | "failed";
type Results = Record<string, Playback>;
function download(path: string, report: PackageReport, playback: Results) {
	const data = {
		version: 1,
		scope: "LOCAL_VOD_PACKAGE",
		manifest: path,
		issueCount: report.count,
		issues: report.issues,
		tracks: report.tracks.map(({ samples, ...track }, i) => ({
			...track,
			samples: samples.map((s) => ({
				atUs: s.atUs,
				status: playback[[i, s.atUs].join("/")] ?? "not_tested",
			})),
		})),
	};
	const link = document.createElement("a");
	link.download = "bitovp-package-qc.json";
	const url = URL.createObjectURL(
		new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
	);
	link.href = url;
	link.click();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function PackageReview() {
	const ja = useT().locale === "ja";
	const [folder, select] = useState<ReturnType<typeof packageFolder>>();
	const [path, choose] = useState("");
	const [report, set] = useState<PackageReport>();
	const [failure, problem] = useState<PackageProblem>();
	const [progress, update] = useState("");
	const [playback, played] = useState<Results>({});
	const current = useRef<AbortController | null>(null);
	const picker = useRef<HTMLInputElement | null>(null);
	const id = useId();
	const busy = !!progress;
	useEffect(
		() => () => {
			current.current?.abort();
		},
		[],
	);
	function stop() {
		current.current?.abort();
		current.current = null;
		update("");
	}
	function reset() {
		stop();
		set(undefined);
		problem(undefined);
		played({});
	}
	function read(files: File[]) {
		if (!files.length) return;
		reset();
		select(undefined);
		choose("");
		try {
			const next = packageFolder(files);
			select(next);
			choose(next.manifests.length === 1 ? (next.manifests[0] ?? "") : "");
		} catch (e) {
			problem(issueCode(e));
		}
	}
	async function run(decode: boolean) {
		if (!folder || !path || current.current) return;
		const controller = new AbortController(),
			signal = controller.signal;
		current.current = controller;
		problem(undefined);
		played({});
		update(ja ? "検査中" : "Inspecting");
		try {
			if (decode && report) {
				const samples = report.tracks.flatMap((track, i) =>
					track.samples.map((s) => ({ i, s, kind: track.kind })),
				);
				for (const [j, { i, s, kind }] of samples.entries()) {
					signal.throwIfAborted();
					update(
						(ja ? "再生確認 " : "Decoding ") +
							[j + 1, samples.length].join("/"),
					);
					const result = await decodeSegment(s.init, s.media, signal, kind);
					signal.throwIfAborted();
					played((old) => ({ ...old, [[i, s.atUs].join("/")]: result }));
				}
			} else {
				set(undefined);
				const result = await inspectPackage(folder, path, signal, (n, m) => {
					if (!signal.aborted) update([n, m].join("/"));
				});
				if (!signal.aborted) set(result);
			}
		} catch (e) {
			if (!signal.aborted) problem(issueCode(e));
		} finally {
			if (current.current === controller) stop();
		}
	}
	const manifest = ja ? "マニフェスト" : "Manifest";
	const title = ja ? "配信ファイルの検査" : "Package inspection";
	const playbackLabel = ja ? "抜き取り再生" : "Sample playback";
	const samples = report?.tracks.some((t) => t.samples.length);
	return (
		<section
			className="min-w-0 space-y-3 rounded-lg border border-zinc-800 bg-zinc-950 p-4 text-sm text-zinc-200"
			aria-labelledby={id}
		>
			<header className="flex flex-wrap items-center gap-2">
				<ListVideo size={16} aria-hidden />
				<h2 className="font-medium" id={id}>
					{title}
				</h2>
				<InfoHint
					labelFor={title}
					text={
						ja
							? "HLS・DASH の VOD 一式を含むフォルダーを選びます。この端末で参照先、時間の連続性、セグメントの構成を確認します。外部 URL や復号鍵にはアクセスしません。納品の承認には使いません。"
							: "Select a local HLS or DASH VOD folder. Checks references, timing and segment structure on this device. No remote URLs or keys are fetched. This check cannot authorize delivery."
					}
				/>
			</header>
			<div className="flex min-w-0 flex-wrap items-end gap-2">
				<input
					type="file"
					hidden
					multiple
					ref={picker}
					onChange={(e) => {
						read(Array.from(e.currentTarget.files ?? []));
						e.currentTarget.value = "";
					}}
				/>
				<Button
					size="sm"
					variant="secondary"
					disabled={busy}
					onClick={() => {
						if (picker.current) {
							picker.current.webkitdirectory = true;
							picker.current.click();
						}
					}}
				>
					<FolderOpen aria-hidden size={15} />
					{ja ? "フォルダーを選択" : "Choose folder"}
				</Button>
				{folder ? (
					<div className="min-w-0 flex-auto basis-52 space-y-1">
						<div className="flex items-center gap-1">
							<label
								className="text-xs text-zinc-400"
								htmlFor={`${id}-manifest`}
							>
								{manifest}
							</label>
							<InfoHint
								labelFor={manifest}
								text={
									ja
										? "画質間の切り替えを調べるには、画質ごとのプレイリストをまとめた親の m3u8 か MPD を選んでください。"
										: "Choose the master playlist or MPD to compare variants."
								}
							/>
						</div>
						<SelectNative
							id={`${id}-manifest`}
							value={path}
							disabled={busy}
							onChange={(e) => {
								reset();
								choose(e.target.value);
							}}
						>
							{!path ? (
								<option value="">
									{ja ? "選択してください" : "Choose a manifest"}
								</option>
							) : null}
							{folder.manifests.map((item) => (
								<option key={item} value={item}>
									{item}
								</option>
							))}
						</SelectNative>
					</div>
				) : null}
				{busy ? (
					<>
						<span role="status" className="tabular-nums">
							{progress}
						</span>
						<Button variant="secondary" size="sm" onClick={stop}>
							{ja ? "中止" : "Cancel"}
						</Button>
					</>
				) : folder ? (
					<Button size="sm" disabled={!path} onClick={() => void run(false)}>
						{ja ? "検査を開始" : "Inspect"}
					</Button>
				) : null}
			</div>
			{failure ? (
				<p role="alert" className="text-amber-300">
					{problems[failure][ja ? 0 : 1]}
				</p>
			) : null}

			{report ? (
				<div className="min-w-0 space-y-2">
					<div className="flex flex-wrap items-center gap-2">
						<strong
							role="status"
							className={report.count ? "text-amber-300" : "text-emerald-300"}
						>
							{report.count
								? ja
									? `要確認 ${report.count} 件`
									: `${report.count} to check`
								: ja
									? "構成に問題なし"
									: "Structure checks passed"}
						</strong>
						{samples ? (
							<>
								<Button
									variant="secondary"
									size="sm"
									disabled={busy}
									onClick={() => void run(true)}
								>
									{playbackLabel}
								</Button>
								<InfoHint
									labelFor={playbackLabel}
									text={
										ja
											? "各トラックの先頭・中央・最後をこのブラウザーでデコードします。全編の再生や画質の判定は含みません。"
											: "Decode the first, middle and final segment of each track locally. This does not establish full playback or picture quality."
									}
								/>
							</>
						) : null}
						<Button
							variant="ghost"
							size="sm"
							disabled={busy}
							onClick={() => download(path, report, playback)}
						>
							<Download size={15} aria-hidden />
							{ja ? "結果を保存" : "Save results"}
						</Button>
					</div>
					{report.count > 0 ? (
						<div className="max-h-64 space-y-1 overflow-y-auto text-xs">
							{report.issues.map((v, i) => (
								<div
									className="grid gap-1 rounded bg-amber-950/20 px-2 py-1.5 sm:grid-cols-2"
									key={[v.path, v.code, i].join("/")}
								>
									<span className="wrap-anywhere font-mono text-zinc-300">
										{v.path}
										{v.atUs != null ? ` · ${clock(v.atUs / 1000)}` : null}
									</span>
									<span className="text-amber-200">
										{problems[v.code][ja ? 0 : 1]}
									</span>
								</div>
							))}
							{report.count > report.issues.length ? (
								<span>
									{ja
										? "先頭 200 件を表示・保存"
										: "First 200 shown and exported"}
								</span>
							) : null}
						</div>
					) : null}
					<div className="divide-y divide-zinc-800 text-xs">
						{report.tracks.map((track, i) => (
							<div
								className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2"
								key={[track.id, i].join("/")}
							>
								<span className="wrap-anywhere min-w-0 grow basis-40 font-mono">
									{path.toLowerCase().endsWith(".mpd") ? (
										<span className="mr-2 font-sans text-zinc-400">
											{track.kind === "video"
												? ja
													? "映像"
													: "Video"
												: track.kind === "audio"
													? ja
														? "音声"
														: "Audio"
													: ja
														? "字幕"
														: "Text"}
										</span>
									) : null}
									{track.periodIndex !== undefined ? (
										<span className="mr-2 font-sans text-zinc-400">
											{ja ? "区間" : "Period"} {track.periodIndex + 1} ·{" "}
											{clock((track.periodStartUs ?? 0) / 1000)}
										</span>
									) : null}
									{track.id}
								</span>
								<span className="tabular-nums text-zinc-400">
									{clock(track.durationUs / 1000)} ·{" "}
									{ja ? "検査済み" : "Checked"} {track.checked}/{track.count}
								</span>
								<div className="flex flex-wrap gap-x-3 gap-y-1">
									{track.samples.map((s) => {
										const status = playback[[i, s.atUs].join("/")];
										const label =
											status === "decoded"
												? ja
													? "再生可"
													: "Decoded"
												: status === "failed"
													? ja
														? "再生エラー"
														: "Failed"
													: status === "unavailable"
														? ja
															? "再生未対応"
															: "Unavailable"
														: ja
															? "未再生"
															: "Not played";
										return (
											<span
												key={s.atUs}
												className={
													status === "decoded"
														? "text-emerald-300"
														: status
															? "text-amber-300"
															: "text-zinc-400"
												}
											>
												{clock(s.atUs / 1000)} {label}
											</span>
										);
									})}
								</div>
							</div>
						))}
					</div>
				</div>
			) : null}
		</section>
	);
}
export function PackageToggle({
	open,
	toggle,
}: {
	open: boolean;
	toggle: () => void;
}) {
	return (
		<Button variant="secondary" size="sm" aria-expanded={open} onClick={toggle}>
			<ListVideo aria-hidden size={15} />
			{"HLS / DASH"}
		</Button>
	);
}
