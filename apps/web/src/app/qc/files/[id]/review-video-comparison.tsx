"use client";

import { useQuery } from "@tanstack/react-query";
import {
	ChevronsLeftRight,
	Columns2,
	Pause,
	Play,
	Repeat,
	RotateCcw,
	SplitSquareHorizontal,
	X,
} from "lucide-react";
import {
	type Ref,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import { z } from "zod";
import type { IntervalTransport } from "@/app/qc/[id]/banding-interval-player";
import { ProxyLabel, ReviewControls } from "@/app/qc/[id]/review-controls";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import { bindPassiveRequestUrl } from "@/lib/passive-request";
import { fileQcComparisonBoundary } from "../file-qc-shared";
import { clock, playbackCursor } from "./review-clock";
import { reviewFrameIndex, stepReviewFrame } from "./review-frames";
import { readReviewDescriptor, reviewMediaPath } from "./review-media";
import {
	connectReviewVideos,
	type VideoPosition,
} from "./review-video-transport";
import { VideoScopes } from "./video-scopes";

const grant = z.string().min(1).max(100);
const positive = z.int().positive();
const comparisonSchema = z.object({
	range: z.object({
		startSeconds: z.number().nonnegative(),
		endSeconds: z.number().positive(),
	}),
	frameGrid: z
		.object({ num: positive, den: positive, count: positive })
		.nullable(),
});

const descriptor = comparisonSchema.extend({
	inputGrant: grant,
	proxy: z.boolean().optional(),
	inputAudio: z.int().nonnegative().nullish(),
	outputAudio: z.int().nonnegative().nullish(),
	outputGrant: grant,
	context: comparisonSchema.optional(),
});

type Props = {
	organizationId: string;
	jobId: string;
	findingId?: string;
	audioStream?: number;
	inputId: string;
	start: number;
	end?: number;
	onClose: () => void;
	onPosition: (seconds: number) => void;
	transport: Ref<IntervalTransport>;
};

function Unavailable({ reload }: { reload: () => void }) {
	const { t } = useT();
	return (
		<div className="flex min-h-52 flex-col items-center justify-center gap-4 p-6">
			<p role="alert" className="text-sm text-zinc-200">
				{t("fileQc.videoCompare.unavailable")}
			</p>
			<Button variant="secondary" size="sm" onClick={reload}>
				{t("fileQc.videoCompare.retry")}
			</Button>
		</div>
	);
}

export function ReviewVideoComparison({
	organizationId,
	jobId,
	findingId,
	audioStream,
	inputId,
	start,
	end,
	onClose,
	onPosition,
	transport,
}: Props) {
	const { t } = useT();
	const region = useRef<HTMLElement>(null);
	const [split, setSplit] = useState(false);
	const [attempt, retry] = useState(0);
	const path = reviewMediaPath(jobId, findingId, audioStream, inputId);
	const preview = useQuery({
		queryKey: [
			"file-qc-video-comparison",
			organizationId,
			jobId,
			findingId,
			audioStream,
			inputId,
			start,
			end,
			attempt,
		],
		queryFn: async ({ signal }) => {
			const response = descriptor.parse(
				await readReviewDescriptor(path, organizationId, signal),
			);
			const data = { ...response, ...response.context };
			const span = response.context ? 5 : 2;
			if (
				data.range.startSeconds >= data.range.endSeconds ||
				data.inputGrant === data.outputGrant ||
				(findingId
					? end === undefined ||
						data.range.startSeconds > start ||
						data.range.endSeconds < end ||
						!(start < end) ||
						data.range.startSeconds <
							fileQcComparisonBoundary(start, span === 5 ? -5 : -2) ||
						data.range.endSeconds > fileQcComparisonBoundary(end, span)
					: data.range.startSeconds !== 0)
			)
				throw new Error("Invalid comparison window");
			const source = (side: "input" | "output", token: string) =>
				bindPassiveRequestUrl(
					`${path}&side=${side}&grant=${encodeURIComponent(token)}`,
					organizationId,
				);
			return {
				...data,
				...(audioStream !== undefined && data.outputAudio !== audioStream
					? { inputAudio: null, outputAudio: null }
					: {}),
				input: source("input", data.inputGrant),
				output: source("output", data.outputGrant),
			};
		},
		retry: false,
		gcTime: 0,
		staleTime: Infinity,
	});
	useEffect(() => {
		region.current?.focus({ preventScroll: true });
	}, []);
	function reload() {
		region.current?.focus({ preventScroll: true });
		retry((n) => n + 1);
	}
	return (
		<section
			ref={region}
			tabIndex={-1}
			aria-label={t("fileQc.videoCompare.title")}
			className="w-full min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-inset"
		>
			<div className="flex flex-wrap items-center justify-between gap-1 px-3 py-2">
				<div className="flex flex-wrap rounded-lg bg-zinc-900 p-0.5">
					{[false, true].map((sideBySide) => {
						const Icon = sideBySide ? Columns2 : SplitSquareHorizontal;
						return (
							<Button
								key={String(sideBySide)}
								size="sm"
								variant="ghost"
								aria-pressed={split === sideBySide}
								className="px-2 aria-pressed:bg-zinc-700 aria-pressed:text-white"
								onClick={() => setSplit(sideBySide)}
							>
								<Icon size={14} aria-hidden />
								{t(
									sideBySide
										? "fileQc.videoCompare.split"
										: "fileQc.videoCompare.wipe",
								)}
							</Button>
						);
					})}
				</div>
				{preview.data?.proxy ? <ProxyLabel /> : null}
				<Button
					size="icon"
					variant="ghost"
					aria-label={t("fileQc.videoCompare.close")}
					title={t("fileQc.videoCompare.close")}
					onClick={onClose}
				>
					<X size={18} aria-hidden />
				</Button>
			</div>
			{preview.isPending ? (
				<p
					className="grid min-h-52 place-items-center text-sm text-zinc-300"
					role="status"
				>
					{t("common.loading")}
				</p>
			) : preview.data ? (
				<PairedVideo
					key={`${path}:${attempt}`}
					split={split}
					start={
						start >= preview.data.range.startSeconds &&
						start < preview.data.range.endSeconds
							? start
							: preview.data.range.startSeconds
					}
					end={end}
					data={preview.data}
					transport={transport}
					onPosition={onPosition}
					reload={reload}
				/>
			) : (
				<Unavailable reload={reload} />
			)}
		</section>
	);
}

export function PairedVideo({
	split,
	start,
	end,
	data,
	transport,
	onPosition,
	reload,
	local = false,
}: Pick<Props, "start" | "end" | "transport" | "onPosition"> & {
	split: boolean;
	data: Pick<
		z.infer<typeof descriptor>,
		"range" | "frameGrid" | "inputAudio" | "outputAudio"
	> & {
		input: string;
		output: string;
	};
	reload: () => void;
	local?: boolean;
}) {
	const { t } = useT();
	const [wipe, setWipe] = useState(50);
	const [looping, loop] = useState(false);
	const input = useRef<HTMLVideoElement>(null);
	const output = useRef<HTMLVideoElement>(null);
	const controller = useRef<ReturnType<typeof connectReviewVideos> | null>(
		null,
	);
	const [state, update] = useState<VideoPosition>({
		status: "loading",
		seconds: start,
		deltaMs: null,
		origins: null,
	});
	const { status, seconds, deltaMs } = state;
	const { range, frameGrid } = data;
	const failed = status === "error";
	useEffect(() => {
		if (!input.current || !output.current || failed) return;
		let previous: number | undefined;
		const session = connectReviewVideos(
			input.current,
			output.current,
			data,
			range,
			start,
			(position) => {
				update(position);
				if (position.status !== "error" && previous !== position.seconds) {
					previous = position.seconds;
					onPosition(position.seconds);
				}
			},
		);
		controller.current = session;
		return () => {
			controller.current = null;
			session.dispose();
		};
	}, [data, range, start, onPosition, failed]);
	useEffect(() => {
		controller.current?.setLoop(looping);
	}, [looping]);
	useImperativeHandle(
		transport,
		() => ({ seek: (seconds) => controller.current?.seek(seconds) ?? false }),
		[],
	);
	if (failed)
		return local ? (
			<p role="alert" className="p-4 text-sm text-amber-200">
				{t("fileQc.pairReview.unsupported")}
			</p>
		) : (
			<Unavailable reload={reload} />
		);
	const moving = status === "playing";
	const waiting = status === "loading" || status === "seeking";
	const frame = frameGrid ? reviewFrameIndex(frameGrid, seconds) : null;
	const seek = (value: number) => controller.current?.seek(value);
	const position = playbackCursor(seconds, range.endSeconds);
	const span = range.endSeconds - range.startSeconds;
	const step = (direction: -1 | 1) => {
		const target =
			frameGrid && stepReviewFrame(frameGrid, range, seconds, direction);
		const name = t(
			direction === -1
				? "fileQc.videoCompare.previous"
				: "fileQc.videoCompare.next",
		);
		return (
			<Button
				size="sm"
				variant="secondary"
				className="px-1.5 font-mono"
				aria-label={name}
				title={name}
				disabled={waiting || !target}
				onClick={() => target && seek(target.seconds)}
			>
				{direction === -1 ? "−1 f" : "+1 f"}
			</Button>
		);
	};
	return (
		<>
			<div
				className={
					split
						? "relative grid grid-cols-2 items-center gap-px bg-zinc-700"
						: "relative bg-black"
				}
			>
				{(["input", "output"] as const).map((side) => {
					const isInput = side === "input";
					return (
						<div
							key={side}
							className={
								split
									? "relative min-w-0"
									: isInput
										? "absolute inset-0 z-10"
										: "relative"
							}
							style={
								!split && isInput
									? { clipPath: `inset(0 ${100 - wipe}% 0 0)` }
									: undefined
							}
						>
							<video
								ref={isInput ? input : output}
								muted
								playsInline
								disablePictureInPicture
								preload="auto"
								className="aspect-video w-full bg-black object-contain"
								aria-label={t(
									isInput
										? "fileQc.videoCompare.input"
										: "fileQc.videoCompare.output",
								)}
							/>
							<span
								className={`pointer-events-none absolute top-2 inline-flex items-center gap-1.5 rounded bg-black/80 px-2 py-1 font-medium text-xs ${isInput ? "left-2 text-sky-200" : "right-2 text-emerald-200"}`}
							>
								<b>{isInput ? "A" : "B"}</b>
								{t(
									isInput
										? "fileQc.videoCompare.inputShort"
										: "fileQc.videoCompare.outputShort",
								)}
							</span>
						</div>
					);
				})}
				{!split ? (
					<div className="absolute inset-0 z-20 overflow-hidden">
						<input
							type="range"
							min={0}
							max={100}
							value={wipe}
							onChange={(event) => setWipe(event.currentTarget.valueAsNumber)}
							aria-label={t("fileQc.videoCompare.divider")}
							aria-valuetext={`A ${wipe}% · B ${100 - wipe}%`}
							className="peer absolute inset-0 h-full w-full cursor-ew-resize touch-none opacity-0"
						/>
						<div
							className="pointer-events-none absolute inset-y-0 flex w-0.5 -translate-x-1/2 items-center justify-center bg-white shadow-[0_0_4px_#000] peer-focus-visible:bg-emerald-300 peer-focus-visible:ring-2 peer-focus-visible:ring-emerald-400"
							style={{ left: `${wipe}%` }}
						>
							<span className="shrink-0 rounded-full border border-zinc-100 bg-zinc-950/90 p-1 text-white shadow-lg">
								<ChevronsLeftRight size={16} aria-hidden />
							</span>
						</div>
					</div>
				) : null}
				{waiting ? (
					<span
						role="status"
						className="pointer-events-none absolute inset-0 z-30 grid place-items-center bg-black/60 text-white text-xs"
					>
						{t("banding.previewLoading")}
					</span>
				) : null}
			</div>
			<div className="space-y-2 px-3 py-3">
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono text-xs text-zinc-300 tabular-nums">
					<span className="font-medium text-sm text-white">
						{clock(position)}
					</span>
					{frame !== null ? (
						<span>{t("fileQc.videoCompare.frame", { frame: frame + 1 })}</span>
					) : null}
					<span title={t("fileQc.videoCompare.delta")}>
						<span className="sr-only">{t("fileQc.videoCompare.delta")} </span>
						<span className="text-sky-300">A</span> −{" "}
						<span className="text-emerald-300">B</span>{" "}
						{deltaMs === null ? "—" : `${deltaMs > 0 ? "+" : ""}${deltaMs} ms`}
					</span>
				</div>
				<div className="relative flex h-5 items-center">
					<div className="h-1.5 w-full overflow-hidden rounded bg-zinc-700">
						{!local && end !== undefined ? (
							<div
								className="h-full bg-amber-400/80"
								style={{
									marginLeft: `${(100 * (start - range.startSeconds)) / span}%`,
									width: `${(100 * (end - start)) / span}%`,
								}}
							/>
						) : null}
					</div>
					<input
						type="range"
						min={Math.ceil(range.startSeconds * 1000 - 1e-7)}
						max={playbackCursor(range.endSeconds, range.endSeconds)}
						aria-label={t("fileQc.videoCompare.seek")}
						aria-valuetext={clock(position)}
						value={position}
						disabled={status === "loading"}
						onChange={(event) =>
							seek(
								Math.max(
									range.startSeconds,
									event.currentTarget.valueAsNumber / 1000,
								),
							)
						}
						className="absolute inset-0 h-full w-full cursor-pointer appearance-none bg-transparent accent-white focus-visible:outline-2 focus-visible:outline-emerald-400"
					/>
				</div>
				<div className="flex flex-wrap items-center gap-1.5">
					<Button
						size="icon"
						aria-label={t(
							moving ? "banding.previewPause" : "banding.previewPlay",
						)}
						disabled={waiting}
						onClick={() => controller.current?.toggle()}
					>
						{moving ? (
							<Pause size={14} aria-hidden />
						) : (
							<Play size={14} aria-hidden />
						)}
					</Button>
					{frameGrid ? (
						<>
							{step(-1)}
							{step(1)}
						</>
					) : null}
					<Button
						variant="ghost"
						size="icon"
						aria-pressed={looping}
						className="aria-pressed:bg-emerald-950 aria-pressed:text-emerald-200"
						aria-label={t("fileQc.videoCompare.repeat")}
						title={t("fileQc.videoCompare.repeat")}
						onClick={() => loop((current) => !current)}
					>
						<Repeat size={15} aria-hidden />
					</Button>
					<ReviewControls
						input={input}
						output={output}
						inputAudio={data.inputAudio}
						outputAudio={data.outputAudio}
					/>
					<Button
						variant="ghost"
						size="sm"
						className="ml-auto gap-1 px-1 text-zinc-200"
						disabled={status === "loading"}
						onClick={() => seek(start)}
					>
						<RotateCcw size={13} className="text-amber-300" aria-hidden />
						{t(
							local || end === undefined
								? "fileQc.pairReview.start"
								: "fileQc.videoCompare.jump",
						)}
					</Button>
					<InfoHint
						labelFor={t("fileQc.videoCompare.title")}
						text={t(
							local
								? "fileQc.pairReview.elapsed"
								: frameGrid
									? "fileQc.videoCompare.approx"
									: "fileQc.videoCompare.noGrid",
						)}
					/>
				</div>
			</div>
			<VideoScopes
				input={input}
				output={output}
				sources={data}
				position={state}
			/>
		</>
	);
}
