import { randomUUID } from "node:crypto";
import {
	type Browser,
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	type TestInfo,
} from "@playwright/test";
import { integer, sample } from "fast-check";
import { LOCALE_COOKIE, messagesFor } from "../../apps/web/src/lib/i18n";
import { FEATURE_FLAGS_KEY } from "../../packages/core/src/settings/feature-flags";
import {
	type InstalledDatabase,
	installedPostgres,
	sqlJson,
	sqlText,
} from "./installed-postgres";
import { nonpaidLivePlan, nonpaidVodPlan } from "./nonpaid-submit";

const ja = messagesFor("ja");
const narrowWidth = 320;
const widths = [
	narrowWidth,
	767,
	768,
	1280,
	1440,
	...sample(integer({ min: 321, max: 766 }), { seed: 12369817, numRuns: 1 }),
	...sample(integer({ min: 769, max: 1279 }), { seed: 12369817, numRuns: 1 }),
];
const detailName = (kind: string) =>
	`${kind} 連続配信の検証用コンテンツタイトル${"局内保存版".repeat(13)} ${"archiveFixtureIdentifier".repeat(4)}`;

/** Detect viewport overflow and clipping by an ancestor, including overlays. */
const visibleActionGeometry = (control: Locator) =>
	control.evaluate((element) => {
		const rect = element.getBoundingClientRect();
		const viewport = document.documentElement;
		const hit = document.elementFromPoint(
			rect.left + rect.width / 2,
			rect.top + rect.height / 2,
		);
		return {
			fits:
				rect.width > 0 &&
				rect.left >= -1 &&
				rect.right <= viewport.clientWidth + 1,
			documentFits: viewport.scrollWidth <= viewport.clientWidth + 1,
			reachable: Boolean(hit && element.contains(hit)),
		};
	});

async function expectUsable(control: Locator, scenario: string) {
	await expect(control).toBeVisible();
	await control.scrollIntoViewIfNeeded();
	await expect
		.poll(() => visibleActionGeometry(control), {
			message: scenario,
			timeout: 4_000,
		})
		.toEqual({ fits: true, documentFits: true, reachable: true });
}

async function navigateWithinWidth(
	page: Page,
	width: number,
	control: Locator,
) {
	if (width < 768) {
		await page.evaluate(() => window.scrollTo(0, 0));
		const opener = page.getByRole("button", {
			name: ja.nav.openMenu,
			exact: true,
		});
		await opener.click();
		const menu = page.getByRole("dialog");
		await expect(menu).toBeVisible();
		await menu
			.getByRole("button", { name: ja.common.close, exact: true })
			.click();
		await expect(menu).not.toBeVisible();
		await expectUsable(control, `mobile menu closed at ${width}px`);
		return;
	}
	const handle = page.getByRole("separator", {
		name: ja.shell.resizeNavigation,
		exact: true,
	});
	await handle.scrollIntoViewIfNeeded();
	const rect = await handle.boundingBox();
	if (!rect) throw new Error("The desktop navigation splitter is missing");
	await page.mouse.move(rect.x + rect.width / 2, rect.y + 50);
	await page.mouse.down();
	try {
		await page.mouse.move(rect.x - 170, rect.y + 50, { steps: 4 });
	} finally {
		await page.mouse.up();
	}
	await expect(handle).toHaveAttribute("aria-valuenow", "0");
	await expectUsable(control, `desktop sidebar collapsed at ${width}px`);
	await page
		.getByRole("button", { name: ja.shell.showNavigation, exact: true })
		.click();
	await expect(handle).toHaveAttribute("aria-valuenow", "240");
	await expectUsable(control, `desktop sidebar restored at ${width}px`);
}

async function verifyListToEdit(
	page: Page,
	info: TestInfo,
	fixtures: { id: string; kind: "vod" | "live"; title: string }[],
) {
	await page.setViewportSize({ width: 1440, height: 900 });
	for (const { id, kind, title } of fixtures) {
		const vod = kind === "vod";
		const list = vod ? "/vod/jobs" : "/live";
		const detail = `${list}/${id}`;
		const caption = vod ? ja.jobDetail.copyAndEdit : ja.live.duplicate;
		const screenshot = (stage: "list" | "detail" | "edit") =>
			page.locator("#page-content").screenshot({
				path: info.outputPath(`layout-${kind}-${stage}-ja-1440.png`),
				animations: "disabled",
				caret: "hide",
			});
		await page.goto(list);
		const link = page.getByRole("link", { name: title, exact: true });
		await expectUsable(link, `${kind} long Japanese title in its list`);
		await expect(link).toHaveAttribute("title", title);
		const column = page.getByRole("separator", {
			name: ja.common.resizeColumn.replace("{name}", ja.common.name),
			exact: true,
		});
		const cell = link.locator("..");
		const width = () =>
			cell.evaluate((element) => element.getBoundingClientRect().width);
		const before = await width();
		await column.press("ArrowRight");
		await expect.poll(width).toBeCloseTo(before + 16, 0);
		await page.reload();
		await expectUsable(link, `${kind} list after reloading the resized column`);
		await expect.poll(width).toBeCloseTo(before + 16, 0);
		await screenshot("list");

		await link.click();
		await expect(page).toHaveURL((url) => url.pathname === detail);
		await expect(
			page.getByRole("heading", { name: title, exact: true, level: 1 }),
		).toBeVisible();
		const copy = page.getByRole("button", { name: caption, exact: true });
		await expectUsable(copy, `${kind} copy and edit on the detail page`);
		await screenshot("detail");
		await copy.click();
		await expect(page).toHaveURL(
			(url) =>
				url.pathname === (vod ? "/vod/new" : "/live/new") &&
				url.searchParams.get("from") === id,
		);

		const name = page.locator(vod ? "#wz-name" : "#lw-name");
		const plan = page.getByTestId("wizard-plan-column");
		const splitter = plan.getByRole("separator", {
			name: ja.wizard.resizePlanPreview,
			exact: true,
		});
		await expect(name).toHaveValue(new RegExp(title));
		await expectUsable(name, `${kind} copied name is editable`);
		await expect(name).toBeEditable();
		await expect(
			plan.getByTestId(vod ? "plan-yaml" : "live-plan-json"),
		).toBeVisible();
		const bounds = await splitter.boundingBox();
		if (!bounds) throw new Error(`${kind} plan splitter is not visible`);
		const initialPlanWidth = Number(
			await splitter.getAttribute("aria-valuenow"),
		);
		const x = bounds.x + bounds.width / 2;
		const y = bounds.y + Math.min(bounds.height / 2, 60);
		await page.mouse.move(x, y);
		await page.mouse.down();
		try {
			await page.mouse.move(x - 48, y, { steps: 4 });
		} finally {
			await page.mouse.up();
		}
		await expect(splitter).toHaveAttribute(
			"aria-valuenow",
			String(initialPlanWidth + 48),
		);
		await expectUsable(name, `${kind} copied name after widening its preview`);
		if (!vod) {
			const notice = page.getByText(
				ja.uiX.duplicatedFromNamed.replace("{name}", title),
				{ exact: true },
			);
			await expect(notice).toBeVisible();
			const overflow = (element: Element) =>
				element.scrollWidth - element.clientWidth;
			await expect.poll(() => notice.evaluate(overflow)).toBeLessThanOrEqual(1);
		}
		await screenshot("edit");
		await splitter.dblclick();
	}
}

export async function verifyInstalledDetailLayout(
	browser: Browser,
	storageState: Awaited<ReturnType<BrowserContext["storageState"]>>,
	fixture: InstalledDatabase & { baseURL: string },
	info: TestInfo,
) {
	const [liveId, vodId, qcId, resultId, accountId, credentialId] = [
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
	];
	const vodName = detailName("VOD");
	const liveName = detailName("ライブ");
	const sql = installedPostgres(fixture);
	const context = await browser.newContext({
		baseURL: fixture.baseURL,
		storageState,
		locale: "ja-JP",
		serviceWorkers: "block",
	});
	await context.addCookies([
		{ name: LOCALE_COOKIE, value: "ja", url: fixture.baseURL },
	]);
	const unexpected: string[] = [];
	await context.route("**/*", async (route) => {
		const request = route.request();
		if (
			new URL(request.url()).origin !== fixture.baseURL ||
			!["GET", "HEAD"].includes(request.method())
		) {
			unexpected.push("Unexpected request during detail layout check");
			return route.abort();
		}
		return route.continue();
	});
	let cleanup: string | undefined;
	try {
		const session = await context.request.get("/api/auth/session");
		expect(session.status()).toBe(200);
		const { organizationId } = await session.json();
		expect(organizationId).toMatch(/^[0-9a-f-]{36}$/);
		const flag = `"organizationId" = ${sqlText(organizationId)} AND key = ${sqlText(FEATURE_FLAGS_KEY)}`;
		const prior = sql(`SELECT value FROM "AppSetting" WHERE ${flag};`);
		const restore = prior
			? `UPDATE "AppSetting" SET value = ${sqlText(prior)}, "updatedAt" = now() WHERE ${flag};`
			: `DELETE FROM "AppSetting" WHERE ${flag};`;
		const score = 89.5;
		sql(`BEGIN;
INSERT INTO "AppSetting" ("organizationId", key, value, "updatedAt")
VALUES ('${organizationId}', ${sqlText(FEATURE_FLAGS_KEY)}, '{"qcVmaf":true}', now())
ON CONFLICT ("organizationId", key) DO UPDATE
SET value = "AppSetting".value || excluded.value, "updatedAt" = now();
INSERT INTO "EncodingJob" (id, "organizationId", name, labels, status, plan, "updatedAt")
VALUES ('${vodId}', '${organizationId}', ${sqlText(vodName)}, ARRAY[${sqlText(detailName("タグ"))}], 'FINISHED',
 ${sqlJson({ ...nonpaidVodPlan(accountId, credentialId), name: vodName })}, now());
INSERT INTO "LiveChannel" (id, "organizationId", name, status, plan, "updatedAt")
VALUES ('${liveId}', '${organizationId}', ${sqlText(liveName)}, 'CREATED',
 ${sqlJson({ ...nonpaidLivePlan(accountId, credentialId), name: liveName })}, now());
INSERT INTO "VmafJob" (id, "organizationId", "encodingJobId", mode, model, "scoringVersion",
 params, status, "doneUnits", "totalUnits", "updatedAt")
VALUES ('${qcId}', '${organizationId}', '${vodId}', 'VOD', 'vmaf_v0.6.1', 2, '{"reference":{"fps":30}}', 'FINISHED', 1, 1, now());
INSERT INTO "VmafResult" (id, "organizationId", "vmafJobId", "renditionRef", pooled, frames)
VALUES ('${resultId}', '${organizationId}', '${qcId}', ${sqlJson({ label: detailName("結果"), height: 720, bitrate: 1500000 })},
 ${sqlJson({
		mean: score,
		harmonicMean: score,
		min: score,
		max: score,
		percentiles: { p1: score, p5: score, p10: score, p25: score, p50: score },
		low1Percent: score,
		worstFrame: { frameNum: 0, vmaf: score },
 })},
 ${sqlJson([
		{ frameNum: 0, vmaf: score },
		{ frameNum: 1, vmaf: score },
 ])});
COMMIT;`);
		cleanup = `BEGIN;
DELETE FROM "VmafJob" WHERE id = '${qcId}' AND "organizationId" = '${organizationId}';
DELETE FROM "LiveChannel" WHERE id = '${liveId}' AND "organizationId" = '${organizationId}';
DELETE FROM "EncodingJob" WHERE id = '${vodId}' AND "organizationId" = '${organizationId}';
${restore}
COMMIT;`;
		const page = await context.newPage();
		page.on("pageerror", () => unexpected.push("Browser page error"));
		const cases = [
			{
				name: "Live",
				url: `/live/${liveId}`,
				title: liveName,
				control: page.getByRole("button", { name: ja.live.start, exact: true }),
				panel: page.locator("details#sec-ladder"),
			},
			{
				name: "VOD",
				url: `/vod/jobs/${vodId}`,
				title: vodName,
				control: page.getByRole("button", {
					name: ja.jobDetail.copyAndEdit,
					exact: true,
				}),
				panel: page.locator("details").filter({
					has: page.getByRole("heading", {
						name: ja.jobDetail.stepTimeline,
						exact: true,
					}),
				}),
			},
			{
				name: "QC",
				url: `/qc/${qcId}`,
				title: vodName,
				control: page.locator(
					`a[href="/api/vmaf-jobs/${qcId}/export?format=csv"]`,
				),
				panel: page.locator("details").filter({ hasText: ja.qc.runDetails }),
			},
		];
		for (const scenario of cases) {
			await page.setViewportSize({ width: narrowWidth, height: 900 });
			await page.goto(scenario.url);
			await expect(page.locator("html")).toHaveAttribute("lang", "ja");
			await expect(
				page.getByRole("heading", {
					level: 1,
					name: scenario.title,
					exact: true,
				}),
			).toBeVisible();
			const summary = scenario.panel.locator(":scope > summary");
			for (const width of widths) {
				await page.setViewportSize({ width, height: 900 });
				await expectUsable(
					scenario.control,
					`${scenario.name} primary control at ${width}px`,
				);
				await navigateWithinWidth(page, width, scenario.control);
				await expect(scenario.panel).toHaveJSProperty("open", false);
				await expectUsable(
					summary,
					`${scenario.name} detail toggle at ${width}px`,
				);
				await summary.click();
				await expect(scenario.panel).toHaveJSProperty("open", true);
				await expectUsable(
					scenario.control,
					`${scenario.name} detail opened at ${width}px`,
				);
				await summary.click();
				await expect(scenario.panel).toHaveJSProperty("open", false);
			}
			if (scenario.name === "VOD") {
				await page.setViewportSize({ width: 320, height: 900 });
				await expectUsable(
					scenario.control,
					"VOD before the clipped-action control",
				);
				const style = await scenario.control.evaluate((element) => {
					const node = element as HTMLElement;
					const old = node.style.cssText;
					node.style.position = "relative";
					node.style.left = "110vw";
					return old;
				});
				try {
					expect(await visibleActionGeometry(scenario.control)).toMatchObject({
						fits: false,
						reachable: false,
					});
				} finally {
					await scenario.control.evaluate((element, previous) => {
						(element as HTMLElement).style.cssText = previous;
					}, style);
				}
				await expectUsable(
					scenario.control,
					"VOD after restoring the clipped-action control",
				);
			}
		}
		await verifyListToEdit(page, info, [
			{ id: vodId, kind: "vod", title: vodName },
			{ id: liveId, kind: "live", title: liveName },
		]);
		expect(unexpected).toEqual([]);
		info.annotations.push({
			type: "evidence-scope",
			description: `Real Japanese detail pages at ${widths.join(", ")}px; retained VOD and Live list widths and copied form controls at 1440px; injected action clipping detected and restored`,
		});
	} finally {
		try {
			await context.close();
		} finally {
			if (cleanup) sql(cleanup);
		}
	}
}
