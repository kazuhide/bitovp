import { expect, type Page } from "@playwright/test";

const WIZARDS = [
	{ screen: "vod", path: "/vod/new?flow=streaming", field: "#wz-name" },
	{ screen: "live", path: "/live/new", field: "#lw-name" },
] as const;
// Leave room for a classic scrollbar in a 1280px desktop window.
const DESKTOP_CONTENT_WIDTH = 1264;
const PLAN_COLUMN_WIDTH = 1280;
const WIDTHS = [
	320,
	DESKTOP_CONTENT_WIDTH,
	1280,
	1366,
	1440,
	1536,
	1920,
] as const;

type LayoutMeasurement = {
	screen: "vod" | "live";
	width: number;
	documentWidth: number;
	nameY: number;
	stepRows: number;
	tabsOverflow: boolean;
};

export async function verifyWizardLayout(
	page: Page,
	locale: string,
	record?: (measurement: LayoutMeasurement) => Promise<void>,
): Promise<void> {
	for (const { screen, path, field } of WIZARDS) {
		await page.goto(path);
		await expect(page.locator("html")).toHaveAttribute("lang", locale);
		const name = page.locator(field);
		const stepBar = page.getByTestId("wizard-step-bar");
		const steps = stepBar.getByRole("navigation");
		const buttons = steps.getByRole("button");
		const planColumn = page.getByTestId("wizard-plan-column");
		await expect(name).toBeVisible();
		await expect(buttons).toHaveCount(8);

		for (const width of WIDTHS) {
			await page.setViewportSize({ width, height: 1000 });
			if (width >= PLAN_COLUMN_WIDTH) {
				await expect(planColumn).toBeVisible();
			} else {
				await expect(planColumn).toBeHidden();
			}
			const nameBox = await name.boundingBox();
			const nav = await steps.evaluate((element) => ({
				rows: new Set(
					Array.from(element.querySelectorAll("button"), (button) =>
						Math.round(button.getBoundingClientRect().top),
					),
				).size,
				overflow: element.scrollWidth > element.clientWidth + 1,
			}));
			if (!nameBox)
				throw new Error("Expected the job or channel name to be visible");
			const measurement = {
				screen,
				width,
				documentWidth: await page.evaluate(
					() => document.documentElement.scrollWidth,
				),
				nameY: Math.round(nameBox.y),
				stepRows: nav.rows,
				tabsOverflow: nav.overflow,
			};
			await record?.(measurement);
			expect(measurement.documentWidth).toBeLessThanOrEqual(width);
			const vodBesidePlan = screen === "vod" && width >= PLAN_COLUMN_WIDTH;
			if (!vodBesidePlan) expect(measurement.stepRows).toBe(1);
			if (width >= DESKTOP_CONTENT_WIDTH) {
				if (!vodBesidePlan) expect(measurement.nameY).toBeLessThanOrEqual(150);
				expect(measurement.tabsOverflow).toBe(false);
			}
			if (width >= PLAN_COLUMN_WIDTH) {
				const previewBox = await planColumn.boundingBox();
				expect(previewBox?.x ?? 0).toBeGreaterThan(nameBox.x + nameBox.width);
				if (vodBesidePlan) {
					const headingBox = await page
						.getByRole("heading", { level: 1 })
						.boundingBox();
					expect(previewBox?.y).toBeLessThanOrEqual((headingBox?.y ?? 0) + 2);
					if (width >= 1440) {
						const region = await page.locator("#wz-region").boundingBox();
						const version = await page.locator("#wz-version").boundingBox();
						expect(region?.y).toBe(version?.y);
					}
				}
			}
		}
		await page.setViewportSize({ width: 320, height: 640 });
		const planButton = stepBar.getByRole("button", {
			name: locale === "ja" ? "プランを表示" : "Show plan",
			exact: true,
		});
		const drawer = page.getByRole("dialog");
		await planButton.click();
		await expect(drawer).toBeVisible();
		const planJsonLabel = locale === "ja" ? "プラン JSON" : "Plan JSON";
		if (screen === "vod") {
			await drawer.getByRole("button", { name: planJsonLabel }).click();
			await expect(drawer.getByTestId("plan-json")).toBeVisible();
		}
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect(planColumn).toBeVisible();
		await expect(drawer).toBeHidden();
		await expect(planColumn).toBeFocused();
		if (screen === "vod") {
			await expect(planColumn.getByTestId("plan-json")).toBeVisible();
			await expect(planColumn).toHaveCSS("width", "420px");
			await planColumn.getByRole("button", { name: planJsonLabel }).focus();
		}
		await page.setViewportSize({ width: 320, height: 640 });
		await expect(planColumn).toBeHidden();
		await expect(drawer).toBeHidden();
		if (screen === "vod") await expect(planButton).toBeFocused();
		await planButton.click();
		if (screen === "vod")
			await expect(drawer.getByTestId("plan-json")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(drawer).toBeHidden();
		await expect(planButton).toBeFocused();
		const nextLabel = locale === "ja" ? "次へ" : "Next";
		const next = page
			.getByTestId("wizard-step-bar")
			.getByRole("button", { name: nextLabel, exact: true });
		if (screen === "vod") {
			await next.focus();
			await page.setViewportSize({ width: 1440, height: 900 });
			await expect(
				page.getByRole("button", { name: nextLabel, exact: true }),
			).toBeFocused();
			await page.setViewportSize({ width: 320, height: 640 });
			await expect(next).toBeFocused();
			await page.getByRole("heading", { level: 1 }).click();
			await expect(next).not.toBeFocused();
			await page.setViewportSize({ width: 1440, height: 900 });
			await expect(planColumn).toBeVisible();
			await expect(
				page.getByRole("button", { name: nextLabel, exact: true }),
			).not.toBeFocused();
			await page.setViewportSize({ width: 320, height: 640 });
		}
		await next.click();
		await expect(buttons.nth(1)).toHaveAttribute("aria-current", "step");
		const navigationHeight = await page
			.getByRole("banner")
			.evaluate((header) => header.getBoundingClientRect().bottom);
		await steps.evaluate((nav) => {
			window.scrollBy(0, nav.getBoundingClientRect().top + 96);
		});
		await expect
			.poll(() =>
				buttons.nth(1).evaluate((button) => {
					const bounds = button.getBoundingClientRect();
					const target = document.elementFromPoint(
						bounds.left + bounds.width / 2,
						bounds.top + bounds.height / 2,
					);
					return button.contains(target) ? bounds.top : -1;
				}),
			)
			.toBeGreaterThanOrEqual(navigationHeight - 1);
		await buttons.nth(2).click();
		await expect(buttons.nth(2)).toHaveAttribute("aria-current", "step");
		if (screen === "vod") {
			await page.setViewportSize({ width: 1280, height: 900 });
			await expect(planColumn).toBeVisible();
			const renditionBounds = await Promise.all(
				["codec", "height", "bitrate"].map((field) =>
					page.locator(`#wz-v-0-${field}`).boundingBox(),
				),
			);
			expect(renditionBounds.every(Boolean)).toBe(true);
			const placement = page
				.getByText(locale === "ja" ? "配置と追加設定" : "Placement & extras", {
					exact: true,
				})
				.first();
			await placement.click();
			await expect(page.locator("#wz-v-0-x-width")).toBeVisible();
			await buttons.nth(4).click();
			const container = page.locator("#wz-mx-v-0-kind");
			const length = page.locator("#wz-mx-v-0-segmentLength");
			const path = page.locator("#wz-mx-v-0-path");
			for (const width of [320, 1440]) {
				await page.setViewportSize({ width, height: 900 });
				if (width >= PLAN_COLUMN_WIDTH) await expect(planColumn).toBeVisible();
				else await expect(planColumn).toBeHidden();
				await expect(length).toBeVisible();
				const lengthBox = await length.boundingBox();
				const pathBox = await path.boundingBox();
				expect(lengthBox?.width ?? 0).toBeGreaterThan(64);
				expect(
					lengthBox?.width ?? Number.POSITIVE_INFINITY,
				).toBeLessThanOrEqual(144);
				expect(pathBox?.width ?? 0).toBeGreaterThan(lengthBox?.width ?? 0);
				if (width >= PLAN_COLUMN_WIDTH) {
					const containerBox = await container.boundingBox();
					expect(lengthBox?.y).toBe(containerBox?.y);
					expect(pathBox?.y).toBe(lengthBox?.y);
				}
			}
			await page.setViewportSize({ width: 320, height: 640 });
			await buttons.nth(6).click();
			await expect(page.locator("#wz-hls-jit")).toBeVisible();
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(320);
			await page
				.getByRole("button", {
					name: locale === "ja" ? "マニフェストを追加" : "Add manifest",
					exact: true,
				})
				.click();
			await expect(page.getByRole("menuitem", { name: "HLS" })).toBeVisible();
			await expect(page.getByRole("menuitem", { name: "DASH" })).toBeVisible();
			await page.keyboard.press("Escape");
		}
	}
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto("/vod/new?flow=file");
	const fileSteps = page.getByTestId("wizard-step-bar");
	await expect(
		fileSteps.getByRole("navigation").getByRole("button"),
	).toHaveCount(6);
	await fileSteps
		.getByRole("button", {
			name: locale === "ja" ? "次へ" : "Next",
			exact: true,
		})
		.click();
	await expect(
		fileSteps.getByRole("navigation").getByRole("button").nth(1),
	).toHaveAttribute("aria-current", "step");
}
