"use client";

import {
	AudioLines,
	Check,
	CircleAlert,
	Download,
	FileAudio2,
	HardDrive,
	X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n/context";
import type { AdmReport } from "./adm/inspect";
import type { PcmSource } from "./adm/pcm";
import { PcmWaveform } from "./adm/pcm-waveform";

function exportReport(report: AdmReport) {
	const link = document.createElement("a");
	const url = URL.createObjectURL(
		new Blob(
			[
				JSON.stringify(
					{ scope: "ADM_TRACK_REFERENCES", version: 1, ...report },
					null,
					2,
				),
			],
			{ type: "application/json" },
		),
	);
	link.href = url;
	link.download = "bitovp-adm-tracks.json";
	link.click();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ChannelMap({ report }: { report: AdmReport }) {
	const { t } = useT();
	const [unverifiedOnly, filter] = useState(false);
	const [limit, setLimit] = useState(32);
	const rows = unverifiedOnly
		? report.tracks.filter((row) => !row.matched)
		: report.tracks;
	const canFilter = report.tracks.some((row) => !row.matched);
	return (
		<div className="min-w-0">
			<div className="flex flex-wrap items-center justify-between gap-2 pb-2">
				<h3 className="font-medium text-sm text-zinc-100">
					{t("fileQc.adm.trackMap")}{" "}
					<span className="text-zinc-400">{rows.length}</span>
				</h3>
				{canFilter ? (
					<label className="flex items-center gap-2 text-sm text-zinc-200">
						<input
							type="checkbox"
							checked={unverifiedOnly}
							onChange={(event) => {
								filter(event.target.checked);
								setLimit(32);
							}}
						/>
						{t("fileQc.adm.differences")}
					</label>
				) : null}
			</div>
			<div className="max-h-72 overflow-auto rounded-md border border-zinc-700">
				<table className="w-full whitespace-nowrap text-left text-xs">
					<thead className="sticky top-0 bg-zinc-800 text-zinc-300">
						<tr>
							{[
								t("fileQc.adm.channel"),
								"UID",
								t("fileQc.adm.track"),
								t("fileQc.adm.pack"),
								t("fileQc.adm.result"),
							].map((name) => (
								<th scope="col" key={name} className="px-3 py-2 font-medium">
									{name}
								</th>
							))}
						</tr>
					</thead>
					<tbody className="divide-y divide-zinc-800 bg-zinc-950">
						{rows.slice(0, limit).map((row, ordinal) => (
							<tr
								key={`${row.index}-${row.uid}-${ordinal}`}
								className="font-mono text-zinc-200"
							>
								<th scope="row" className="px-3 py-2 text-zinc-300">
									{String(row.index).padStart(2, "0")}
								</th>
								<td className="px-3 py-2">{row.uid}</td>
								<td className="px-3 py-2">{row.trackRef || "—"}</td>
								<td className="px-3 py-2">{row.packRef || "—"}</td>
								<td className="px-3 py-2 font-sans">
									<span
										className={
											row.matched
												? "inline-flex items-center gap-1 text-emerald-300"
												: "inline-flex items-center gap-1 text-amber-300"
										}
									>
										{row.matched ? (
											<Check aria-hidden size={14} />
										) : (
											<CircleAlert aria-hidden size={14} />
										)}
										{t(row.matched ? "fileQc.adm.yes" : "fileQc.adm.no")}
									</span>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{rows.length > limit ? (
				<Button
					size="sm"
					className="mt-2"
					variant="secondary"
					onClick={() => setLimit((n) => n + 64)}
				>
					{t("fileQc.adm.more")}
				</Button>
			) : null}
		</div>
	);
}

function AdmResults({ report, pcm }: { report: AdmReport; pcm?: PcmSource }) {
	const { t } = useT();
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div role="status">
					<Badge
						tone={
							report.status === "matched"
								? "ok"
								: report.status === "mismatch"
									? "error"
									: "warn"
						}
					>
						{t(`fileQc.adm.${report.status}`)}
					</Badge>
				</div>
				<Button
					variant="secondary"
					size="sm"
					onClick={() => exportReport(report)}
				>
					<Download size={14} aria-hidden />
					{t("fileQc.adm.download")}
				</Button>
			</div>
			<dl className="grid grid-cols-2 gap-3 border-y border-zinc-800 py-3 text-xs text-zinc-400 sm:grid-cols-4">
				{[
					["WAVE", report.container],
					[t("fileQc.adm.channels"), report.channels],
					[
						t("fileQc.adm.sampleFormat"),
						report.sampleRate && report.bitDepth
							? `${report.sampleRate / 1000} kHz / ${report.bitDepth} bit`
							: null,
					],
					[t("fileQc.adm.readBytes"), formatBytes(report.bytesRead)],
				].map(([name, value]) => (
					<div key={name}>
						<dt>{name}</dt>
						<dd className="mt-1 font-medium text-sm text-zinc-100 tabular-nums">
							{value ?? "—"}
						</dd>
					</div>
				))}
			</dl>
			{report.issues.length ? (
				<ul className="space-y-1 text-amber-300 text-sm">
					{report.issues.map((issue) => (
						<li key={issue} className="flex gap-2">
							<CircleAlert className="mt-0.5 shrink-0" size={16} aria-hidden />
							{t(`fileQc.adm.issue.${issue}`)}
						</li>
					))}
				</ul>
			) : null}
			{pcm ? <PcmWaveform source={pcm} /> : null}
			{report.tracks.length ? <ChannelMap report={report} /> : null}
			<p className="text-xs text-zinc-400">{t("fileQc.adm.scope")}</p>
		</div>
	);
}

export function AdmReview() {
	const { t } = useT();
	const title = useId();
	const chooser = useRef<HTMLInputElement>(null);
	const active = useRef<AbortController | null>(null);
	const [selection, setSelection] = useState<{
		file: File;
		report?: AdmReport;
		pcm?: PcmSource;
	} | null>(null);
	const [error, setError] = useState<"single" | "read" | null>(null);
	useEffect(() => () => active.current?.abort(), []);
	async function open(files: FileList | null) {
		active.current?.abort();
		setSelection(null);
		setError(null);
		if (!files) return;
		const file = files[0];
		if (!file || files.length !== 1) {
			setError("single");
			return;
		}
		const controller = new AbortController();
		active.current = controller;
		setSelection({ file });
		try {
			const { inspectAdmSource } = await import("./adm/inspect");
			if (controller.signal.aborted) return;
			const { report, pcm } = await inspectAdmSource(file, controller.signal);
			if (!controller.signal.aborted) setSelection({ file, report, pcm });
		} catch {
			if (!controller.signal.aborted) {
				setError("read");
				setSelection(null);
			}
		}
	}
	return (
		<section
			aria-labelledby={title}
			className="min-w-0 space-y-4 rounded-lg border border-zinc-700 bg-zinc-900 p-4"
		>
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h2
						id={title}
						className="flex items-center gap-2 font-semibold text-base text-zinc-100"
					>
						<AudioLines size={19} aria-hidden className="text-emerald-300" />
						{t("fileQc.adm.title")}
					</h2>
					<p className="mt-1 text-sm text-zinc-300">
						{t("fileQc.adm.subtitle")}
					</p>
				</div>
				<span className="flex items-center gap-1.5 text-xs text-zinc-300">
					<HardDrive size={14} aria-hidden />
					{t("fileQc.adm.privacy")}
				</span>
			</header>
			<input
				type="file"
				hidden
				ref={chooser}
				accept=".wav,.bwf,.bw64,.rf64"
				aria-label={t("fileQc.adm.browse")}
				onChange={(event) => {
					if (event.target.files?.length) void open(event.target.files);
					event.target.value = "";
				}}
			/>
			<fieldset
				aria-label={t("fileQc.adm.drop")}
				onDragOver={(event) => event.preventDefault()}
				onDrop={(event) => {
					event.preventDefault();
					void open(event.dataTransfer.files);
				}}
				className="flex flex-wrap items-center gap-3 rounded-md border border-zinc-700 border-dashed bg-zinc-950 p-4"
			>
				<FileAudio2 aria-hidden className="size-7 text-emerald-300" />
				<div className="min-w-0 flex-1 basis-36">
					<p className="wrap-anywhere font-medium text-sm text-zinc-100">
						{selection?.file.name ?? t("fileQc.adm.drop")}
					</p>
					<p className="mt-1 text-xs text-zinc-400">
						{selection
							? formatBytes(selection.file.size)
							: t("fileQc.adm.formats")}
					</p>
				</div>
				<Button size="sm" onClick={() => chooser.current?.click()}>
					{t("fileQc.adm.browse")}
				</Button>
				{selection ? (
					<Button
						variant="ghost"
						size="icon"
						aria-label={t("fileQc.adm.cancel")}
						onClick={() => void open(null)}
					>
						<X size={16} aria-hidden />
					</Button>
				) : null}
			</fieldset>
			{error ? (
				<p role="alert" className="text-red-300 text-sm">
					{t(
						error === "single" ? "fileQc.adm.single" : "fileQc.adm.issue.read",
					)}
				</p>
			) : null}
			{selection ? (
				selection.report ? (
					<AdmResults report={selection.report} pcm={selection.pcm} />
				) : (
					<p role="status" className="text-sm text-zinc-300">
						{t("fileQc.adm.inspecting")}
					</p>
				)
			) : null}
		</section>
	);
}
