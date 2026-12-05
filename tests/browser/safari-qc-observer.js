const wrapper = document.querySelector("iframe");
const previewSelector = 'section[aria-label="Open comparison preview"]';

async function waitFor(label, read, timeoutMs = 12_000) {
	const deadline = performance.now() + timeoutMs;
	do {
		const value = read();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 50));
	} while (performance.now() < deadline);
	throw new Error(`Timed out waiting for ${label}`);
}

function decodeMarker(context, video) {
	// Sample the encoded marker in the intrinsic image, independent of the UI layout.
	context.drawImage(video, 0, 0, 160, 90);
	const { data } = context.getImageData(0, 23, 160, 1);
	let index = 0;
	for (let bit = 0; bit < 7; bit++) {
		const red = data[4 * (13 + 22 * bit)];
		if (red > 190) index |= 1 << bit;
		else if (red >= 64)
			throw new Error("The decoded marker has an indeterminate bit");
	}
	const track = context.getImageData(13, 62, 1, 1).data[0];
	if (track >= 100 && track <= 190)
		throw new Error("The decoded marker has an indeterminate rendition");
	return { decodedFrame: index, decodedTrack: track > 190 ? "B" : "A" };
}

function markerContext() {
	const canvas = document.createElement("canvas");
	canvas.width = 160;
	canvas.height = 90;
	const context = canvas.getContext("2d", { willReadFrequently: true });
	if (!context)
		throw new Error("Canvas is unavailable for video frame readback");
	return context;
}

function openPreview() {
	return waitFor(
		"the real comparison previews",
		() => {
			const document = wrapper.contentDocument;
			const preview = document?.querySelector(previewSelector);
			if (preview) return preview;
			const open = Array.from(
				document?.querySelectorAll("button[aria-expanded=false]") ?? [],
			).find(
				(button) =>
					button.textContent.trim() === "Open comparison preview" &&
					!button.disabled,
			);
			open?.click();
			return null;
		},
		65_000,
	);
}

async function enterPosition(input, position) {
	const native = wrapper.contentWindow;
	input.focus({ preventScroll: true });
	Object.getOwnPropertyDescriptor(
		native.HTMLInputElement.prototype,
		"value",
	).set.call(input, String(position));
	input.dispatchEvent(new native.Event("input", { bubbles: true }));
	await new Promise((resolve) => requestAnimationFrame(resolve));
	input.blur();
}

function control(preview, label) {
	return Array.from(preview.querySelectorAll("button")).find(
		(button) => button.textContent.trim() === label && !button.disabled,
	);
}

async function exerciseVmaf() {
	const preview = await openPreview();
	preview.scrollIntoView({ block: "start" });
	const input = preview.querySelector("input[type=number]");
	const videos = Array.from(preview.querySelectorAll("video"));
	if (!input || videos.length !== 2)
		throw new Error("Expected two video surfaces and the selected frame input");
	await waitFor("both video headers to load", () =>
		videos.every((video) => video.readyState >= 1 && video.videoWidth > 0),
	);
	const context = markerContext();
	const capture = () =>
		videos.map((video) => ({
			paused: video.paused,
			width: video.videoWidth,
			height: video.videoHeight,
			duration: video.duration,
			currentTime: video.currentTime,
			...decodeMarker(context, video),
			caption: video.parentElement
				.querySelector("figcaption")
				.textContent.trim(),
		}));
	const seekReady = (frame) =>
		videos.every(
			(video) =>
				video.paused &&
				!video.seeking &&
				video.readyState >= 2 &&
				Math.abs(video.currentTime - (frame + 0.5) / 30) < 0.01,
		);
	await waitFor("both first paused VMAF frames", () => seekReady(0));
	await new Promise((resolve) => requestAnimationFrame(resolve));
	const initial = capture();
	const seeks = [];
	for (const frame of [30, 75, 45]) {
		await enterPosition(input, frame);
		await waitFor(`the Safari seek to frame ${frame}`, () => seekReady(frame));
		await new Promise((resolve) => requestAnimationFrame(resolve));
		const timeLabel = Array.from(preview.querySelectorAll("span"), (label) =>
			label.textContent.trim(),
		).find((text) => text.startsWith("Measured frame "));
		seeks.push({ frame, timeLabel, videos: capture() });
	}
	(
		await waitFor("the enabled synchronized VMAF play button", () =>
			control(preview, "Play both"),
		)
	).click();
	const played = await waitFor("synchronized decoded VMAF frames", () => {
		if (
			!control(preview, "Pause both") ||
			videos.some((video) => video.seeking)
		)
			return null;
		const samples = capture();
		const [left, right] = samples;
		return samples.every(
			(video) => !video.paused && video.decodedFrame >= 55,
		) && Math.abs(left.decodedFrame - right.decodedFrame) <= 2
			? samples
			: null;
	});
	control(preview, "Pause both").click();
	await waitFor("both VMAF tracks to pause", () =>
		videos.every((video) => video.paused),
	);
	return { seeks, vmafPlayback: { initial, played } };
}

async function exerciseCambi() {
	const load = new Promise((resolve) =>
		wrapper.addEventListener("load", resolve, { once: true }),
	);
	wrapper.src = wrapper.dataset.cambi;
	await load;
	const page = wrapper.contentDocument;
	const origins = [0.5, 1];
	const tracks = ["A", "B"];
	const context = markerContext();
	const frames = new Map();
	const observer = new MutationObserver(() => {
		for (const video of page.querySelectorAll(`${previewSelector} video`)) {
			if (frames.has(video)) continue;
			const state = {};
			function watch(_time, { mediaTime, presentedFrames, presentationTime }) {
				state.last = { mediaTime, presentedFrames, presentationTime };
				state.first ??= state.last;
				state.handle = video.requestVideoFrameCallback(watch);
			}
			frames.set(video, state);
			state.handle = video.requestVideoFrameCallback(watch);
		}
	});
	observer.observe(page, { childList: true, subtree: true });
	try {
		const preview = await openPreview();
		preview.scrollIntoView({ block: "start" });
		const input = preview.querySelector("input[type=number]");
		const videos = Array.from(preview.querySelectorAll("video"));
		if (!input || videos.length !== 2)
			throw new Error("Expected both CAMBI preview tracks");
		const displayedAt = (seconds, frame) => {
			const seekCompleted = videos.every(
				(video, slot) =>
					video.readyState >= 2 &&
					video.videoWidth === 160 &&
					video.videoHeight === 90 &&
					video.paused &&
					!video.seeking &&
					Math.abs(video.currentTime - origins[slot] - seconds) < 0.02,
			);
			if (!seekCompleted) return null;
			const markers = videos.map((video) => decodeMarker(context, video));
			return markers.every(
				(marker, slot) =>
					marker.decodedFrame === frame && marker.decodedTrack === tracks[slot],
			)
				? markers
				: null;
		};
		const firstMarkers = await waitFor(
			"the first paused CAMBI frames",
			() =>
				!input.disabled &&
				videos.every((video) => frames.get(video)?.first) &&
				displayedAt(0, 0),
		);
		const initial = videos.map((video, slot) => ({
			...frames.get(video).first,
			...firstMarkers[slot],
			paused: video.paused,
		}));
		const seeks = [];
		for (const { seconds, frame } of [
			{ seconds: 2.85, frame: 85 },
			{ seconds: 1.25, frame: 37 },
		]) {
			await enterPosition(input, seconds);
			const displayed = await waitFor(
				`the decoded CAMBI frame ${frame} after seeking to ${seconds}s`,
				() => displayedAt(seconds, frame),
			);
			seeks.push({
				seconds,
				clocks: videos.map((video) => video.currentTime),
				displayed,
				captions: Array.from(preview.querySelectorAll("figcaption"), (label) =>
					label.textContent.trim().split(" · CAMBI ").at(-1),
				),
			});
		}
		const play = await waitFor("the enabled synchronized play button", () =>
			control(preview, "Play both"),
		);
		const from = seeks.at(-1).seconds;
		const priorCounts = videos.map(
			(video) => frames.get(video).last.presentedFrames,
		);
		const requestedAt = page.defaultView.performance.now();
		play.click();
		const played = await waitFor(
			"fresh synchronized CAMBI presentations after Play",
			() => {
				if (
					!control(preview, "Pause both") ||
					videos.some((video) => video.paused || video.seeking)
				)
					return null;
				const rendered = videos.map((video) => frames.get(video).last);
				const relative = rendered.map(
					(frame, slot) => frame.mediaTime - origins[slot],
				);
				if (
					Math.abs(relative[0] - relative[1]) >= 0.1 ||
					!rendered.every(
						(frame, slot) =>
							frame.presentedFrames > priorCounts[slot] &&
							frame.presentationTime > requestedAt &&
							relative[slot] >= from + 0.25 &&
							relative[slot] <= from + 0.8,
					)
				)
					return null;
				const samples = rendered.map((frame, slot) => ({
					...frame,
					...decodeMarker(context, videos[slot]),
				}));
				return samples.every(
					(sample, slot) =>
						sample.decodedTrack === tracks[slot] &&
						Math.abs(sample.decodedFrame - relative[slot] * 30) <= 2,
				)
					? samples
					: null;
			},
		);
		control(preview, "Pause both").click();
		await waitFor("both CAMBI tracks to pause", () =>
			videos.every((video) => video.paused),
		);
		return { initial, seeks, playback: { requestedAt, priorCounts, played } };
	} finally {
		observer.disconnect();
		for (const [video, { handle }] of frames)
			video.cancelVideoFrameCallback(handle);
	}
}

const result = {};
Promise.resolve()
	.then(async () => {
		Object.assign(result, await exerciseVmaf());
		result.cambi = await exerciseCambi();
		return result;
	})
	.catch((error) => {
		const page = wrapper.contentDocument;
		return {
			...result,
			failed: error.message,
			page: page && {
				title: page.title,
				lang: page.documentElement.lang,
				videos: Array.from(
					page.querySelectorAll(`${previewSelector} video`),
					(video) => ({
						ready: video.readyState,
						network: video.networkState,
						error: video.error?.code,
						time: video.currentTime,
						width: video.videoWidth,
						paused: video.paused,
					}),
				),
				controls: Array.from(
					page.querySelectorAll("button[aria-expanded]"),
					(button) => ({
						label: button.textContent.trim(),
						expanded: button.getAttribute("aria-expanded"),
						disabled: button.disabled,
					}),
				).filter(({ label }) => label.includes("comparison preview")),
				headings: Array.from(page.querySelectorAll("h1,h2"), (h) =>
					h.textContent.trim(),
				).slice(0, 5),
				scripts: page.scripts.length,
				compareRequests: wrapper.contentWindow.performance
					.getEntriesByType("resource")
					.filter(({ name }) => name.includes("/api/vmaf-jobs/")).length,
			},
		};
	})
	.then((result) =>
		fetch("receipt", { method: "POST", body: JSON.stringify(result) }),
	);
