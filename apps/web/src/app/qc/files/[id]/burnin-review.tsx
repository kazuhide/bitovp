"use client";

import { ScanText } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { Input, SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";
import { sampleCue } from "./burnin-analysis";
import { burninCopy } from "./burnin-copy";
import { BurninEvidence } from "./burnin-evidence";
import {
	batchSize,
	type LocalScope,
	type Result,
	scanBurnin,
	type Target,
} from "./burnin-sampler";
import { clock } from "./review-clock";
import type { SubtitleTrack } from "./subtitle-track";

const regions = {
	lower: { start: 0.6, end: 1 },
	middle: { start: 0.25, end: 0.75 },
	upper: { start: 0, end: 0.4 },
	full: { start: 0, end: 1 },
};
type Region = keyof typeof regions;
type Mode = "current" | "seconds" | "interval" | "cues";
type State = "idle" | "measuring" | "complete" | "stopped" | "failed";
type Props = {
	scope: LocalScope;
	subtitles?: SubtitleTrack | null;
	current: () => number;
	seek?: (ms: number) => boolean;
};

export function BurninPanel({
	children,
	pair = false,
}: {
	children: ReactNode;
	pair?: boolean;
}) {
	const { locale } = useT(),
		m = burninCopy[locale];
	const [open, toggle] = useState(false);
	const title = pair ? m.pair : m.single;
	return (
		<section
			aria-label={title}
			className="min-w-0 border-zinc-800 border-t py-2 text-zinc-100"
		>
			<div className="flex items-center gap-1">
				<Button
					variant="ghost"
					size="sm"
					aria-expanded={open}
					onClick={() => toggle((v) => !v)}
					className="text-emerald-200"
				>
					<ScanText size={15} aria-hidden />
					{title}
				</Button>
				<InfoHint labelFor={title} text={m.help} />
			</div>
			{open ? <div className="space-y-3 px-3 py-2">{children}</div> : null}
		</section>
	);
}

function Label({
	id,
	title,
	hint,
}: {
	id: string;
	title: string;
	hint: string;
}) {
	return (
		<div className="mb-1 flex items-center gap-1 text-sm text-zinc-200">
			<label htmlFor={id}>{title}</label>
			<InfoHint labelFor={title} text={hint} />
		</div>
	);
}

export function burninReport(
	scope: LocalScope,
	region: Region,
	rows: Result[],
	digest: string | null,
	state: State,
	requested: number,
	vertical = false,
) {
	return {
		version: 1,
		kind: "local-burnin-samples",
		state,
		requested,
		region: { ...regions[region], vertical },
		sources: scope.videos.map(({ side, sha256 }) => ({ side, sha256 })),
		timed: scope.timed,
		endMs: scope.endMs,
		subtitleSha256: digest,
		samples: rows.map(({ target, observations, comparison, otherLines }) => ({
			atMs: target.at,
			cue: target.cue
				? {
						number: target.cue.number,
						from: target.cue.from,
						to: target.cue.to,
					}
				: null,
			lines: [{ observations, comparison }, ...otherLines].map((line) => ({
				observations: line.observations.map((item) => {
					if (!item) return null;
					const { reading, ...metrics } = item.metrics;
					return {
						...metrics,
						reading: reading
							? {
									assisted: reading.assisted,
									score: reading.score,
									cueScore: reading.cueScore,
								}
							: null,
					};
				}),
				comparison: line.comparison,
			})),
		})),
	};
}

function download(report: ReturnType<typeof burninReport>) {
	const url = URL.createObjectURL(
		new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
	);
	try {
		const a = document.createElement("a");
		a.download = "bitovp-burnin-samples.json";
		a.href = url;
		a.click();
	} finally {
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
}

function needsCheck({
	observations,
	comparison,
}: Result["otherLines"][number]) {
	return (
		observations.some((o) => !o?.metrics.line || o.metrics.flags.length) ||
		!!comparison?.flags.length ||
		(observations.length === 2 && !comparison)
	);
}

function Scan({ scope, subtitles, current, seek }: Props) {
	const { locale } = useT(),
		m = burninCopy[locale];
	const id = useId();
	const [region, setRegion] = useState<Region>("lower");
	const [vertical, setVertical] = useState(false);
	const [lineIndex, chooseLine] = useState(0);
	const cues = scope.timed ? subtitles?.cues : undefined;
	const [mode, setMode] = useState<Mode>(
		cues?.length ? "cues" : seek ? "current" : "seconds",
	);
	const [first, start] = useState("1");
	const [seconds, setSeconds] = useState("0");
	const [rows, setRows] = useState<Result[]>([]);
	const [count, total] = useState(0);
	const [index, choose] = useState(0);
	const [state, status] = useState<State>("idle");
	const [jumpFailed, failJump] = useState(false);
	const [next, more] = useState<number | null>(null);
	const pending = useRef<AbortController | null>(null);
	useEffect(() => () => pending.current?.abort(), []);
	const busy = state === "measuring";
	const { endMs } = scope;
	const from =
		mode === "cues" ? Number(first) - 1 : Math.round(Number(seconds) * 1000);
	const valid =
		mode === "current" ||
		(Number.isSafeInteger(from) &&
			from >= 0 &&
			(mode === "cues"
				? from < (cues?.length ?? 0)
				: seconds !== "" && from < endMs));
	const clear = () => {
		setRows([]);
		choose(0);
		chooseLine(0);
		more(null);
		status("idle");
		failJump(false);
	};
	async function run(offset: number) {
		if (pending.current) return;
		const targets: Target[] = [];
		let nextOffset: number | null = null;
		if (mode === "cues" && cues) {
			for (const cue of cues.slice(offset, offset + batchSize)) {
				const span = sampleCue({ ...cue, endMs });
				targets.push({ at: span?.at ?? cue.from, cue });
			}
			if (offset + targets.length < cues.length)
				nextOffset = offset + targets.length;
			start(String(offset + 1));
		} else if (mode === "interval") {
			let at = offset;
			for (; at < endMs && targets.length < batchSize; at += 1000)
				targets.push({ at });
			if (at < endMs) nextOffset = at;
			setSeconds(String(offset / 1000));
		} else targets.push({ at: mode === "current" ? current() : offset });
		clear();
		total(targets.length);
		status("measuring");
		const controller = new AbortController();
		pending.current = controller;
		try {
			await scanBurnin(
				scope,
				targets,
				{ ...regions[region], vertical },
				controller.signal,
				(row) => {
					if (!controller.signal.aborted) setRows((prev) => [...prev, row]);
				},
			);
			if (!controller.signal.aborted) {
				status("complete");
				more(nextOffset);
			}
		} catch {
			if (!controller.signal.aborted) status("failed");
		} finally {
			pending.current = null;
		}
	}
	const row = rows[index];
	const at = row?.target.at;
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-end gap-3">
				<div className="min-w-0">
					<Label
						id={`${id}-mode`}
						title={m.mode}
						hint={scope.timed ? m.modeHelp : m.unknownOrigin}
					/>
					<SelectNative
						id={`${id}-mode`}
						disabled={busy}
						value={mode}
						onChange={(e) => {
							clear();
							setMode(e.target.value as Mode);
						}}
					>
						{seek ? <option value="current">{m.current}</option> : null}
						<option value="seconds">{m.seconds}</option>
						<option value="interval">{m.interval}</option>
						<option value="cues" disabled={!cues?.length}>
							{m.cues}
						</option>
					</SelectNative>
				</div>
				{mode !== "current" ? (
					<label
						htmlFor={`${id}-offset`}
						className="block min-w-0 text-sm text-zinc-200"
					>
						{mode === "cues" ? m.first : m.start}
						<Input
							id={`${id}-offset`}
							type="number"
							disabled={busy}
							aria-invalid={!valid}
							className="mt-1 block w-32 tabular-nums"
							min={mode === "cues" ? 1 : 0}
							max={mode === "cues" ? cues?.length : (endMs - 1) / 1000}
							step={mode === "cues" ? 1 : 0.001}
							value={mode === "cues" ? first : seconds}
							onChange={(e) => {
								clear();
								if (mode === "cues") start(e.target.value);
								else setSeconds(e.target.value);
							}}
						/>
					</label>
				) : null}
				<div className="min-w-0">
					<Label
						id={`${id}-direction`}
						title={m.direction}
						hint={m.directionHelp}
					/>
					<SelectNative
						id={`${id}-direction`}
						value={vertical ? "vertical" : "horizontal"}
						disabled={busy}
						onChange={(e) => {
							clear();
							const columns = e.target.value === "vertical";
							setVertical(columns);
							setRegion(columns ? "full" : "lower");
						}}
					>
						<option value="horizontal">{m.horizontal}</option>
						<option value="vertical">{m.vertical}</option>
					</SelectNative>
				</div>
				<div className="min-w-0">
					<Label id={`${id}-region`} title={m.region} hint={m.regionHelp} />
					<SelectNative
						id={`${id}-region`}
						value={region}
						disabled={busy}
						onChange={(e) => {
							clear();
							setRegion(e.target.value as Region);
						}}
					>
						{(Object.keys(regions) as Region[]).map((key) => (
							<option key={key} value={key}>
								{m[key]}
							</option>
						))}
					</SelectNative>
				</div>
				{busy ? (
					<Button
						variant="secondary"
						onClick={() => {
							pending.current?.abort();
							status("stopped");
						}}
					>
						{m.stop}
					</Button>
				) : (
					<Button disabled={!valid} onClick={() => void run(from)}>
						{m.scan}
					</Button>
				)}
				{next !== null ? (
					<Button variant="secondary" onClick={() => void run(next)}>
						{m.next}
					</Button>
				) : null}
				{state !== "idle" ? (
					<span
						role="status"
						className="py-1 text-sm text-zinc-300 tabular-nums"
					>
						{state === "stopped" ? m.stopped : m.progress} {rows.length}/{count}
					</span>
				) : null}
			</div>
			{state === "failed" || jumpFailed ? (
				<p role="alert" className="text-amber-300 text-sm">
					{jumpFailed ? m.seekFailed : m.failed}
				</p>
			) : null}
			{row && at != null ? (
				<>
					<div className="flex flex-wrap items-end gap-3">
						<div className="min-w-0">
							<Label id={`${id}-scene`} title={m.scene} hint={m.sceneHelp} />
							<SelectNative
								id={`${id}-scene`}
								value={index}
								onChange={(e) => {
									choose(Number(e.target.value));
									chooseLine(0);
									failJump(false);
								}}
							>
								{rows.map((sample, i) => {
									const { target } = sample;
									const flagged = [sample, ...sample.otherLines].some(
										needsCheck,
									);
									return (
										<option value={i} key={target.cue?.number ?? target.at}>
											{flagged ? "⚠ " : ""}
											{target.cue ? `#${target.cue.number} · ` : ""}
											{clock(target.at)}
										</option>
									);
								})}
							</SelectNative>
						</div>
						{row.otherLines.length ? (
							<div className="min-w-0">
								<Label id={`${id}-line`} title={m.line} hint={m.lineHelp} />
								<SelectNative
									id={`${id}-line`}
									value={lineIndex}
									onChange={(e) => chooseLine(Number(e.target.value))}
								>
									{[row, ...row.otherLines].map((entry, i) => (
										<option value={i} key={String(i + 1)}>
											{needsCheck(entry) ? "⚠ " : ""}
											{i + 1} / {row.otherLines.length + 1}
										</option>
									))}
								</SelectNative>
							</div>
						) : null}
						{seek ? (
							<Button
								variant="secondary"
								disabled={at >= endMs || !row.observations.some(Boolean)}
								onClick={() => failJump(!seek(at))}
							>
								{m.jump}
							</Button>
						) : null}
						<div className="flex items-center gap-1">
							<Button
								variant="secondary"
								disabled={busy}
								onClick={() =>
									download(
										burninReport(
											scope,
											region,
											rows,
											mode === "cues" ? (subtitles?.digest ?? null) : null,
											state,
											count,
											vertical,
										),
									)
								}
							>
								{m.download}
							</Button>
							<InfoHint labelFor={m.download} text={m.saveHelp} />
						</div>
					</div>
					<BurninEvidence result={row} lineIndex={lineIndex} scope={scope} />
				</>
			) : null}
		</div>
	);
}

export function BurninReview(props: Props) {
	const { scope, subtitles } = props;
	const scan = (
		<Scan
			key={JSON.stringify([scope, subtitles?.digest ?? subtitles?.name])}
			{...props}
		/>
	);
	return scope.videos.length === 2 ? (
		<BurninPanel pair>{scan}</BurninPanel>
	) : (
		scan
	);
}
