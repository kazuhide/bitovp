"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IntervalTransport } from "@/app/qc/[id]/banding-interval-player";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import { BurninReview } from "./burnin-review";
import { type fileProof, verifiedLocalFile } from "./pair-review-data";
import { clock } from "./review-clock";
import { PairedVideo } from "./review-video-comparison";
import type { SubtitleTrack } from "./subtitle-track";

type Proof = NonNullable<ReturnType<typeof fileProof>>;
type Selection = {
	file: File;
	stage: "checking" | "verified" | "failed" | "mismatch";
	progress: number;
	url?: string;
};
export function useLocalFile({ sha256, size }: Proof) {
	const control = useRef<HTMLInputElement>(null);
	const [file, choose] = useState<File>();
	const [selection, set] = useState<Selection>();
	useEffect(() => {
		if (!file) {
			set(undefined);
			return;
		}
		const controller = new AbortController();
		const { signal } = controller;
		let url: string | undefined;
		set({ file, stage: "checking", progress: 0 });
		void verifiedLocalFile(file, sha256, size, signal, (progress) =>
			set({ file, stage: "checking", progress }),
		)
			.then((ok) => {
				if (signal.aborted) return;
				if (ok) url = URL.createObjectURL(file);
				set({ file, stage: ok ? "verified" : "mismatch", progress: 100, url });
			})
			.catch(() => {
				if (!signal.aborted) set({ file, stage: "failed", progress: 0 });
			});
		return () => {
			controller.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [file, sha256, size]);
	return {
		control,
		clear: () => {
			if (control.current) control.current.value = "";
			choose(undefined);
		},
		choose,
		selection: file && selection?.file === file ? selection : undefined,
	};
}
export function FileControl({
	label,
	field,
}: {
	label: string;
	field: ReturnType<typeof useLocalFile>;
}) {
	const { t } = useT();
	const { selection, choose } = field;
	return (
		<div className="min-w-0 space-y-1">
			<label className="block text-xs text-zinc-200">
				{label}
				<input
					ref={field.control}
					type="file"
					accept="video/*,.mkv,.mov,.mp4,.m4v"
					className="mt-1 block w-full min-w-0 rounded border border-zinc-700 p-1 file:mr-2 file:cursor-pointer file:rounded file:bg-zinc-700 file:px-2 file:py-1 file:text-white focus-visible:outline-emerald-300"
					onChange={(event) => {
						const file = event.currentTarget.files?.[0];
						choose(file);
					}}
				/>
			</label>
			{selection ? (
				<p
					role={
						selection.stage === "failed" || selection.stage === "mismatch"
							? "alert"
							: "status"
					}
					className={`wrap-anywhere text-xs ${selection.url ? "text-emerald-300" : selection.stage === "checking" ? "text-zinc-300" : "text-amber-200"}`}
				>
					{t(`fileQc.pairReview.${selection.stage}`, {
						progress: selection.progress,
					})}
				</p>
			) : null}
		</div>
	);
}
const noop = () => {};
export function PairedLocalVideo({
	input,
	output,
	endMs,
	marks,
	subtitles,
	timed,
}: {
	input: Proof;
	output: Proof;
	endMs: number;
	marks: number[];
	subtitles?: SubtitleTrack | null;
	timed: boolean;
}) {
	const { t } = useT();
	const [split, setSplit] = useState(true);
	const transport = useRef<IntervalTransport>(null);
	const a = useLocalFile(input);
	const b = useLocalFile(output);
	const left = a.selection?.url,
		right = b.selection?.url;
	const pair = useMemo(
		() =>
			left && right
				? {
						input: left,
						output: right,
						range: { startSeconds: 0, endSeconds: endMs / 1000 },
						frameGrid: null,
					}
				: null,
		[left, right, endMs],
	);
	const [visible, show] = useState(24);
	const spot = useRef(0);
	const remember = useCallback((s: number) => {
		spot.current = Math.floor(s * 1000);
	}, []);
	return (
		<div className="space-y-3 border-zinc-700 border-t bg-zinc-950 px-3 py-3">
			<p className="text-xs text-zinc-300">
				{t("fileQc.pairReview.localHelp")}
			</p>
			<div className="grid min-w-0 gap-3 sm:grid-cols-2">
				<FileControl label={t("fileQc.videoCompare.input")} field={a} />
				<FileControl label={t("fileQc.videoCompare.output")} field={b} />
			</div>
			<div className="flex flex-wrap items-center justify-between gap-2">
				{pair ? (
					<div className="flex flex-wrap gap-1">
						{[true, false].map((sideBySide) => (
							<Button
								key={String(sideBySide)}
								size="sm"
								variant="ghost"
								aria-pressed={split === sideBySide}
								className="aria-pressed:bg-zinc-700"
								onClick={() => setSplit(sideBySide)}
							>
								{t(
									sideBySide
										? "fileQc.videoCompare.split"
										: "fileQc.videoCompare.wipe",
								)}
							</Button>
						))}
					</div>
				) : null}
				{a.selection || b.selection ? (
					<Button
						variant="secondary"
						size="sm"
						onClick={() => {
							a.clear();
							b.clear();
						}}
					>
						{t("fileQc.pairReview.clear")}
					</Button>
				) : null}
			</div>
			{pair ? (
				<>
					<PairedVideo
						key={JSON.stringify([left, right, endMs])}
						local
						split={split}
						start={0}
						end={endMs / 1000}
						data={pair}
						transport={transport}
						onPosition={remember}
						reload={noop}
					/>
					<BurninReview
						key={JSON.stringify([pair.input, pair.output, endMs, timed])}
						scope={{
							timed,
							endMs,
							videos: [
								{ side: "input", url: pair.input, sha256: input.sha256 },
								{ side: "output", url: pair.output, sha256: output.sha256 },
							],
						}}
						subtitles={subtitles}
						current={() => spot.current}
						seek={(ms) => transport.current?.seek(ms / 1000) ?? false}
					/>
					{marks.length ? (
						<div className="flex flex-wrap items-center gap-1 text-xs text-zinc-300">
							<span>
								{t("fileQc.videoCompare.inputShort")} ·{" "}
								{t("fileQc.pairReview.nextBlack")}
							</span>
							{marks.slice(0, visible).map((ms) => (
								<Button
									variant="secondary"
									size="sm"
									className="font-mono"
									key={ms}
									onClick={() => transport.current?.seek(ms / 1000)}
								>
									{clock(ms)}
								</Button>
							))}
							{visible < marks.length ? (
								<Button
									size="sm"
									variant="ghost"
									onClick={() => show((n) => n + 24)}
								>
									{t("fileQc.more")}
								</Button>
							) : null}
						</div>
					) : null}
				</>
			) : null}
		</div>
	);
}
