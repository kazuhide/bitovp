import { observePresentationOrigin } from "@/app/qc/[id]/presentation-origin";

export type VideoWindow = { startSeconds: number; endSeconds: number };
export type VideoPosition = {
	status: "loading" | "seeking" | "paused" | "playing" | "ended" | "error";
	seconds: number;
	// The latest presented frames, relative to each stream's own first PTS.
	// Browser currentTime alone is not evidence that a frame was presented.
	deltaMs: number | null;
};

const deadlineMs = 10_000;
const precision = 0.000001;

function channel(video: HTMLVideoElement, url: string) {
	return {
		video,
		url,
		origin: undefined as number | undefined,
		pts: undefined as number | undefined,
		cancel: () => {},
		elapsed() {
			return video.currentTime - (this.origin ?? 0);
		},
	};
}

/** The output drives elapsed time. Keep both players paused across seeks and
 * buffering, and invalidate pending starts when the operator changes intent. */
export function connectReviewVideos(
	input: HTMLVideoElement,
	output: HTMLVideoElement,
	urls: { input: string; output: string },
	range: VideoWindow,
	initial: number,
	notify: (position: VideoPosition) => void,
) {
	const a = channel(input, urls.input);
	const b = channel(output, urls.output);
	const pair = [a, b];
	const { startSeconds: from, endSeconds: to } = range;
	const last = Math.max(from, to - Math.min(precision, (to - from) / 2));
	let disposed = false;
	let status: VideoPosition["status"] = "loading";
	let target = initial;
	let running = false;
	let seekEnd = false;
	let timer = 0;
	let animation = 0;
	let epoch = 0;
	let starting = false;
	let looping = false;
	const live = () => !disposed && status !== "error";
	const inside = (t: number) => t >= from && t < to;
	const bound = (t: number) => Math.max(from, Math.min(last, t));
	function emit() {
		if (disposed) return;
		const deltaMs =
			(status === "playing" || status === "paused" || status === "ended") &&
			a.pts !== undefined &&
			b.pts !== undefined
				? Math.round((a.pts - b.pts) * 1000)
				: null;
		notify({ status, seconds: target, deltaMs });
	}
	function stop() {
		epoch++;
		starting = false;
		window.clearTimeout(timer);
		cancelAnimationFrame(animation);
		for (const { video } of pair) video.pause();
	}
	function fail() {
		if (!live()) return;
		status = "error";
		stop();
		for (const side of pair) side.cancel();
		emit();
	}
	function ready() {
		if (
			!live() ||
			status !== "seeking" ||
			starting ||
			pair.some(({ video }) => video.seeking || video.readyState < 2)
		)
			return;
		// Some engines clamp a seek when the MP4 duration has not settled.
		if (
			pair.some(
				(side) =>
					!Number.isFinite(side.elapsed()) ||
					Math.abs(side.elapsed() - target) > 0.002,
			)
		)
			return fail();
		if (!running) {
			window.clearTimeout(timer);
			status = seekEnd ? "ended" : "paused";
			emit();
			return;
		}
		starting = true;
		const token = epoch;
		Promise.all(
			pair.map(async ({ video }) => {
				await video.play();
				if (!live() || (epoch !== token && !running)) video.pause();
			}),
		).then(
			() => {
				if (!live() || token !== epoch) return;
				window.clearTimeout(timer);
				starting = false;
				status = "playing";
				tick();
			},
			() => {
				if (token === epoch) fail();
			},
		);
	}
	function position(seconds: number, resume = false, ended = false) {
		if (!live() || status === "loading" || !inside(seconds)) return false;
		status = "seeking";
		running = resume;
		seekEnd = ended;
		stop();
		target = seconds;
		timer = window.setTimeout(fail, deadlineMs);
		try {
			for (const side of pair) {
				if (
					Math.abs(side.elapsed() - target) <= precision &&
					!side.video.seeking
				)
					continue;
				side.pts = undefined;
				side.video.currentTime = (side.origin ?? 0) + seconds;
			}
		} catch {
			fail();
			return false;
		}
		emit();
		ready();
		return live();
	}
	function finish() {
		if (looping) position(from, true);
		else position(last, false, true);
	}
	function checkEnd() {
		if (status !== "playing" || !live()) return;
		if (b.elapsed() >= to - precision) finish();
		else if (pair.some((side) => side.video.ended)) {
			if (pair.some((side) => side.video.ended && side.elapsed() < to - 0.002))
				fail();
			else finish();
		}
	}
	function tick() {
		checkEnd();
		if (!live() || status !== "playing") return;
		const seconds = b.elapsed();
		if (!Number.isFinite(seconds) || seconds < from - 0.002) return fail();
		target = bound(seconds);
		if (
			pair.some(
				({ video }) => video.readyState < 2 || video.seeking || video.paused,
			) ||
			Math.abs(a.elapsed() - seconds) > 0.06
		) {
			position(target, true);
			return;
		}
		emit();
		animation = requestAnimationFrame(tick);
	}
	function observe(side: typeof a) {
		const { video } = side;
		side.cancel = observePresentationOrigin(
			video,
			(origin) => {
				if (!live()) return;
				side.origin = origin;
				side.pts = 0;
				let request = 0;
				const frame: VideoFrameRequestCallback = (_now, metadata) => {
					if (!live()) return;
					if (!video.seeking && Number.isFinite(metadata.mediaTime)) {
						side.pts = metadata.mediaTime - origin;
						if (status === "paused" || status === "ended") emit();
					}
					request = video.requestVideoFrameCallback(frame);
				};
				request = video.requestVideoFrameCallback(frame);
				side.cancel = () => video.cancelVideoFrameCallback?.(request);
				if (pair.every((item) => item.origin !== undefined)) {
					status = "seeking";
					if (!position(initial)) fail();
				}
			},
			fail,
		);
	}
	const events = {
		error: fail,
		seeked: ready,
		canplay: ready,
		loadeddata: ready,
		timeupdate: checkEnd,
		ended: checkEnd,
	};
	timer = window.setTimeout(fail, deadlineMs);
	emit();
	for (const side of pair) {
		if (!live()) break;
		const { video } = side;
		for (const [name, fn] of Object.entries(events))
			video.addEventListener(name, fn);
		observe(side);
		if (live()) {
			video.src = side.url;
			video.load();
		}
	}
	return {
		seek: (seconds: number) => position(seconds),
		setLoop(enabled: boolean) {
			looping = enabled;
		},
		toggle() {
			if (status === "playing" || (status === "seeking" && running))
				position(bound(b.elapsed()));
			else if (status === "paused" || status === "ended")
				position(status === "ended" ? from : target, true);
		},
		dispose() {
			disposed = true;
			stop();
			for (const side of pair) {
				side.cancel();
				for (const [name, fn] of Object.entries(events))
					side.video.removeEventListener(name, fn);
				side.video.removeAttribute("src");
				side.video.load();
			}
		},
	};
}
