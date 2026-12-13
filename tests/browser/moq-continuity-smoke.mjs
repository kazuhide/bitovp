// Local browser probe. No installation, encoder, relay or provider session.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { chromium } from "@playwright/test";

const args = process.argv.slice(2);
const quick = args.length === 1 && args[0] === "--quick";
assert(
	quick || !args.length,
	"Usage: node tests/browser/moq-continuity-smoke.mjs [--quick]",
);
const origin = "https://local-observation.invalid";
const scripts = new Map();
for (const name of [
	"video-progress",
	"video-statistics",
	"canvas-surface",
	"continuity",
]) {
	const path = new URL(
		`../../apps/web/src/lib/moq-player/${name}.ts`,
		import.meta.url,
	);
	scripts.set(
		`${origin}/${name}`,
		stripTypeScriptTypes(await readFile(path, "utf8")),
	);
}
const browser = await chromium.launch({ headless: true });
try {
	const page = await browser.newPage({ serviceWorkers: "block" });
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.name));
	await page.route("**/*", (route) => {
		const url = route.request().url();
		if (url === origin + "/")
			return route.fulfill({
				contentType: "text/html",
				body: "<main><video autoplay muted playsinline></video></main>",
			});
		if (scripts.has(url))
			return route.fulfill({
				contentType: "text/javascript",
				body: scripts.get(url),
			});
		return route.abort();
	});
	await page.goto(origin);
	const target = await page.evaluate(async (shortRun) => {
		const { observeMoqVideo } = await import("/video-progress");
		const { MOQ_CONTINUITY_TARGET_MS } = await import("/continuity");
		const canvas = document.createElement("canvas");
		canvas.width = 160;
		canvas.height = 90;
		const context = canvas.getContext("2d");
		const video = document.querySelector("video");
		let frames = 0;
		const tick = setInterval(() => {
			context.fillStyle = `hsl(${++frames % 360} 72% 54%)`;
			context.fillRect(0, 0, 160, 90);
			context.fillStyle = "white";
			context.fillText(String(frames), 12, 33);
		}, 100);
		video.srcObject = canvas.captureStream(10);
		window.observation = { freeze: () => clearInterval(tick), failed: false };
		window.observation.controller = observeMoqVideo(
			document.querySelector("main"),
			() => {},
			() => {
				window.observation.failed = true;
			},
			{
				startedAt: performance.now(),
				source: () => undefined,
				onStatistics(s) {
					window.observation.last = s.continuity;
				},
			},
		);
		await video.play();
		return shortRun ? 10000 : MOQ_CONTINUITY_TARGET_MS;
	}, quick);
	assert.equal(target, quick ? 10000 : 1800000);
	console.log(
		"Local Chromium frame observation",
		browser.version(),
		"target ms",
		target,
	);
	await page.waitForFunction(
		(ms) => {
			const { last, failed } = window.observation;
			return failed || last?.interruptions > 0 || last?.currentMs >= ms;
		},
		target,
		{ timeout: target + 30000, polling: 500 },
	);
	const playing = await page.evaluate(() => {
		const { last, failed, freeze } = window.observation;
		freeze();
		return { last, failed };
	});
	assert.equal(playing.failed, false);
	assert.equal(playing.last.basis, "presented");
	assert.equal(playing.last.interruptions, 0);
	assert(playing.last.currentMs >= target);
	console.log("Moving source", playing.last);
	await page.waitForFunction(
		() => window.observation.last.interruptions > 0,
		null,
		{ timeout: 10000, polling: 100 },
	);
	const frozen = await page.evaluate(() => {
		const { last, failed, controller } = window.observation;
		controller.disposeSurface();
		return { last, failed };
	});
	assert.equal(frozen.failed, false);
	assert.equal(frozen.last.currentMs, null);
	assert.equal(frozen.last.interruptions, 1);
	assert(frozen.last.longestMs >= playing.last.currentMs);
	assert.deepEqual(errors, []);
	console.log("Frozen source", frozen.last);
	console.log(
		"PASS local observation only. No transport or encoder was exercised.",
	);
} finally {
	await browser.close();
}
