"use client";

import { Volume2, VolumeX } from "lucide-react";
import { type RefObject, useState } from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { SelectNative } from "@/components/ui/input";
import { useT } from "@/lib/i18n/context";

type Video = RefObject<HTMLVideoElement | null>;

export function ReviewControls({
	output,
	input,
	inputAudio,
	outputAudio,
}: {
	inputAudio?: number | null;
	outputAudio?: number | null;
	output: Video;
	input?: Video;
}) {
	const ja = useT().locale === "ja";
	const [rate, setRate] = useState(1);
	const [audio, hear] = useState<"input" | "output" | undefined>();
	const partial = outputAudio == null || (input && inputAudio == null);
	const speed = ja ? "再生速度" : "Playback speed";
	function changeRate(value: number) {
		if (![0.25, 0.5, 1].includes(value)) return;
		for (const media of [input?.current, output.current]) {
			if (!media) continue;
			media.defaultPlaybackRate = value;
			media.playbackRate = value;
		}
		setRate(value);
	}
	function select(next: typeof audio) {
		if (input?.current) input.current.muted = next !== "input";
		if (output.current) output.current.muted = next !== "output";
		hear(next);
	}
	return (
		<>
			<SelectNative
				className="h-8 w-auto py-0 pr-1 pl-2 text-xs"
				value={rate}
				onChange={(e) => changeRate(Number(e.currentTarget.value))}
				aria-label={speed}
			>
				{[1, 0.5, 0.25].map((value) => (
					<option key={value} value={value}>
						{value}×
					</option>
				))}
			</SelectNative>
			<InfoHint
				labelFor={speed}
				text={
					partial
						? ja
							? "再生する音声トラックを特定できない場合は、スピーカーを表示しません。「チャンネル別の音声」で試聴できるトラックを確認してください。"
							: "Speakers are hidden for unverified tracks. Check Audio channels for per-channel audition."
						: ja
							? "音声はスピーカーのボタンで切り替えます。低速再生時はブラウザーによって音が出ないことがあります。"
							: "Use the speaker to switch audio. Some browsers mute audio at low speeds."
				}
			/>
			{(["input", "output"] as const).map((side) => {
				const stream = side === "input" ? inputAudio : outputAudio;
				if (stream == null || (side === "input" && !input)) return null;
				const active = audio === side;
				const Icon = active ? Volume2 : VolumeX;
				const label = !input
					? ja
						? "音声"
						: "Audio"
					: side === "input"
						? ja
							? "入力音声"
							: "Input audio"
						: ja
							? "出力音声"
							: "Output audio";
				return (
					<Button
						key={side}
						aria-label={label}
						title={`${label} · ${ja ? "トラック" : "Stream"} ${stream}`}
						aria-pressed={active}
						size="sm"
						variant="ghost"
						className="gap-1 px-2 aria-pressed:bg-emerald-950 aria-pressed:text-emerald-200"
						onClick={() => select(active ? undefined : side)}
					>
						<Icon size={15} aria-hidden />
						{input ? (side === "input" ? "A" : "B") : null}
					</Button>
				);
			})}
		</>
	);
}

export function ProxyLabel() {
	const ja = useT().locale === "ja";
	const label = ja ? "プロキシ" : "Proxy";
	return (
		<span className="inline-flex items-center gap-1 text-xs text-zinc-300">
			{label}
			<InfoHint
				labelFor={label}
				text={
					ja
						? "確認用の映像は変換により原本と画質が異なる場合があります。QC の測定値は原本のものです。"
						: "Playback uses converted media. Image quality may differ from the original. QC measurements come from the inspected file."
				}
			/>
		</span>
	);
}
