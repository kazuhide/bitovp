"use client";

import { Repeat } from "lucide-react";
import {
	type Ref,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import type { PublicBandingAssessment } from "@/lib/server/banding-public";
import { clock } from "../files/[id]/review-clock";
import { observePresentationOrigin } from "./presentation-origin";
import { ReviewControls } from "./review-controls";

type Interval = Pick<
	PublicBandingAssessment["ranges"][number],
	"startSeconds" | "endSeconds"
>;
type Status = "loading" | "playing" | "paused" | "ended" | "error";
type Failure = "timing" | "range" | "media";
export type IntervalTransport = { seek: (seconds: number) => boolean };
type Actions = IntervalTransport & {
	step: (delta: number) => void;
	play: () => void;
	pause: () => void;
	replay: () => void;
};

/** Each mount owns one measured object and establishes its clock before any seek. */
function useIntervalVideo(
	url: string,
	range: Interval,
	onPosition?: (seconds: number) => void,
	initialSeconds?: number,
) {
	const loop = useRef(false);
	const report = useRef(onPosition);
	useEffect(() => {
		report.current = onPosition;
	}, [onPosition]);
	const videoRef = useRef<HTMLVideoElement>(null);
	const actions = useRef<Actions | null>(null);
	const [status, setStatus] = useState<Status>("loading");
	const [failure, setFailure] = useState<Failure>("media");
	useEffect(() => {
		const element = videoRef.current;
		if (!element) return;
		const video = element;
		setStatus("loading");
		let disposed = false;
		let failed = false;
		let operation = 0;
		let origin: number | undefined;
		let start = 0;
		let end = 0;
		let pendingPlay = true;
		let pendingStart = true;
		let requestedStart = 0;
		let animation = 0;
		let cancelOrigin = () => {};
		let seekTimeout = 0;
		function pause(next: Status = "paused") {
			operation += 1;
			pendingPlay = false;
			video?.pause();
			cancelAnimationFrame(animation);
			window.clearTimeout(seekTimeout);
			if (!disposed) setStatus(next);
		}
		function fail(reason: Failure) {
			failed = true;
			cancelOrigin();
			pause("error");
			if (!disposed) setFailure(reason);
		}
		function bound() {
			if (origin === undefined || disposed || failed || pendingPlay) return;
			if (video.currentTime >= start)
				report.current?.(Math.min(end, video.currentTime) - origin);
			if (video.currentTime >= end) {
				if (loop.current && (!video.paused || video.ended)) {
					seekAndPlay();
					return;
				}
				pause("ended");
				// The end is exclusive. Browser seeking is approximate, not frame-exact.
				video.currentTime = Math.max(
					start,
					end - Math.min(0.000001, (end - start) / 2),
				);
			} else if (video.currentTime < start - 0.000001) {
				pause();
				video.currentTime = start;
			}
		}
		function watch() {
			bound();
			if (!disposed && !video.paused) animation = requestAnimationFrame(watch);
		}
		async function maybePlay() {
			if (
				disposed ||
				failed ||
				origin === undefined ||
				!pendingPlay ||
				video.seeking ||
				video.readyState < 2
			)
				return;
			const minimum = pendingStart ? requestedStart : start;
			if (video.currentTime < minimum - 0.000001) {
				// Metadata duration can grow when the browser reads the tail of an MP4.
				// Retry a clamped initial seek only after the requested start is seekable.
				if (video.duration < minimum) return;
				video.currentTime = minimum;
				return;
			}
			if (video.currentTime >= end) return fail("range");
			if (
				pendingStart &&
				Math.abs(video.currentTime - requestedStart) > 0.000001
			)
				return fail("range");
			pendingStart = false;
			pendingPlay = false;
			const token = ++operation;
			window.clearTimeout(seekTimeout);
			seekTimeout = window.setTimeout(() => fail("media"), 10_000);
			try {
				await video.play();
				if (disposed) video.pause();
				else if (token === operation) {
					window.clearTimeout(seekTimeout);
					setStatus("playing");
					cancelAnimationFrame(animation);
					animation = requestAnimationFrame(watch);
				}
			} catch {
				if (!disposed && token === operation) fail("media");
			}
		}
		function seekAndPlay(at = start) {
			if (origin === undefined || disposed || failed) return;
			pause();
			requestedStart = at;
			pendingPlay = true;
			pendingStart = true;
			setStatus("loading");
			seekTimeout = window.setTimeout(() => fail("range"), 10_000);
			const alreadyThere = Math.abs(video.currentTime - at) < 0.000001;
			video.currentTime = at;
			if (alreadyThere) void maybePlay();
		}
		const ready = () => void maybePlay();
		const error = () => fail("media");
		const ended = () => {
			if (pendingPlay || failed || disposed) return;
			if (origin !== undefined && video.currentTime < end - 0.000001)
				fail("range");
			else if (loop.current) seekAndPlay();
			else pause("ended");
		};
		const playing = () => {
			if (disposed || failed) video.pause();
			else if (origin !== undefined) {
				cancelAnimationFrame(animation);
				animation = requestAnimationFrame(watch);
			}
		};
		const listeners = {
			canplay: ready,
			seeked: ready,
			durationchange: ready,
			seeking: bound,
			timeupdate: bound,
			playing,
			ended,
			error,
		};
		for (const [name, listener] of Object.entries(listeners))
			video.addEventListener(name, listener);
		actions.current = {
			step: (delta) => {
				if (origin === undefined) return;
				actions.current?.seek(
					Math.max(
						range.startSeconds,
						Math.min(
							range.endSeconds - 0.000001,
							video.currentTime - origin + delta,
						),
					),
				);
			},
			seek: (seconds) => {
				if (
					disposed ||
					failed ||
					origin === undefined ||
					pendingPlay ||
					!Number.isFinite(seconds) ||
					seconds < range.startSeconds ||
					seconds >= range.endSeconds
				)
					return false;
				pause();
				video.currentTime = origin + seconds;
				return true;
			},
			pause: () => pause(),
			replay: seekAndPlay,
			play: () => {
				if (video.currentTime >= end || video.currentTime < start)
					seekAndPlay();
				else {
					if (disposed || failed || origin === undefined) return;
					pendingPlay = true;
					setStatus("loading");
					window.clearTimeout(seekTimeout);
					seekTimeout = window.setTimeout(() => fail("media"), 10_000);
					void maybePlay();
				}
			},
		};
		cancelOrigin = observePresentationOrigin(
			video,
			(mediaTime) => {
				if (disposed || failed) return;
				origin = mediaTime;
				start = origin + range.startSeconds;
				end = origin + range.endSeconds;
				if (
					!Number.isFinite(start) ||
					!Number.isFinite(end) ||
					range.startSeconds < 0 ||
					end <= start ||
					!Number.isFinite(video.duration) ||
					video.duration <= 0
				)
					return fail("range");
				seekAndPlay(
					initialSeconds != null &&
						initialSeconds >= range.startSeconds &&
						initialSeconds < range.endSeconds
						? origin + initialSeconds
						: start,
				);
			},
			() => fail("timing"),
		);
		if (!failed) {
			video.src = url;
			video.load();
		}
		return () => {
			disposed = true;
			operation += 1;
			window.clearTimeout(seekTimeout);
			cancelAnimationFrame(animation);
			cancelOrigin();
			for (const [name, listener] of Object.entries(listeners))
				video.removeEventListener(name, listener);
			actions.current = null;
			video.pause();
			video.removeAttribute("src");
			video.load();
		};
	}, [url, range.startSeconds, range.endSeconds, initialSeconds]);
	return { videoRef, actions, status, failure, loop };
}

export function BandingIntervalPlayer({
	url,
	label,
	range,
	onClose,
	ariaLabel,
	transport,
	onPosition,
	frameInterval,
	fileReview = false,
	audioStream,
	initialSeconds,
}: {
	url: string;
	label: string;
	range: Interval;
	onClose: () => void;
	ariaLabel?: string;
	transport?: Ref<IntervalTransport>;
	onPosition?: (seconds: number) => void;
	frameInterval?: number;
	fileReview?: boolean;
	audioStream?: number | null;
	initialSeconds?: number;
}) {
	const { t, locale } = useT();
	const loopLabel = locale === "ja" ? "区間を繰り返す" : "Loop interval";
	const [looping, repeat] = useState(false);
	const { videoRef, actions, status, failure, loop } = useIntervalVideo(
		url,
		range,
		onPosition,
		initialSeconds,
	);
	useImperativeHandle(
		transport,
		() => ({ seek: (seconds) => actions.current?.seek(seconds) ?? false }),
		[actions],
	);
	const section = useRef<HTMLElement>(null);
	useEffect(() => section.current?.focus(), []);
	return (
		<section
			ref={section}
			tabIndex={-1}
			aria-label={ariaLabel ?? t("banding.previewTitle", { label })}
			className="mt-4 space-y-3 rounded-lg border border-zinc-700 bg-zinc-950 p-3 outline-none focus-visible:outline-2 focus-visible:outline-emerald-500"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="text-sm text-zinc-200">
					{label} ·{" "}
					{fileReview
						? `${clock(range.startSeconds * 1000)} – ${clock(range.endSeconds * 1000)}`
						: `${range.startSeconds.toFixed(3)}–${range.endSeconds.toFixed(3)} s`}
				</p>
				{!fileReview ? (
					<Button size="sm" variant="secondary" onClick={onClose}>
						{t("banding.previewClose")}
					</Button>
				) : null}
			</div>
			<video
				ref={videoRef}
				muted
				playsInline
				preload="auto"
				aria-label={label}
				className="aspect-video w-full bg-black object-contain"
			/>
			<div className="flex flex-wrap gap-2">
				<Button
					size="sm"
					variant="secondary"
					disabled={status === "loading" || status === "error"}
					onClick={() =>
						status === "playing"
							? actions.current?.pause()
							: actions.current?.play()
					}
				>
					{t(
						status === "playing"
							? "banding.previewPause"
							: "banding.previewPlay",
					)}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					disabled={status === "loading" || status === "error"}
					onClick={() => actions.current?.replay()}
				>
					{t("banding.previewReplay")}
				</Button>
				{frameInterval && frameInterval > 0
					? ([-1, 1] as const).map((direction) => (
							<Button
								key={direction}
								title={t("fileQc.studio.stepHint")}
								aria-label={t(
									direction === -1
										? "fileQc.studio.stepBack"
										: "fileQc.studio.stepForward",
								)}
								variant="secondary"
								size="sm"
								disabled={status === "loading" || status === "error"}
								onClick={() => actions.current?.step(direction * frameInterval)}
							>
								{direction === -1 ? "−1 f" : "+1 f"}
							</Button>
						))
					: null}
				{fileReview ? (
					<>
						<Button
							variant="ghost"
							size="icon"
							aria-label={loopLabel}
							title={loopLabel}
							aria-pressed={looping}
							className="aria-pressed:bg-emerald-950 aria-pressed:text-emerald-200"
							onClick={() => {
								loop.current = !loop.current;
								repeat(loop.current);
							}}
						>
							<Repeat size={15} aria-hidden />
						</Button>
						<ReviewControls output={videoRef} outputAudio={audioStream} />
						<InfoHint labelFor={label} text={t("banding.previewCaveat")} />
					</>
				) : null}
			</div>
			{status === "loading" ? (
				<p role="status" className="text-sm text-zinc-400">
					{t("banding.previewLoading")}
				</p>
			) : null}
			{status === "ended" ? (
				<p role="status" className="text-sm text-zinc-400">
					{t("banding.previewEnded")}
				</p>
			) : null}
			{status === "error" ? (
				<p role="alert" className="text-sm text-red-400">
					{t(
						failure === "timing"
							? "banding.previewTimingUnavailable"
							: failure === "range"
								? "banding.previewRangeUnavailable"
								: "banding.previewFailed",
					)}
				</p>
			) : null}
			{!fileReview ? (
				<p className="text-xs text-zinc-400">{t("banding.previewCaveat")}</p>
			) : null}
		</section>
	);
}
