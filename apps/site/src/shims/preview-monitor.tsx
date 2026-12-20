import {
	type ComponentProps,
	useEffect,
	useEffectEvent,
	useState,
} from "react";
import { useTimelineLabels } from "@/app/vod/new/input-timeline/labels";
import type { PreviewMonitor as WebMonitor } from "@/app/vod/new/input-timeline/preview-monitor";
import { formatTime } from "@/app/vod/new/input-timeline/timeline-state";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useLocalGpuAllows } from "@/lib/feature-flags/context";
import { useT } from "@/lib/i18n/context";
import { IllustratedScene } from "../demo/illustrated-scene";
import { DEMO_TEXT } from "../demo/text";
import { type DemoIllustration, frameAt } from "../demo/vod-input-samples";

function Frame({ video, audio }: ReturnType<typeof frameAt>) {
	return (
		<>
			{video?.scene === "title" ? (
				<div className="grid h-full w-full place-content-center bg-emerald-950">
					<strong className="border-emerald-400 border-y py-2 font-mono text-2xl text-emerald-100">
						bitovp
					</strong>
				</div>
			) : video?.scene === "harbor" || video?.scene === "studio" ? (
				<IllustratedScene
					sample={video.scene}
					shot={Math.floor(video.sourceMs / 2000) % 5}
				/>
			) : audio ? (
				<svg
					aria-hidden="true"
					viewBox="0 0 320 180"
					className="w-full text-emerald-400"
				>
					{Array.from({ length: 32 }, (_, index) => {
						const x = 35 + index * 8;
						const height = Math.round(3 + 30 * Math.sin(x / 7) ** 2);
						return (
							<path
								key={x}
								d={`M${x} ${90 - height}v${height * 2}`}
								stroke="currentColor"
								strokeWidth="4"
								opacity={x <= 35 + (248 * audio.sourceMs) / 10000 ? 1 : 0.35}
							/>
						);
					})}
				</svg>
			) : null}
			<div className="absolute inset-x-0 bottom-0 flex flex-wrap justify-between gap-x-2 bg-zinc-950/85 px-2 py-1 font-mono text-xs text-zinc-100">
				{video && <span className="truncate">V1 · {video.name}</span>}
				{audio && audio.name !== video?.name && (
					<span className="truncate">A1 · {audio.name}</span>
				)}
			</div>
		</>
	);
}

// The site requests only a simulated edit list, never a media URL.
export function PreviewMonitor({
	task,
	stale,
	pending,
	mode,
	positionMs,
	durationMs,
	whole,
	fullAllowed,
	onMode,
	onPosition,
	onSeek,
	onWhole,
	onError,
}: ComponentProps<typeof WebMonitor>) {
	const allowed = useLocalGpuAllows("PREVIEW");
	const labels = useTimelineLabels();
	const { locale, t } = useT();
	const range =
		allowed && task?.status === "SUCCEEDED" ? task.result?.preview : undefined;
	const id = range && task?.id;
	const [loaded, setLoaded] = useState<{
		id: string;
		illustration: DemoIllustration;
	}>();
	const [playing, setPlaying] = useState(false);
	const fail = useEffectEvent(onError);
	useEffect(() => {
		if (!id) return;
		const abort = new AbortController();
		apiFetch<DemoIllustration>(`/api/vod/input-previews/${id}/illustration`, {
			signal: abort.signal,
		})
			.then((illustration) => {
				if (!abort.signal.aborted) setLoaded({ id, illustration });
			})
			.catch(() => {
				if (!abort.signal.aborted) fail();
			});
		return () => abort.abort();
	}, [id]);
	const ready =
		range && loaded?.id === id && !stale ? loaded?.illustration : undefined;
	const start = range?.startMs ?? 0;
	const last = Math.max(start, start + (range?.durationMs ?? 0) - 1);
	const position = Math.min(last, Math.max(start, positionMs));
	const tick = useEffectEvent((elapsed: number) => {
		if (!ready) return;
		const next = Math.min(last, position + elapsed);
		onPosition(next);
		if (next === last) setPlaying(false);
	});
	useEffect(() => {
		if (!ready) {
			setPlaying(false);
			return;
		}
		if (!playing) return;
		let previous = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			tick(Math.round(now - previous));
			previous = now;
		}, 100);
		return () => clearInterval(timer);
	}, [playing, ready]);
	const source = mode === "source";
	return (
		<section className="min-w-0 space-y-2" aria-label={labels.preview}>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap gap-1">
					{(["source", "sequence"] as const).map((value) => (
						<Button
							key={value}
							size="sm"
							variant={mode === value ? "secondary" : "ghost"}
							aria-pressed={mode === value}
							onClick={() => onMode(value)}
						>
							{labels[value]}
						</Button>
					))}
					<Button
						size="sm"
						variant="ghost"
						data-preview-play
						aria-label={labels.play}
						aria-pressed={playing}
						disabled={!ready}
						onClick={() => {
							if (!playing && position === last) onPosition(start);
							setPlaying(!playing);
						}}
					>
						{playing ? "Ⅱ" : "▶"}
					</Button>
				</div>
				<span role="status" className="text-xs text-zinc-400">
					{allowed &&
						(pending
							? labels.updating
							: stale
								? labels.stale
								: ready
									? labels.ready
									: null)}
				</span>
			</div>
			<div className="relative flex aspect-video items-center justify-center overflow-hidden rounded border border-zinc-800 bg-zinc-950">
				{ready ? (
					<Frame {...frameAt(ready, position)} />
				) : (
					<p className="max-w-sm px-4 text-center text-sm text-zinc-300">
						{!allowed
							? t("localGpu.preview")
							: pending
								? labels.updating
								: stale
									? labels.stale
									: labels.preview}
					</p>
				)}
			</div>
			{allowed && (
				<p className="text-xs text-zinc-400">
					{DEMO_TEXT[locale].timelinePreviewNotice}
				</p>
			)}
			{(source || ready) && (
				<input
					type="range"
					className="block w-full accent-emerald-400"
					aria-label={source ? labels.sourcePosition : labels.preview}
					aria-valuetext={formatTime(source ? positionMs : position)}
					min={source ? 0 : start}
					max={source ? Math.max(0, durationMs - 1) : last}
					step={1}
					value={source ? positionMs : position}
					disabled={!allowed || !durationMs}
					onChange={(event) => {
						const next = Number(event.target.value);
						if (source) onSeek(next);
						else onPosition(next);
					}}
				/>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
				<span className="tabular-nums">
					{ready ? `${formatTime(position)} / ${formatTime(last + 1)}` : "—"}
				</span>
				<label
					className="flex items-center gap-2"
					title={!fullAllowed ? labels.fullLimit : undefined}
				>
					<input
						type="checkbox"
						className="accent-emerald-500"
						checked={whole && fullAllowed}
						disabled={!allowed || !fullAllowed}
						onChange={(event) => onWhole(event.target.checked)}
					/>
					{labels.whole}
				</label>
			</div>
		</section>
	);
}
