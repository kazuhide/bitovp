"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import { includeSample } from "../review-delta";
import { clock } from "./review-clock";

const maxBytes = 1_048_576;
const name = (v: DataView, i: number) =>
	String.fromCharCode(
		v.getUint8(i),
		v.getUint8(i + 1),
		v.getUint8(i + 2),
		v.getUint8(i + 3),
	);

/** Signed min/max from the actual mono waveform. Never draw a symmetric
 * waveform from a peak or interpolate the source from the channel meter. */
export function auditionWave(buffer: ArrayBuffer) {
	if (buffer.byteLength < 46 || buffer.byteLength > maxBytes) return null;
	const v = new DataView(buffer);
	const n = (i: number) => v.getUint32(i, true);
	const s = (i: number) => v.getUint16(i, true);
	if (
		name(v, 0) !== "RIFF" ||
		n(4) + 8 !== v.byteLength ||
		name(v, 8) !== "WAVE"
	)
		return null;
	let start = 0,
		length = 0,
		fmt = false;
	for (let i = 12; i < v.byteLength; ) {
		if (i + 8 > v.byteLength) return null;
		const tag = name(v, i),
			size = n(i + 4);
		i += 8;
		if (i + size + (size % 2) > v.byteLength) return null;
		if (tag === "fmt ") {
			if (
				fmt ||
				size < 16 ||
				s(i) !== 1 ||
				s(i + 2) !== 1 ||
				n(i + 4) !== 48000 ||
				n(i + 8) !== 96000 ||
				s(i + 12) !== 2 ||
				s(i + 14) !== 16
			)
				return null;
			fmt = true;
		} else if (tag === "data") {
			if (start || !fmt || size < 2 || size % 2 || size > 960000) return null;
			start = i;
			length = size / 2;
		}
		i += size + (size % 2);
	}
	if (!length) return null;
	const width = Math.min(768, length);
	const bins: { min: number; max: number }[] = [];
	for (let i = 0; i < length; i++) {
		const x = Math.floor((i * width) / length);
		bins[x] = includeSample(bins[x], v.getInt16(start + i * 2, true));
	}
	const y = (sample: number) => (50 - (sample / 32768) * 50).toFixed(2);
	return {
		durationMs: Math.round(length / 48),
		width,
		path: bins.map((b, i) => `M${i + 0.5} ${y(b.max)}V${y(b.min)}`).join(""),
	};
}

export type ListenAt = { index: number; label: string; ms: number };
type AudioPreview = {
	url: string;
	wave: NonNullable<ReturnType<typeof auditionWave>>;
};

// A detached media element can continue playing after a track switch. Stop
// it before the effect revokes the previous scope's object URL.
function retainAudio(element: HTMLAudioElement | null) {
	if (!element) return;
	return () => {
		if (!element.paused) element.pause();
	};
}

async function prepare(path: string, signal: AbortSignal) {
	const response = await fetch(path, {
		cache: "no-store",
		credentials: "same-origin",
		redirect: "error",
		signal,
		headers: { "X-QC-Audition": "1" },
	});
	const length = Number(response.headers.get("Content-Length"));
	if (
		response.status !== 200 ||
		response.headers.get("Content-Type")?.split(";")[0] !== "audio/wav" ||
		!Number.isSafeInteger(length) ||
		length < 46 ||
		length > maxBytes
	) {
		await response.body?.cancel();
		throw new Error("Audio preview unavailable");
	}
	const buffer = await response.arrayBuffer();
	signal.throwIfAborted();
	const wave = length === buffer.byteLength && auditionWave(buffer);
	if (!wave) throw new Error("Invalid audio preview");
	return { wave, blob: new Blob([buffer], { type: "audio/wav" }) };
}

export function ChannelAudition({
	choice,
	jobId,
	org,
	stream,
	close,
}: {
	choice: ListenAt;
	jobId: string;
	org: string;
	stream: number;
	close: () => void;
}) {
	const ja = useT().locale === "ja";
	const { index, label, ms } = choice;
	const [media, setMedia] = useState<AudioPreview | "error">();
	useEffect(() => {
		const controller = new AbortController();
		let url: string | undefined;
		async function listen() {
			const path = bindPassiveRequestUrl(
				`/api/file-qc/jobs/${jobId}/preview?series=audition&audioStream=${stream}&channel=${index}&atMs=${ms}`,
				org,
			);
			const { wave, blob } = await prepare(path, controller.signal);
			if (controller.signal.aborted) return;
			url = URL.createObjectURL(blob);
			setMedia({ url, wave });
		}
		void listen().catch(() => {
			if (!controller.signal.aborted) setMedia("error");
		});
		return () => {
			controller.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [jobId, org, stream, index, ms]);
	const from = Math.max(0, ms - 5000);
	const title = `${label} · ${ja ? "試聴" : "Audition"}`;
	return (
		<div className="space-y-2 border-zinc-700 border-t pt-2">
			<div className="flex flex-wrap items-center gap-2">
				<strong className="font-medium text-zinc-100">{title}</strong>
				{media === "error" ? (
					<span className="text-amber-200" role="alert">
						{ja
							? "試聴用の音声を読み込めません。もう一度お試しください。"
							: "Could not load the channel. Try again."}
					</span>
				) : !media ? (
					<span role="status">{ja ? "音声を準備中…" : "Preparing audio…"}</span>
				) : (
					<span>
						{clock(from)} – {clock(from + media.wave.durationMs)}
					</span>
				)}
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="ml-auto"
					onClick={close}
				>
					{ja ? "閉じる" : "Close"}
				</Button>
			</div>
			{media && media !== "error" ? (
				<div className="grid min-w-0 items-center gap-2 md:grid-cols-[minmax(0,1fr)_20rem]">
					<svg
						aria-label={ja ? "試聴区間の波形" : "Audition waveform"}
						role="img"
						viewBox={`0 0 ${media.wave.width} 100`}
						preserveAspectRatio="none"
						className="h-16 w-full bg-zinc-950"
					>
						<title>{title}</title>
						<path
							d={media.wave.path}
							className="stroke-emerald-300"
							strokeLinecap="round"
						/>
					</svg>
					{/* biome-ignore lint/a11y/useMediaCaption: Isolated QC channel, no authored captions. The waveform and measured levels provide a visual check. */}
					<audio
						ref={retainAudio}
						controls
						aria-label={title}
						className="h-10 w-full"
						src={media.url}
						onError={() => setMedia("error")}
					/>
				</div>
			) : null}
		</div>
	);
}
