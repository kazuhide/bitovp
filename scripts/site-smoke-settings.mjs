import { expect } from "@playwright/test";

export async function smokeSettings({ page, visit, locale, setGpu }) {
	const text = (en, ja) => (locale === "ja" ? ja : en);
	const button = (name) => page.getByRole("button", { name, exact: true });
	const main = page.locator("main");
	await visit("/settings/watch-folders");
	await button(text("Review changes", "差分を確認")).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText("demo-media/archive/");
	await expect(dialog).toContainText("demo-media/encodings/");
	await button(
		text("Approve revision 2 and resume", "設定 v2 で承認・再開"),
	).click();
	await expect(dialog).toHaveCount(0);
	await expect(main.getByText("SUBMITTED", { exact: true })).toHaveCount(2);
	await button(text("Simulate file arrival", "サンプルの到着を再現")).click();
	const created = main.getByRole("link", {
		name: text("View created VOD job", "作成した VOD ジョブを見る"),
	});
	await expect(created).toHaveAttribute("href", /^#\/demo\/vod\/jobs\//);
	await created.click();
	await expect(main.locator("h1")).toContainText("arrival-");
	await visit("/settings/live");
	const reserve = text("Reserve key", "キーを予約");
	await button(reserve).click();
	await dialog.locator('input[name="name"]').fill("Studio reservation");
	await dialog.getByRole("button", { name: reserve, exact: true }).click();
	await expect(main).toContainText("Studio reservation");
	await button(text("Reveal key", "キーを表示")).first().click();
	await expect(
		main.locator('input[readonly][value^="demo-only-"]'),
	).toHaveCount(1);
	await main
		.getByRole("tab", { name: text("DNS mappings", "DNS マッピング") })
		.click();
	await expect(main).toContainText("studio.ingest.example.invalid");
	await main
		.getByRole("tab", { name: text("Standby pools", "スタンバイプール") })
		.click();
	await expect(main).toContainText("Demo standby");
	await expect(main).toContainText(text("No charges", "料金は発生しません"));
	await main
		.locator("#sp-cred")
		.selectOption("de000000-0000-4000-8000-000000000401");
	await main.locator("#sp-account").selectOption({ index: 1 });
	await main.locator("#sp-bucket").fill("demo-media");
	await main.locator("#sp-prefix").fill("probes/startup/");
	await button(text("Verify & save", "検証して保存")).click();
	const launch = button(text("Launch probes", "プローブを開始"));
	await expect(launch).toBeDisabled();
	await main.locator("#sp-count").fill("3");
	await main
		.getByRole("checkbox", {
			name: text("I understand the example", "試算の内容を確認しました"),
		})
		.check();
	await launch.click();
	const probes = main.getByText(/^probe-[a-f0-9]{8}-/);
	await expect(probes).toHaveCount(3);
	await expect(
		main.getByRole("cell", { name: "14s", exact: true }).first(),
	).toBeVisible();
	await page.reload();
	await expect(probes).toHaveCount(3);
	await visit("/live");
	await expect(main.locator("h1")).toBeVisible();
	await expect(probes).toHaveCount(0);
	await visit("/settings/webhooks");
	await expect(main).toContainText("LIVE_ENCODING_HEARTBEAT");
	await expect(main).toContainText("ENCODING_FINISHED");
	await main.getByRole("combobox").first().selectOption("quick-tunnel");
	await expect(main).toContainText("tunnel.example.invalid");
	await setGpu(false);
	await page.reload();
	await expect(page.locator('.demo-mode [value="cpu"]')).toBeChecked();
	await expect(main).toContainText("tunnel.example.invalid");
	await page.locator('.demo-mode [value="cpu"]').press("ArrowLeft");
	await expect(page.locator('.demo-mode [value="gpu"]')).toBeChecked();
	await page.setViewportSize({ width: 390, height: 860 });
	await expect
		.poll(() =>
			page
				.locator(".demo-banner")
				.evaluate((el) => el.scrollWidth <= el.clientWidth),
		)
		.toBe(true);
	await page.setViewportSize({ width: 1680, height: 1120 });
}
