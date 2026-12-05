/** Register before assigning src/loading; a later frame cannot establish the origin. */
export function observePresentationOrigin(
	video: HTMLVideoElement,
	onOrigin: (seconds: number) => void,
	onUnavailable: () => void,
): () => void {
	if (typeof video.requestVideoFrameCallback !== "function") {
		onUnavailable();
		return () => {};
	}

	let active = true;
	let priming = false;
	let animation: number | undefined;
	const request = video.requestVideoFrameCallback((_now, metadata) => {
		if (!active) return;
		const firstPresentation =
			Number.isFinite(metadata.mediaTime) &&
			metadata.mediaTime >= 0 &&
			metadata.presentedFrames === 1 &&
			!video.seeking &&
			(video.paused || priming);
		cancel();
		if (firstPresentation) onOrigin(metadata.mediaTime);
		else onUnavailable();
	});
	const deadline = window.setTimeout(unavailable, 10_000);
	video.addEventListener("loadeddata", schedulePrime, { once: true });
	return cancel;

	function cancel() {
		if (!active) return;
		active = false;
		window.clearTimeout(deadline);
		video.removeEventListener("loadeddata", schedulePrime);
		if (animation !== undefined) cancelAnimationFrame(animation);
		video.cancelVideoFrameCallback?.(request);
		if (priming) video.pause();
	}
	function unavailable() {
		if (!active) return;
		cancel();
		onUnavailable();
	}
	function schedulePrime() {
		// Some browsers decode a paused frame without sending a presentation
		// callback. Give passive presentation a rendering cycle before priming.
		animation = requestAnimationFrame(() => void prime());
	}
	async function prime() {
		if (!active || !video.muted || !video.paused || video.seeking) return;
		priming = true;
		try {
			await video.play();
		} catch {
			unavailable();
		}
	}
}
