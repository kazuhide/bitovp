import assert from "node:assert/strict";

export async function smokePresets({ page, visit, locale }) {
	const ja = locale === "ja";
	const button = (root, name) =>
		root.getByRole("button", { name, exact: true });
	const heading = (name) => page.getByRole("heading", { name, exact: true });
	const template = (name) =>
		page.getByRole("listitem").filter({ has: heading(name) });
	const copyName = ja ? "試作用コピー" : "Sample rehearsal";
	const renamed = ja ? "スタジオ用設定" : "Studio rehearsal";
	await visit("/templates");
	await page.waitForURL(/#\/demo\/presets\?tab=templates$/);
	await page
		.getByText(
			ja ? "テンプレートの複製・名前変更" : "Duplicate or rename a template",
			{ exact: true },
		)
		.click();
	const source = page.locator("#demo-template-source");
	await source.selectOption({ label: "VOD · Watch · H.264 ABR" });
	const name = page.locator("#demo-template-name");
	await name.fill(copyName);
	await button(page, ja ? "複製" : "Duplicate").click();
	await heading(copyName).waitFor();
	// Always target the new copy, even if a list refetch is in progress.
	await source.selectOption({ label: `VOD · ${copyName}` });
	await name.fill(renamed);
	await button(page, ja ? "名前を変更" : "Rename").click();
	const row = template(renamed);
	await row.locator('a[href^="#/demo/vod/new?editPreset="]').click();
	await page.locator("#wz-name").waitFor();
	await visit("/presets");
	await button(row, ja ? "削除" : "Delete").click();
	await button(row, ja ? "本当に削除しますか?" : "Really delete?").click();
	await heading(renamed).waitFor({ state: "detached" });
	await heading("Watch · H.264 ABR").waitFor();
	await page.locator('nav a[href="#/demo/presets?tab=delivery"]').click();
	const spec = "mezz-h264-1080p-50m";
	await page.locator(`a[href="#/demo/vod/new?deliveryPreset=${spec}"]`).click();
	await page.waitForFunction(
		(id) => document.querySelector("#wz-name")?.value === id,
		spec,
	);
	await visit("/presets?tab=samples");
	const samples = page.locator(
		'main a[href^="#/demo/live/new?preset="],main a[href^="#/demo/vod/new?preset="]',
	);
	await samples.first().waitFor();
	assert((await samples.count()) >= 66);
	await visit("/live/00000000-0000-4000-8000-000000000201");
	await page.locator('#demo-live-changes a[href$="/metrics"]').click();
	await page.waitForURL(/\/runs\/[a-f0-9-]+\/metrics$/);
	await page
		.getByText(
			ja
				? "配信と視聴の指標はデモ用のサンプル値です。"
				: "Broadcast and playback metrics show sample values.",
			{ exact: true },
		)
		.waitFor();
	await page
		.getByText(/\d\.\d+ Mbps/)
		.first()
		.waitFor();
	assert.equal(await page.locator("video,audio").count(), 0);
	console.log(
		`PASS (${locale}): template copy, rename, edit and deletion, delivery and sample galleries, simulated run metrics.`,
	);
}
