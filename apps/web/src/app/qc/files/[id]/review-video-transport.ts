import { observePresentationOrigin } from "@/app/qc/[id]/presentation-origin";

export type VideoWindow = { startSeconds: number; endSeconds: number };
export type VideoPosition = {
	status: "loading" | "seeking" | "paused" | "playing" | "ended" | "error";
	seconds: number;
	// The latest presented frames, relative to each stream's own first PTS.
	// Browser currentTime alone is not evidence that a frame was presented.
	deltaMs: number | null;
	// Convert raw browser clocks to the same elapsed timeline as seconds.
	origins: { input: number; output: number } | null;
};

const deadlineMs = 10_000;
const precision = 0.000001;
// Allow a 2 ms clock quantum, with a nanosecond for binary subtraction.
const clockTolerance = 0.002 + 1e-9;
const maxSkew = 0.06;

function channel(video: HTMLVideoElement, url: string) {
	return {
		video,
		url,
		origin: undefined as number | undefined,
		pts: undefined as number | undefined,
		provisional: false,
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
	const lastBefore = (end: number) =>
		Math.max(from, end - Math.min(precision, (end - from) / 2));
	let disposed = false;
	let status: VideoPosition["status"] = "loading";
	let target = initial;
	let running = false;
	let seekEnd = false;
	let timer = 0;
	let animation = 0;
	let epoch = 0;
	let starting = false;
	let restarts = 0;
	let recoveryPosition = 0;
	let looping = false;
	const live = () => !disposed && status !== "error";
	const inside = (t: number) => t >= from && t < to;
	const outside = (side: typeof a) => {
		const relative = side.elapsed();
		return (
			!Number.isFinite(relative) ||
			relative < from - clockTolerance ||
			relative >= to
		);
	};
	const bound = (t: number) => Math.max(from, Math.min(lastPosition(), t));
	function emit() {
		if (disposed) return;
		const deltaMs =
			(status === "playing" || status === "paused" || status === "ended") &&
			a.pts !== undefined &&
			b.pts !== undefined
				? Math.round((a.pts - b.pts) * 1000)
				: null;
		const origins =
			a.origin !== undefined && b.origin !== undefined
				? { input: a.origin, output: b.origin }
				: null;
		notify({ status, seconds: target, deltaMs, origins });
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
		if (!live() || status !== "seeking" || starting) return;
		// A provisional MP4 duration can clamp a perfectly valid seek.
		// Retry only that side on growth, within the original deadline.
		for (const side of pair) {
			if (side.video.seeking) return;
			if (side.provisional) {
				const requested = (side.origin ?? 0) + target;
				// A coarse clock can round duration and currentTime down together.
				// Only wait for more metadata if the seek actually fell short.
				if (side.elapsed() < target - clockTolerance) {
					if (requested > side.video.duration) return;
					side.provisional = false;
					side.pts = undefined;
					try {
						side.video.currentTime = requested;
					} catch {
						return fail();
					}
					if (side.video.seeking) return;
				}
			}
			if (side.video.readyState < (running ? 3 : 2)) return;
		}
		// Seek targets must be inside the window. A readback can round to
		// either side of an edge on browsers with a coarse currentTime clock.
		if (
			pair.some(
				(side) =>
					!Number.isFinite(side.elapsed()) ||
					Math.abs(side.elapsed() - target) > clockTolerance,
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
		animation = requestAnimationFrame(watchStart);
		Promise.all(
			pair.map(async ({ video }) => {
				await video.play();
				if (!live() || (epoch !== token && !starting && status !== "playing"))
					video.pause();
			}),
		).then(
			() => {
				if (!live() || token !== epoch || !checkStart()) return;
				cancelAnimationFrame(animation);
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
	// One play() may resolve long before the other. Watch the actual clocks
	// while both promises are pending, including in throttled background tabs.
	// Retry at the user's original position so the lagging side misses nothing.
	function checkStart() {
		if (!live() || !starting || holdForData()) return false;
		if (
			!pair.some((side) => outside(side) || side.video.ended) &&
			Math.abs(a.elapsed() - b.elapsed()) <= maxSkew
		)
			return true;
		if (pair.every(atEnd)) finish();
		else resync(target);
		return false;
	}
	function watchStart() {
		if (checkStart()) animation = requestAnimationFrame(watchStart);
	}
	function resync(seconds: number) {
		recoveryPosition = seconds;
		if (++restarts > 3) fail();
		else position(seconds, true, false, true);
	}
	function position(
		seconds: number,
		resume = false,
		ended = false,
		restart = false,
	) {
		if (!live() || status === "loading" || !inside(seconds)) return false;
		if (!restart) restarts = 0;
		status = "seeking";
		running = resume;
		seekEnd = ended;
		stop();
		target = resume ? bound(seconds) : seconds;
		timer = window.setTimeout(fail, deadlineMs);
		try {
			for (const side of pair) {
				side.provisional = (side.origin ?? 0) + target > side.video.duration;
				if (
					!side.video.ended &&
					inside(side.elapsed()) &&
					Math.abs(side.elapsed() - target) <= precision &&
					!side.video.seeking
				)
					continue;
				side.pts = undefined;
				side.video.currentTime = (side.origin ?? 0) + target;
			}
		} catch {
			fail();
			return false;
		}
		emit();
		ready();
		return live();
	}
	// Durations from the probe are rounded to milliseconds. If a file
	// actually ends just short of that mark, never retry beyond its EOF.
	function atEnd(side: typeof a) {
		return (
			side.elapsed() >= to - precision ||
			(pair.some((s) => s.video.ended) && side.elapsed() >= to - clockTolerance)
		);
	}
	// Pausing and resynchronizing use the same physical limit as stopping.
	function lastPosition() {
		let end = to;
		for (const side of pair) {
			const limit = side.video.ended
				? side.elapsed()
				: side.video.duration - (side.origin ?? 0);
			if (limit >= to - clockTolerance && limit > from)
				end = Math.min(end, limit);
		}
		return lastBefore(end);
	}
	function finish() {
		if (looping) position(from, true);
		else position(lastPosition(), false, true);
	}
	// HAVE_CURRENT_DATA can display a paused picture but cannot advance.
	// A waiting event can precede the next animation tick or arrive while
	// animation is throttled. Resume at the last common playable position.
	function holdForData() {
		const waiting = pair.filter(
			(side) => !side.video.ended && side.video.readyState < 3 && !atEnd(side),
		);
		if (!waiting.length) return false;
		const t = starting
			? target
			: Math.min(b.elapsed(), ...waiting.map((side) => side.elapsed()));
		if (!Number.isFinite(t)) fail();
		else resync(bound(t));
		return true;
	}
	function checkEnd() {
		if (starting) {
			checkStart();
			return;
		}
		if (status !== "playing" || !live()) return;
		if (
			pair.some(
				(side) => side.video.ended && side.elapsed() < to - clockTolerance,
			)
		)
			return fail();
		if (holdForData()) return;
		if (atEnd(b)) finish();
		// The earlier input EOF must not discard the final output frames.
		else if (a.elapsed() >= to || a.video.ended) resync(bound(b.elapsed()));
	}
	function tick() {
		checkEnd();
		if (!live() || status !== "playing") return;
		const seconds = b.elapsed();
		if (!Number.isFinite(seconds) || seconds < from - clockTolerance)
			return fail();
		target = bound(seconds);
		if (
			pair.some(
				({ video }) => video.readyState < 2 || video.seeking || video.paused,
			) ||
			Math.abs(a.elapsed() - seconds) > maxSkew
		) {
			resync(target);
			return;
		}
		if (seconds > recoveryPosition + maxSkew) restarts = 0;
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
		durationchange: ready,
		loadeddata: ready,
		waiting: checkEnd,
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
