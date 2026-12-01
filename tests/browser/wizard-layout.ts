import { expect, type Page } from "@playwright/test";

const WIZARDS = [
	{ screen: "vod", path: "/vod/new?flow=streaming", field: "#wz-name" },
	{ screen: "live", path: "/live/new", field: "#lw-name" },
] as const;
// Leave room for a classic scrollbar in a 1280px desktop window.
const DESKTOP_CONTENT_WIDTH = 1264;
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
		const steps = page.getByTestId("wizard-step-bar").getByRole("navigation");
		const buttons = steps.getByRole("button");
		await expect(name).toBeVisible();
		await expect(buttons).toHaveCount(8);

		for (const width of WIDTHS) {
			await page.setViewportSize({ width, height: 1000 });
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
			expect(measurement.stepRows).toBe(1);
			if (width >= DESKTOP_CONTENT_WIDTH) {
				expect(measurement.nameY).toBeLessThanOrEqual(150);
				expect(measurement.tabsOverflow).toBe(false);
			}
		}
		await page.setViewportSize({ width: 320, height: 640 });
		await page
			.getByTestId("wizard-step-bar")
			.getByRole("button", {
				name: locale === "ja" ? "次へ" : "Next",
				exact: true,
			})
			.click();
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
}
