import assert from "node:assert/strict";

// Run in a clean demo tab. The same mounted editor must retain the edit when
// switching to CPU-only and its prepared input must pass the real Review step.
export async function smokeTimeline({ page, visit, locale, setGpu }) {
	const ja = locale === "ja";
	const text = (en, jaLabel) => (ja ? jaLabel : en);
	const button = (name, scope = page) =>
		scope.getByRole("button", { name, exact: true });
	const step = (name) =>
		button(
			name,
			page.getByRole("navigation", {
				name: text("Wizard steps", "ウィザードのステップ"),
			}),
		).click();
	const job = "00000000-0000-4000-8000-000000000101";
	const demoName = text("Timeline rehearsal", "タイムラインの確認");
	const broll = "studio-broll-8s-1080p.mp4";
	const narration = "narration-ja-10s.wav";
	const title = "title-card-1080p.png";
	async function addObject(file, fixed = false) {
		await button(
			fixed
				? text("Add fixed source", "固定素材を追加")
				: text("Add source", "素材を追加"),
		).click();
		const picker = page.getByRole("dialog");
		await picker
			.locator("#picker-credential")
			.selectOption("de000000-0000-4000-8000-000000000401");
		await picker.locator("#picker-bucket").selectOption("demo-media");
		await button("samples/", picker).click();
		const row = picker.getByRole("row").filter({ hasText: file });
		await button(text("Use as input", "入力に使う"), row).click();
		if (fixed) await button(text("Save", "保存"), picker).click();
		await picker.waitFor({ state: "hidden" });
	}

	await visit(`/vod/new?from=${job}`);
	await setGpu(true);
	await page.locator("#wz-name").fill(demoName);
	await step(/^2\. /);
	await button(text("Edit on timeline", "タイムラインで編集")).click();
	await button(
		/(?:big-buck-bunny-10s|bbb-10s-1080p)\.mp4(?: to sequence|をタイムラインへ追加)$/,
	).click();
	await addObject(broll);
	await button(
		text(`Add ${broll} to sequence`, `${broll}をタイムラインへ追加`),
	).click();
	const monitor = page.getByRole("region", {
		name: text("Input timeline preview", "入力タイムラインのプレビュー"),
		exact: true,
	});
	const play = monitor.locator("button[data-preview-play]");
	const position = monitor.getByRole("slider");
	await monitor.getByText(`V1 · ${broll}`, { exact: true }).waitFor();
	assert.equal(await monitor.locator("video,audio").count(), 0);
	await position.press("Home");
	await monitor.getByText("V1 · bbb-10s-1080p.mp4", { exact: true }).waitFor();
	await play.click();
	await page.waitForFunction(
		(input) => Number(input.value) > 0,
		await position.elementHandle(),
	);
	await play.click();
	assert.equal(await play.getAttribute("aria-pressed"), "false");

	await addObject(title, true);
	const place = button(text(`Place ${title} on V1`, `${title}をV1に配置`));
	await place.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("spinbutton").fill("3");
	await button(text("Place", "配置"), dialog).click();
	await monitor.getByText(`V1 · ${title}`, { exact: true }).waitFor();
	assert.equal(await position.getAttribute("max"), "20999");

	await addObject(narration);
	await button(
		text(`Preview ${narration}`, `${narration}をプレビュー`),
	).click();
	await monitor.getByText(`A1 · ${narration}`, { exact: true }).waitFor();
	await button(text("Replace selected interval", "選択区間を差し替え")).click();
	await monitor.getByText(`V1 · ${title}`, { exact: true }).waitFor();
	await monitor.getByText(`A1 · ${narration}`, { exact: true }).waitFor();
	await setGpu(false);
	assert(await play.isDisabled());
	assert(await place.isDisabled());
	assert.equal(await monitor.locator("svg").count(), 0);
	await button(
		text("Prepare encoding input", "エンコード用素材を準備"),
	).click();
	await button(
		text("Encoding input ready", "エンコード用素材：準備済み"),
	).waitFor();
	await step(/^8\. /);
	await button(text("Create demo job", "デモジョブを作成")).click();
	await page.getByRole("heading", { name: demoName, exact: true }).waitFor();
	assert(page.url().includes("#/demo/vod/jobs/"));
	await setGpu(true);
	console.log(
		`PASS (${locale}): illustrated VOD cuts, still placement, audio replacement and CPU-only preparation through job creation.`,
	);
}
