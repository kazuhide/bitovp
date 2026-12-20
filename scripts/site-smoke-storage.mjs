import assert from "node:assert/strict";

// Drive the installed storage and intake clients with the tab's sample catalog.
export async function smokeStorage({ page, visit, locale }) {
	const text = (en, ja) => (locale === "ja" ? ja : en);
	const main = page.locator("main");
	const button = (name, scope = main) =>
		scope.getByRole("button", { name, exact: true });
	const row = main.getByRole("row", { name: /studio-broll-8s-1080p\.mp4/ });
	const file = "samples/studio-broll-8s-1080p.mp4";
	const dialog = page.getByRole("dialog");
	async function open() {
		await visit("/storage");
		await main
			.locator("#storage-credential")
			.selectOption("de000000-0000-4000-8000-000000000401");
		await button("Sample input").click();
		await row.waitFor();
	}
	await open();
	await button(
		text("Use current prefix as output", "現在のプレフィックスを出力先にする"),
	).click();
	await main.locator("#preset-label").fill("Demo review");
	await main.locator("#preset-role").selectOption("OUTPUT");
	await main
		.locator("form")
		.filter({ has: page.locator("#preset-label") })
		.locator("button[type=submit]")
		.click();
	await button("Demo review").waitFor();

	await button(`${text("Inspect", "検査")} ${file}`, row).click();
	await dialog.getByText("1920×1080", { exact: true }).waitFor();
	await dialog.getByText("0:08.000", { exact: true }).waitFor();
	await page.keyboard.press("Escape");
	await dialog.waitFor({ state: "hidden" });
	async function useAsInput(alias) {
		await button(text("Use as input", "入力に使う"), row).click();
		await main.locator(`a[href="#/demo/vod/new?demoSource=${alias}"]`).click();
		await button(
			/^2\. /,
			page.getByRole("navigation", {
				name: text("Wizard steps", "ウィザードのステップ"),
			}),
		).click();
		await main.getByText(`demo-media / ${file}`, { exact: true }).waitFor();
	}
	await useAsInput("studio-s3");

	await visit("/storage");
	await button(
		text("Add a sample credential", "サンプルの認証情報を追加"),
	).click();
	await dialog
		.getByRole("combobox", { name: text("Destination", "接続先") })
		.selectOption("GENERIC_S3");
	await button(text("Add sample", "サンプルを追加"), dialog).click();
	await dialog.waitFor({ state: "hidden" });
	const label = "Demo · Studio · GENERIC_S3";
	await main.locator("#storage-credential").selectOption({ label });
	await button("demo-media").click();
	await button("samples/").click();
	await useAsInput("studio-generic-1");
	await main
		.getByRole("group", { name: `demo-media / ${file}` })
		.getByText(label, { exact: true })
		.waitFor();

	await open();
	await button("Demo review").waitFor();
	const qc = text("Run File QC", "ファイル QC を実行");
	await button(`${qc} ${file}`, row).click();
	await button(qc, dialog).click();
	await page.waitForURL(/#\/demo\/qc\/files\/[a-f0-9-]+/);
	await main
		.getByText(/studio-broll-8s-1080p\.mp4/)
		.first()
		.waitFor();
	await visit("/vod/intake");
	const preview = button(text("Preview work orders", "作業指示を確認"));
	const queue = button(
		text("Queue all eligible orders (2)", "対象の作業指示を一括登録 (2)"),
	);
	await button(text("Load sample JSON", "JSON の例を使う")).click();
	assert.equal(await main.locator("input[type=file]").count(), 0);
	const source = main.locator("#intake-text");
	const orders = JSON.parse(await source.inputValue()).orders;
	assert.equal(orders.length, 2);
	await source.fill(
		JSON.stringify(
			Array.from({ length: 6 }, (_, i) => ({
				...orders[0],
				id: `sample-${i}`,
			})),
		),
	);
	await preview.click();
	await main
		.getByText(
			text(
				"Enter one to five orders.",
				"作業指示を 1〜5 件で入力してください。",
			),
			{ exact: true },
		)
		.waitFor();
	await button(text("Load sample JSON", "JSON の例を使う")).click();
	await preview.click();
	await queue.waitFor();
	await button(text("Load sample CSV", "CSV の例を使う")).click();
	assert.equal(await queue.count(), 0);
	assert.match(await source.inputValue(), /"Harbor, morning"/);
	await preview.click();
	await queue.click();
	const jobs = main.locator('a[href^="#/demo/vod/jobs/"]');
	await jobs.nth(1).waitFor();
	const ids = () =>
		jobs.evaluateAll((anchors) => anchors.map((a) => a.hash).sort());
	const submitted = await ids();
	assert.equal(new Set(submitted).size, 2);
	await preview.click();
	await jobs.nth(1).waitFor();
	assert.deepEqual(await ids(), submitted);
	await jobs.first().click();
	await main
		.locator("h1")
		.filter({ hasText: /Harbor, morning|Studio/ })
		.waitFor();
	assert.equal(
		await page.locator("main video,main audio,.demo-notice").count(),
		0,
	);
	console.log(
		`PASS (${locale}): storage inspection, output preset, VOD and File QC transfers, JSON/CSV intake and two recovered work orders.`,
	);
}
