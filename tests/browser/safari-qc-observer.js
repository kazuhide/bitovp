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
	// Read the encoded marker from the video element's actual paused image.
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

async function exercise() {
	const preview = await waitFor(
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
	preview.scrollIntoView({ block: "start" });
	const input = preview.querySelector("input[type=number]");
	const videos = Array.from(preview.querySelectorAll("video"));
	if (!input || videos.length !== 2)
		throw new Error("Expected two video surfaces and the selected frame input");
	await waitFor("both video headers to load", () =>
		videos.every((video) => video.readyState >= 1 && video.videoWidth > 0),
	);
	const canvas = document.createElement("canvas");
	canvas.width = 160;
	canvas.height = 90;
	const context = canvas.getContext("2d", { willReadFrequently: true });
	if (!context)
		throw new Error("Canvas is unavailable for video frame readback");
	const native = wrapper.contentWindow;
	const seeks = [];
	for (const frame of [30, 75, 45]) {
		const requestedTime = (frame + 0.5) / 30;
		input.focus({ preventScroll: true });
		Object.getOwnPropertyDescriptor(
			native.HTMLInputElement.prototype,
			"value",
		).set.call(input, String(frame));
		input.dispatchEvent(new native.Event("input", { bubbles: true }));
		await new Promise((resolve) => requestAnimationFrame(resolve));
		input.blur();
		await waitFor(`the Safari seek to frame ${frame}`, () =>
			videos.every(
				(video) =>
					!video.seeking &&
					video.readyState >= 2 &&
					Math.abs(video.currentTime - requestedTime) < 0.01,
			),
		);
		await new Promise((resolve) => requestAnimationFrame(resolve));
		const timeLabel = Array.from(preview.querySelectorAll("span"), (label) =>
			label.textContent.trim(),
		).find((text) => text.startsWith("Measured frame "));
		seeks.push({
			frame,
			timeLabel,
			videos: videos.map((video) => ({
				paused: video.paused,
				width: video.videoWidth,
				height: video.videoHeight,
				duration: video.duration,
				currentTime: video.currentTime,
				...decodeMarker(context, video),
				caption: video.parentElement
					.querySelector("figcaption")
					.textContent.trim(),
			})),
		});
	}
	return { seeks };
}

exercise()
	.catch((error) => {
		const page = wrapper.contentDocument;
		return {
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
