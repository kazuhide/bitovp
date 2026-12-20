import assert from "node:assert/strict";

// Exercise the real Live controls with the Pages transport. No terminal is
// launched and none of the generated commands are copied or executed.
export async function smokeLive({ page, visit, locale, setGpu }) {
	const id = "00000000-0000-4000-8000-000000000201";
	const ja = locale === "ja";
	const button = (root, name) =>
		root.getByRole("button", { name, exact: true });
	async function section(name) {
		const panel = page.locator(`#sec-${name}`);
		await panel.waitFor({ state: "attached" });
		if (await panel.evaluate((node) => node.matches("details:not([open])")))
			await panel.locator("> summary").click();
		return panel;
	}
	await visit(`/live/${id}`);
	await setGpu(true);
	const cue = await section("cue");
	await cue.locator("#scte-duration").fill("24");
	await button(cue, ja ? "キューを挿入" : "Insert cue").click();
	const preview = page.locator("#demo-live-changes");
	await preview.getByText(/#EXT-X-CUE-OUT:24/).waitFor();
	assert.match(await preview.innerText(), /#EXT-X-CUE-IN/);
	assert.match(await preview.innerText(), /#EXT-X-DATERANGE:ID="sample"/);
	await page.locator("#sec-vmaf").waitFor({ state: "attached" });
	await page.locator("#sec-feeders").waitFor({ state: "attached" });
	await setGpu(false);
	for (const card of ["#sec-feeders", "#sec-vmaf"])
		await page.locator(card).waitFor({ state: "detached" });
	const ingest = await section("ingest");
	await ingest.locator('[data-disclosure="external-send"] > button').click();
	await ingest
		.getByText(/OBS Studio/)
		.first()
		.waitFor();
	await ingest.locator('[data-disclosure="test-send-ffmpeg"] > button').click();
	const shell = ingest.locator('select[id$="-shell"]');
	await shell.selectOption("bash");
	const templates = ingest.locator("textarea");
	assert.match(
		await templates.first().inputValue(),
		/testsrc2=.*rtmp:\/\/203\.0\.113\.10\/live\/<STREAM_KEY>/,
	);
	assert.match(await templates.last().inputValue(), /ffArgs/);
	await shell.selectOption("powershell");
	assert.match(await templates.last().inputValue(), /Read-Host/);
	assert(
		!(await templates.allTextContents()).join("").includes("demo-stream-key"),
	);
	await setGpu(true);
	async function pickClip(panel) {
		await button(panel, ja ? "ストレージを参照…" : "Browse storage…").click();
		const picker = page.getByRole("dialog");
		await picker
			.locator("#picker-credential")
			.selectOption("de000000-0000-4000-8000-000000000401");
		await picker.locator("#picker-bucket").selectOption("demo-media");
		await button(picker, "samples/").click();
		const item = picker
			.getByRole("row")
			.filter({ hasText: "bbb-10s-1080p.mp4" });
		await button(item, ja ? "入力に使う" : "Use as input").click();
		await picker.waitFor({ state: "hidden" });
	}
	const insertion = await section("insertion");
	await pickClip(insertion);
	await button(insertion, ja ? "互換性を確認" : "Check compatibility").click();
	await insertion.getByText(/demo-media\/samples\//).waitFor();
	assert.doesNotMatch(await insertion.innerText(), /samples\/\//);
	const register = button(
		insertion,
		ja ? "コンテンツを登録" : "Register content",
	);
	await setGpu(false);
	assert(await register.isDisabled());
	await setGpu(true);
	await register.click();
	await insertion
		.getByText(/normalized-1920x1080-30-48000-2ch\.ts/)
		.first()
		.waitFor({ timeout: 8_000 });
	const feeder = await section("feeders");
	const start = button(feeder, ja ? "ファイル入力を開始" : "Start file input");
	await start.click();
	await pickClip(feeder);
	await start.click();
	await feeder.getByText("PUSHING", { exact: true }).first().waitFor();
	const capture = await section("vmaf");
	await capture.locator("#vmaf-window").fill("20");
	await button(capture, ja ? "VMAF をキャプチャ" : "Capture VMAF").click();
	await page.waitForURL(/#\/demo\/qc\/[a-f0-9-]{36}$/);
	console.log(
		`PASS (${locale}): simulated cue, CPU external send templates, GPU file input and Live VMAF report.`,
	);
}
