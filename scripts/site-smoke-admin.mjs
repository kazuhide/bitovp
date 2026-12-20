import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function smokeAdmin({ page, visit, locale }) {
	const ja = locale === "ja";
	const main = page.locator("main");
	const go = (key) => visit(`/settings${key ? `/${key}` : ""}`);
	await go("");
	const link = main.locator('a[href="#/demo/settings/features"]');
	await link.first().click();
	const qc = main.locator("#feat-qc-vmaf");
	await expect(qc).toBeChecked();
	await qc.click();
	await expect(qc).not.toBeChecked();
	await page.reload();
	await expect(qc).not.toBeChecked();
	await expect(page.locator('a[href="#/demo/qc"]:visible')).toHaveCount(0);
	await visit("/qc/files");
	await expect(
		main.getByRole("heading", {
			level: 1,
			name: ja ? "QC / VMAF は無効です" : "QC / VMAF is disabled",
			exact: true,
		}),
	).toBeVisible();
	await main.locator('a[href="#/demo/settings/features"]').first().click();
	await qc.click();
	await expect(qc).toBeChecked();
	await go("users");
	const user = main
		.locator("li")
		.filter({ hasText: "viewer@example.invalid" })
		.locator("select");
	await user.selectOption("OPERATOR");
	await expect(user).toHaveValue("OPERATOR");
	await go("credentials");
	await main
		.getByRole("button", {
			name: ja ? "認証情報を追加" : "Add credential",
			exact: true,
		})
		.click();
	const dialog = page.getByRole("dialog");
	await dialog
		.getByText(ja ? "サンプルを追加" : "Add sample", { exact: true })
		.click();
	await expect(
		main.getByText("Demo · Studio · NOTIFICATION_WEBHOOK", { exact: true }),
	).toBeVisible();
	await go("bitmovin");
	await main
		.getByRole("button", {
			name: ja ? "疎通確認" : "Test connection",
			exact: true,
		})
		.click();
	await expect(main.getByText(/demo@example\.invalid/)).toBeVisible();
	await go("player");
	await main.locator("#player-provider").selectOption("bitmovin");
	for (const selector of ["#player-license", "#analytics-license"]) {
		await expect(main.locator(selector)).toHaveValue("demo-only");
		await expect(main.locator(selector)).not.toBeEditable();
	}
	await go("encoding-native/operations");
	await main.locator('select[id$="-account"]').selectOption({ index: 1 });
	const action = main.locator('select[id$="-action"]');
	await action.selectOption("create-aspera-input");
	for (const name of ["username", "password", "token"]) {
		await expect(main.locator(`input[name="${name}"]`)).not.toBeEditable();
	}
	await action.selectOption("create-local-input");
	const form = main.locator('form:has(input[name="path"])');
	await form.locator('input[name="name"]').fill("Studio");
	await form.locator('input[name="path"]').fill("/demo");
	await form.locator('[type="submit"]').first().click();
	await expect(
		main.locator('a[href*="action=delete-local-input"]').first(),
	).toBeVisible();
	await go("api-coverage");
	await expect(main.getByTestId("current-endpoints")).toBeVisible();
	const screen = page.viewportSize();
	await page.setViewportSize({ width: 390, height: 850 });
	try {
		for (const path of [
			"",
			"bitmovin",
			"credentials",
			"features",
			"player",
			"users",
			"tokens",
			"organizations",
			"access-audit",
			"notifications",
			"api-coverage",
			"branding",
			"error-definitions",
			"operation-analytics",
			"encoding-native",
			"encoding-native/codecs",
			"encoding-native/manifests",
			"encoding-native/operations",
			"encoding-native/statistics",
			"infrastructure",
			"vmaf",
			"clip-editing",
			"live",
			"watch-folders",
			"webhooks",
			"reset",
		]) {
			await go(path);
			await expect(main.locator("h1").first()).toBeVisible();
			await expect(
				main.locator(
					'input[type="password"], input[type="file"], audio,video,[role="alert"]',
				),
			).toHaveCount(0);
			await expect(page.locator(".demo-notice")).toHaveCount(0);
			assert.equal(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= window.innerWidth,
				),
				true,
				`${path} overflows the viewport (${locale})`,
			);
		}
	} finally {
		if (screen) await page.setViewportSize(screen);
	}
	const restore = main.getByRole("button", {
		name: ja ? "サンプルを復元する" : "Restore samples",
		exact: true,
	});
	await expect(restore).toBeDisabled();
	await main.getByRole("checkbox").check();
	await Promise.all([page.waitForEvent("load"), restore.click()]);
	await expect(page).toHaveURL(/#\/demo$/);
	await expect(main.locator("h1").first()).toBeVisible();
	const restored = await page.evaluate(async () => {
		const users = await (await fetch("/api/users")).json();
		const connections = await (await fetch("/api/credentials")).json();
		return [
			users.users.find((u) => u.email === "viewer@example.invalid").role,
			connections.some(
				(row) => row.label === "Demo · Studio · NOTIFICATION_WEBHOOK",
			),
		];
	});
	assert.deepEqual(restored, ["VIEWER", false]);
}
