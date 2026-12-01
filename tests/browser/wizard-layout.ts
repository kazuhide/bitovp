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

async function verifyVodRenditionWidths(page: Page): Promise<void> {
	const videoCodec = page.locator("#wz-v-0-codec");
	const advanced = page.locator('button[aria-controls="wz-v-0-details"]');
	await advanced.click();
	const pairs = [
		{ codec: "H264", fields: ["h264-minGop", "h264-maxGop"] },
		{ codec: "H264", fields: ["h264-deblockAlpha", "h264-deblockBeta"] },
		{ codec: "H265", fields: ["h265-minGop", "h265-maxGop"] },
		{ codec: "AV1", fields: ["av1-dar-numerator", "av1-dar-denominator"] },
		{ codec: "VP9", fields: ["vp9-tileColumns", "vp9-qpMin"] },
	] as const;
	for (const { codec, fields } of pairs) {
		await videoCodec.selectOption(codec);
		const [first, second] = await Promise.all(
			fields.map(async (field) => {
				const input = page.locator(`#wz-v-0-${field}`);
				await expect(input).toBeVisible();
				const box = await input.boundingBox();
				if (!box) throw new Error(`Missing codec setting ${field}`);
				return box;
			}),
		);
		if (!first || !second) throw new Error(`Missing ${codec} settings`);
		expect(first.width).toBeGreaterThan(220);
		expect(first.width).toBeCloseTo(second.width, 0);
		expect(Math.abs(second.x - first.x) - first.width).toBeCloseTo(12, 0);
	}
	await videoCodec.selectOption("H264");
	const [height, bitrate] = await Promise.all(
		["height", "bitrate"].map((field) =>
			page.locator(`#wz-v-0-${field}`).boundingBox(),
		),
	);
	const remove = await videoCodec
		.locator("xpath=ancestor::fieldset[1]")
		.getByRole("button", { name: /Remove video 1|映像\s*1\s*を削除/i })
		.boundingBox();
	expect(height?.width ?? 0).toBeGreaterThanOrEqual(64);
	expect(bitrate?.width ?? 0).toBeGreaterThanOrEqual(88);
	expect(remove?.x ?? 0).toBeGreaterThan(bitrate?.x ?? 0);
	await expect(
		page.locator('button[aria-controls="wz-a-0-details"]'),
	).toHaveAccessibleName(
		/Advanced, Audio 1 settings|詳細設定, 音声 1 の詳細設定/,
	);
	const [codec, audioBitrate, sampleRate, channels] = await Promise.all(
		["codec", "bitrate", "rate", "cl"].map((field) =>
			page.locator(`#wz-a-0-${field}`).boundingBox(),
		),
	);
	expect(codec?.width).toBeCloseTo(144, 0);
	expect(audioBitrate?.width).toBeCloseTo(sampleRate?.width ?? 0, 0);
	expect(audioBitrate?.y).toBe(sampleRate?.y);
	expect(channels?.width ?? 0).toBeGreaterThan(
		(codec?.width ?? 0) + (audioBitrate?.width ?? 0) + (sampleRate?.width ?? 0),
	);
	expect(channels?.y ?? 0).toBeGreaterThan(sampleRate?.y ?? 0);
}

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
					await expect
						.poll(() =>
							planColumn.getByTestId("plan-yaml").evaluate((preview) => {
								const shell = preview.closest("main");
								if (!shell) throw new Error("Missing VOD page shell");
								const contentRight =
									shell.getBoundingClientRect().right -
									Number.parseFloat(getComputedStyle(shell).paddingRight);
								return Math.abs(
									contentRight - preview.getBoundingClientRect().right,
								);
							}),
						)
						.toBeLessThan(1);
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
		if (screen === "vod") {
			const preview = drawer.getByTestId("vod-plan-preview");
			await expect(preview.getByTestId("plan-yaml")).toBeVisible();
			await expect(preview.getByRole("list")).toHaveCount(0);
		}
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
			await expect(planColumn.getByRole("list")).toHaveCount(0);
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
			await page.setViewportSize({ width: 1440, height: 900 });
			await expect(planColumn).toBeVisible();
			await verifyVodRenditionWidths(page);
			await buttons.nth(4).click();
			const length = page.locator("#wz-mx-v-0-segmentLength");
			for (const width of [320, 1440]) {
				await page.setViewportSize({ width, height: 900 });
				if (width >= PLAN_COLUMN_WIDTH) await expect(planColumn).toBeVisible();
				else await expect(planColumn).toBeHidden();
				await expect(length).toBeVisible();
				await expect(async () => {
					const [containerBox, lengthBox, pathBox] = await page.evaluate(() =>
						["kind", "segmentLength", "path"].map((field) => {
							const box = document
								.getElementById(`wz-mx-v-0-${field}`)
								?.getBoundingClientRect();
							return box && { x: box.x, y: box.y, width: box.width };
						}),
					);
					if (!containerBox || !lengthBox || !pathBox)
						throw new Error("Missing packaging controls");
					expect(lengthBox.width).toBeGreaterThan(64);
					expect(lengthBox.width).toBeLessThanOrEqual(144);
					expect(pathBox.width).toBeGreaterThan(lengthBox.width);
					expect(pathBox.x).toBeCloseTo(containerBox.x);
					expect(pathBox.y).toBeGreaterThan(lengthBox.y);
					if (width >= PLAN_COLUMN_WIDTH) {
						expect(lengthBox.y).toBeCloseTo(containerBox.y);
						expect(pathBox.width).toBeGreaterThan(containerBox.width * 2);
					}
				}).toPass({ timeout: 5000 });
			}
			await buttons.nth(5).click();
			await page
				.getByText(
					locale === "ja" ? "ラベルとインフラ" : "Labels & infrastructure",
					{ exact: true },
				)
				.click();
			const infrastructure = await page.locator("#wz-infra-id").boundingBox();
			const region = await page.locator("#wz-infra-region").boundingBox();
			expect(infrastructure?.width).toBeCloseTo(region?.width ?? 0);
			expect(region?.x ?? 0).toBeGreaterThan(
				(infrastructure?.x ?? 0) + (infrastructure?.width ?? 0),
			);
			await buttons.nth(6).click();
			await page
				.getByText(locale === "ja" ? "HLS オプション" : "HLS options", {
					exact: true,
				})
				.click();
			const master = await page
				.locator("#wz-hlsopt-masterVersion")
				.boundingBox();
			const media = await page.locator("#wz-hlsopt-mediaVersion").boundingBox();
			const placementBox = await page.locator("#wz-hls-jit").boundingBox();
			expect(master?.y).toBe(media?.y);
			expect(master?.width).toBeCloseTo(media?.width ?? 0);
			expect(placementBox?.width ?? 0).toBeGreaterThan(
				(master?.width ?? 0) * 2,
			);
			await page.setViewportSize({ width: 320, height: 640 });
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
