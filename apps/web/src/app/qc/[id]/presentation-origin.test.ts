import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observePresentationOrigin } from "./presentation-origin";

function observeVideo() {
	const video = document.createElement("video");
	video.muted = true;
	let paused = true;
	const play = vi.spyOn(video, "play").mockImplementation(async () => {
		paused = false;
	});
	const pause = vi.spyOn(video, "pause").mockImplementation(() => {
		paused = true;
	});
	vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
	let callback: VideoFrameRequestCallback | undefined;
	const cancelFrame = vi.fn();
	Object.defineProperties(video, {
		requestVideoFrameCallback: {
			value: (request: VideoFrameRequestCallback) => {
				callback = request;
				return 1;
			},
		},
		cancelVideoFrameCallback: { value: cancelFrame },
	});
	const unavailable = vi.fn();
	const origin = vi.fn(() => expect(video.paused).toBe(true));
	const stop = observePresentationOrigin(video, origin, unavailable);
	return {
		video,
		origin,
		unavailable,
		stop,
		play,
		pause,
		cancelFrame,
		load: () => video.dispatchEvent(new Event("loadeddata")),
		present: (presentedFrames = 1) =>
			callback?.(0, {
				mediaTime: 0.5,
				presentedFrames,
			} as VideoFrameCallbackMetadata),
	};
}

describe("CAMBI first presentation origin", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("prefers the first passive presentation without starting playback", () => {
		const probe = observeVideo();
		probe.load();
		probe.present();
		vi.advanceTimersByTime(10_100);
		expect(probe.origin).toHaveBeenCalledExactlyOnceWith(0.5);
		expect(probe.play).not.toHaveBeenCalled();
		expect(probe.unavailable).not.toHaveBeenCalled();
	});

	it("pauses a muted decoder as soon as its first fallback frame arrives", () => {
		const probe = observeVideo();
		probe.load();
		vi.advanceTimersByTime(48);
		expect(probe.play).toHaveBeenCalledOnce();
		expect(probe.video.paused).toBe(false);
		probe.present();
		expect(probe.pause).toHaveBeenCalledOnce();
		expect(probe.origin).toHaveBeenCalledExactlyOnceWith(0.5);
		vi.advanceTimersByTime(10_100);
		expect(probe.unavailable).not.toHaveBeenCalled();
	});

	it("rejects a later frame even during its own fallback start", () => {
		const probe = observeVideo();
		probe.load();
		vi.advanceTimersByTime(48);
		probe.present(2);
		expect(probe.video.paused).toBe(true);
		expect(probe.origin).not.toHaveBeenCalled();
		expect(probe.unavailable).toHaveBeenCalledOnce();
	});

	it("cancels pending startup on disposal and ignores stale frame delivery", () => {
		const probe = observeVideo();
		probe.load();
		probe.stop();
		vi.advanceTimersByTime(10_100);
		probe.present();
		expect(probe.cancelFrame).toHaveBeenCalledExactlyOnceWith(1);
		expect(probe.play).not.toHaveBeenCalled();
		expect(probe.origin).not.toHaveBeenCalled();
		expect(probe.unavailable).not.toHaveBeenCalled();
	});

	it("stops an unproven fallback at the timing deadline", () => {
		const probe = observeVideo();
		probe.load();
		vi.advanceTimersByTime(10_000);
		probe.present();
		expect(probe.play).toHaveBeenCalledOnce();
		expect(probe.pause).toHaveBeenCalledOnce();
		expect(probe.origin).not.toHaveBeenCalled();
		expect(probe.unavailable).toHaveBeenCalledOnce();
	});

	it("reports unavailable timing if the browser blocks the muted start", async () => {
		const probe = observeVideo();
		probe.play.mockRejectedValue(
			new DOMException("Playback blocked", "NotAllowedError"),
		);
		probe.load();
		await vi.advanceTimersByTimeAsync(48);
		expect(probe.origin).not.toHaveBeenCalled();
		expect(probe.unavailable).toHaveBeenCalledOnce();
	});
});
