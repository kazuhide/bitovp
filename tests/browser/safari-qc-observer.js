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

function observeSeek(video) {
	const deadline = performance.now() + 8_000;
	let presentedTime;
	let handle;
	const observe = (_now, metadata) => {
		presentedTime = metadata.mediaTime;
		if (performance.now() < deadline)
			handle = video.requestVideoFrameCallback(observe);
	};
	handle = video.requestVideoFrameCallback(observe);
	return {
		read: () => presentedTime,
		close: () => video.cancelVideoFrameCallback(handle),
	};
}

async function exercise() {
	const open = await waitFor(
		"the real QC comparison control",
		() =>
			Array.from(
				wrapper.contentDocument?.querySelectorAll("button") ?? [],
			).find(
				(button) =>
					button.textContent.trim() === "Open comparison preview" &&
					!button.disabled,
			),
		65_000,
	);
	open.click();
	const preview = await waitFor("the comparison previews", () =>
		wrapper.contentDocument.querySelector(previewSelector),
	);
	const input = preview.querySelector("input[type=number]");
	const videos = Array.from(preview.querySelectorAll("video"));
	if (!input || videos.length !== 2)
		throw new Error("Expected two video surfaces and the selected frame input");
	await waitFor("both native video decoders to start", () =>
		videos.every(
			(video) =>
				video.readyState >= 2 &&
				video.getVideoPlaybackQuality().totalVideoFrames > 0,
		),
	);
	const seeks = [];
	for (const frame of [30, 75, 45]) {
		const observers = videos.map(observeSeek);
		try {
			const native = wrapper.contentWindow;
			input.focus({ preventScroll: false });
			Object.getOwnPropertyDescriptor(
				native.HTMLInputElement.prototype,
				"value",
			).set.call(input, String(frame));
			input.dispatchEvent(new native.Event("input", { bubbles: true }));
			await new Promise((resolve) => requestAnimationFrame(resolve));
			input.blur();
			await waitFor(`the Safari seek and presented frame ${frame}`, () =>
				videos.every(
					(video, index) =>
						!video.seeking &&
						video.readyState >= 2 &&
						Math.abs(video.currentTime - (frame + 0.5) / 30) < 0.01 &&
						Number.isFinite(observers[index].read()),
				),
			);
			const timeLabel = Array.from(preview.querySelectorAll("span"), (label) =>
				label.textContent.trim(),
			).find((text) => text.startsWith("Measured frame "));
			seeks.push({
				frame,
				timeLabel,
				videos: videos.map((video, index) => ({
					paused: video.paused,
					width: video.videoWidth,
					height: video.videoHeight,
					duration: video.duration,
					decoded: video.getVideoPlaybackQuality().totalVideoFrames,
					currentTime: video.currentTime,
					mediaTime: observers[index].read(),
					caption: video.parentElement
						.querySelector("figcaption")
						.textContent.trim(),
				})),
			});
		} finally {
			for (const observer of observers) observer.close();
		}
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
