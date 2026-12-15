"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { IntervalTransport } from "@/app/qc/[id]/banding-interval-player";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import type { FileQcDetail } from "../file-qc-shared";
import { type fileProof, verifiedLocalFile } from "./pair-review-data";
import { clock, intervalOf } from "./review-clock";
import { PairedVideo } from "./review-video-comparison";

type Proof = NonNullable<ReturnType<typeof fileProof>>;
type Selection = {
	file: File;
	stage: "checking" | "verified" | "failed" | "mismatch";
	progress: number;
	url?: string;
};
function useLocalFile({ sha256, size }: Proof) {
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
function FileControl({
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
	black,
	more,
}: {
	input: Proof;
	output: Proof;
	endMs: number;
	black: FileQcDetail["findings"];
	more: boolean;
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
	const marks = black
		.flatMap((item) => {
			if (item.category !== "VIDEO_DEFECT" || item.ruleId !== "VIDEO_BLACK")
				return [];
			const mark = intervalOf(item, endMs);
			return mark ? [{ id: item.id, ms: mark.from }] : [];
		})
		.sort((a, b) => a.ms - b.ms);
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
						onPosition={noop}
						reload={noop}
					/>
					{marks.length ? (
						<div className="flex flex-wrap items-center gap-1 text-xs text-zinc-300">
							<span>
								{t("fileQc.videoCompare.inputShort")} ·{" "}
								{t("fileQc.pairReview.nextBlack")}
								{more ? ` · ${t("fileQc.pairReview.scope")}` : null}
							</span>
							{marks.map((mark) => (
								<Button
									variant="secondary"
									size="sm"
									className="font-mono"
									key={mark.id}
									onClick={() => transport.current?.seek(mark.ms / 1000)}
								>
									{clock(mark.ms)}
								</Button>
							))}
						</div>
					) : null}
				</>
			) : null}
		</div>
	);
}
