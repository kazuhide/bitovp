import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { messagesFor } from "../../apps/web/src/lib/i18n/messages";
import { LOCALE_COOKIE } from "../../apps/web/src/lib/i18n/runtime";
import { QUEUE_NAMES } from "../../packages/core/src/queues";
import { FEATURE_FLAGS_KEY } from "../../packages/core/src/settings/feature-flags";
import { verifyInstalledListReturn } from "./installed-list-return";
import {
	type InstalledDatabase,
	installedPostgres,
	sqlJson,
	sqlText,
} from "./installed-postgres";
import {
	expectUsableAction,
	measureActionGeometry,
	withLargeText,
} from "./layout-geometry";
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

type EditFixture = { id: string; kind: "vod" | "live"; title: string };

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
		await expectUsableAction(control, `mobile menu closed at ${width}px`);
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
	await expectUsableAction(control, `desktop sidebar collapsed at ${width}px`);
	await page
		.getByRole("button", { name: ja.shell.showNavigation, exact: true })
		.click();
	await expect(handle).toHaveAttribute("aria-valuenow", "240");
	await expectUsableAction(control, `desktop sidebar restored at ${width}px`);
}

async function verifyListToEdit(
	page: Page,
	info: TestInfo,
	fixtures: readonly EditFixture[],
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
		await expectUsableAction(link, `${kind} long Japanese title in its list`);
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
		await expectUsableAction(
			link,
			`${kind} list after reloading the resized column`,
		);
		await expect.poll(width).toBeCloseTo(before + 16, 0);
		await screenshot("list");

		await link.click();
		await expect(page).toHaveURL((url) => url.pathname === detail);
		await expect(
			page.getByRole("heading", { name: title, exact: true, level: 1 }),
		).toBeVisible();
		const copy = page.getByRole("button", { name: caption, exact: true });
		await expectUsableAction(copy, `${kind} copy and edit on the detail page`);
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
		await expectUsableAction(name, `${kind} copied name is editable`);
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
		await expectUsableAction(
			name,
			`${kind} copied name after widening its preview`,
		);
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

async function verifyCompactHeaders(
	page: Page,
	baseURL: string,
	fixtures: readonly EditFixture[],
) {
	await page.setViewportSize({ width: narrowWidth, height: 400 });
	for (const locale of ["en", "ja"] as const) {
		await page
			.context()
			.addCookies([{ name: LOCALE_COOKIE, value: locale, url: baseURL }]);
		const labels = messagesFor(locale);
		for (const { id, kind, title } of fixtures) {
			const vod = kind === "vod";
			await page.goto(vod ? `/vod/jobs/${id}` : `/live/${id}`);
			await expect(page.locator("html")).toHaveAttribute("lang", locale);
			await withLargeText(page, async () => {
				const heading = page.getByRole("heading", {
					level: 1,
					name: title,
					exact: true,
				});
				const full = page.getByRole("button", {
					name: labels.common.fullName,
					exact: true,
				});
				await expectUsableAction(full, `${locale} ${kind} full title`);
				expect(
					await heading.evaluate((element) => {
						const lineHeight = Number.parseFloat(
							getComputedStyle(element).lineHeight,
						);
						return (
							element.getBoundingClientRect().height <= lineHeight + 1 &&
							element.scrollWidth > element.clientWidth
						);
					}),
				).toBe(true);
				await full.press("Enter");
				const dialog = page.getByRole("dialog", {
					name: vod ? labels.wizard.jobName : labels.ui.channelName,
					exact: true,
				});
				await expect(dialog).toContainText(title);
				await expect
					.poll(
						() =>
							dialog.evaluate((element) => {
								const { left, right, top, bottom } =
									element.getBoundingClientRect();
								return (
									left >= 0 &&
									right <= innerWidth &&
									top >= 0 &&
									bottom <= innerHeight &&
									element.scrollWidth <= element.clientWidth + 1
								);
							}),
						{ message: `${locale} ${kind} full title fits the viewport` },
					)
					.toBe(true);
				const reachedEnd = await dialog.evaluate((element) => {
					element.scrollTop = element.scrollHeight;
					return (
						element.scrollTop + element.clientHeight >= element.scrollHeight - 1
					);
				});
				expect(reachedEnd).toBe(true);
				await page.keyboard.press("Escape");
				await expect(dialog).toHaveCount(0);
				await expect(full).toBeFocused();
				const primary = page.getByRole("button", {
					name: vod ? labels.jobDetail.copyAndEdit : labels.live.start,
					exact: true,
				});
				await expectUsableAction(primary, `${locale} ${kind} at 150% text`);
				if (!vod) {
					await expect(
						page
							.getByRole("figure", { name: labels.lifecycle.aria, exact: true })
							.locator('[aria-current="step"]'),
					).toHaveText(labels.lifecycle.readyToStart);
					await expect(
						page.getByRole("button", {
							name: labels.live.cancelStart,
							exact: true,
						}),
					).toHaveCount(0);
				}
			});
		}
	}
}

async function verifyCenteredObstruction(page: Page) {
	// The 8px grid on an 80 × 32 control can skip its exact center.
	const fixture = await page.evaluateHandle(() => {
		const mount = document.createElement("div");
		mount.style.cssText =
			"position:fixed;left:48px;top:160px;z-index:2147483647";
		const control = document.createElement("button");
		control.type = "button";
		control.textContent = "Layout geometry fixture";
		control.style.cssText =
			"display:block;width:80px;height:32px;font-size:10px";
		mount.append(control);
		document.body.append(mount);
		return mount;
	});
	try {
		const control = page.getByRole("button", {
			name: "Layout geometry fixture",
			exact: true,
		});
		await expectUsableAction(control, "Control before center obstruction");
		await fixture.evaluate((mount) => {
			const blocker = document.createElement("div");
			blocker.style.cssText =
				"position:absolute;left:38px;top:14px;width:4px;height:4px";
			mount.append(blocker);
		});
		expect(await measureActionGeometry(control)).toMatchObject({
			documentFits: true,
			unclipped: true,
			hittable: false,
		});
	} finally {
		await fixture.evaluate((element) => element.remove());
		await fixture.dispose();
	}
}

async function verifyPersistedStatus(
	page: Page,
	sql: ReturnType<typeof installedPostgres>,
	organizationId: string,
	vodId: string,
	vodName: string,
	liveId: string,
) {
	await page.setViewportSize({ width: 1440, height: 900 });
	const job = `id = ${sqlText(vodId)} AND "organizationId" = ${sqlText(organizationId)}`;
	sql(
		`UPDATE "EncodingJob" SET status = 'QUEUED', "updatedAt" = now() WHERE ${job};`,
	);
	await page.goto("/vod/jobs");
	const row = page.getByRole("row").filter({
		has: page.getByRole("link", { name: vodName, exact: true }),
	});
	const busy = row.getByText(ja.ui.running, { exact: true });
	await expect(row.getByText("QUEUED", { exact: true })).toBeVisible();
	await expect(busy).toHaveCount(0);
	sql(
		`UPDATE "EncodingJob" SET status = 'RUNNING', "updatedAt" = now() WHERE ${job};`,
	);
	await page.reload();
	await expect(row.getByText("RUNNING", { exact: true })).toBeVisible();
	await expect(busy).toBeVisible();

	await page.goto(`/live/${liveId}`);
	const start = page.getByRole("button", { name: ja.live.start, exact: true });
	const cancel = page.getByRole("button", {
		name: ja.live.cancelStart,
		exact: true,
	});
	await expect(start).toBeEnabled();
	await expect(cancel).toHaveCount(0);
	// The worker claims the channel before the first run is visible in a read.
	// Exercise both persisted projections without dispatching it.
	sql(`UPDATE "LiveChannel" SET status = 'PROVISIONING', "updatedAt" = now()
WHERE id = '${liveId}' AND "organizationId" = '${organizationId}';`);
	for (const width of [1440, narrowWidth]) {
		if (width === narrowWidth)
			sql(`INSERT INTO "LiveChannelRun" (id, "organizationId", "liveChannelId", seq, status, "outputPrefix", "updatedAt")
VALUES ('${randomUUID()}', '${organizationId}', '${liveId}', 1, 'PROVISIONING', 'installed-detail-fixture', now());`);
		await page.setViewportSize({ width, height: 900 });
		await page.reload();
		await expect(start).toHaveCount(0);
		await expect(cancel).toBeEnabled();
		await expect(
			page
				.getByRole("figure", { name: ja.lifecycle.aria, exact: true })
				.locator('[aria-current="step"]'),
		).toHaveText(ja.lifecycle.s2);
		if (width === narrowWidth)
			await withLargeText(page, () =>
				expectUsableAction(cancel, "Live start cancellation after reload"),
			);
	}
}

function manualStartRedis(fixture: InstalledDatabase) {
	const docker = (args: string[]) =>
		execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
			encoding: "utf8",
			timeout: 20_000,
		}).trim();
	const service = (name: "redis" | "worker") =>
		docker([
			"ps",
			"--quiet",
			"--no-trunc",
			"--filter",
			`label=io.bitovp.gui-smoke=${fixture.id}`,
			"--filter",
			`label=com.docker.compose.project=bitovp-gui-${fixture.id}`,
			"--filter",
			`label=com.docker.compose.service=${name}`,
		]);
	assert.equal(service("worker"), "", "The fixture Worker must be stopped");
	const redisId = service("redis");
	assert.match(redisId, /^[a-f0-9]{64}$/);
	return (...args: string[]) =>
		docker(["exec", redisId, "redis-cli", "--raw", "-e", ...args]);
}

const liveQueue = `bull:${QUEUE_NAMES.liveChannel}`;

function removeManualStartDelivery(
	redis: ReturnType<typeof manualStartRedis>,
	organizationId: string,
	channelId: string,
	previousWaiting: string,
) {
	const waiting = `${liveQueue}:wait`;
	const prefix = `manual-provision-${channelId}-`;
	const jobs = redis("LRANGE", waiting, "0", "-1")
		.split("\n")
		.filter((id) => id.startsWith(prefix));
	assert.ok(jobs.length <= 1, "Only one fixture Start may have been queued");
	const job = jobs[0];
	if (job) {
		const runId = /^([a-f0-9-]{36})-[1-9]\d*$/.exec(
			job.slice(prefix.length),
		)?.[1];
		assert.ok(runId, "The fixture delivery must include an exact run id");
		// Reclaim just the delivery created by this test. The installed Worker
		// is stopped, so a provision job can only be waiting for this lane.
		const removed = redis(
			"EVAL",
			[
				"local delivery = cjson.decode(redis.call('HGET', KEYS[2], 'data'))",
				"local payload = delivery.payload",
				"if delivery.organizationId ~= ARGV[2] or not payload",
				"   or payload.action ~= 'provision' or payload.liveChannelId ~= ARGV[3]",
				"   or payload.plannedLiveChannelRunId ~= ARGV[4] then",
				"  return redis.error_reply('Manual start fixture delivery ownership changed')",
				"end",
				"if redis.call('LLEN', KEYS[3]) ~= 0 or not redis.call('LPOS', KEYS[1], ARGV[1]) then",
				"  return redis.error_reply('Manual start fixture delivery is no longer waiting')",
				"end",
				"redis.call('LREM', KEYS[1], 0, ARGV[1])",
				"return redis.call('DEL', KEYS[2])",
			].join("\n"),
			"3",
			waiting,
			`${liveQueue}:${job}`,
			`${liveQueue}:active`,
			job,
			organizationId,
			channelId,
			runId,
		);
		assert.equal(removed, "1");
	}
	assert.equal(redis("LRANGE", waiting, "0", "-1"), previousWaiting);
}

async function verifyManualStartWithStaleDetail(
	context: BrowserContext,
	sql: ReturnType<typeof installedPostgres>,
	fixture: InstalledDatabase & { baseURL: string },
	organizationId: string,
	accountId: string,
	credentialId: string,
) {
	const redis = manualStartRedis(fixture);
	const previousWaiting = redis("LRANGE", `${liveQueue}:wait`, "0", "-1");
	assert.equal(redis("LLEN", `${liveQueue}:active`), "0");

	// Seed an idle channel directly so create's automatic queue is absent.
	// This row is inserted after the list checks and read only by exact id.
	const id = randomUUID();
	const plan = {
		...nonpaidLivePlan(accountId, credentialId),
		name: "Installed manual Live start fixture",
	};
	const channel = `id = '${id}' AND "organizationId" = ${sqlText(organizationId)}`;
	const endpoint = `${fixture.baseURL}/api/live-channels/${id}`;
	const action = `${endpoint}/actions`;
	sql(`INSERT INTO "LiveChannel" (id, "organizationId", name, status, plan, "updatedAt")
VALUES ('${id}', ${sqlText(organizationId)}, ${sqlText(plan.name)}, 'CREATED', ${sqlJson(plan)}, now());`);
	try {
		const initial = await context.request.get(endpoint);
		expect(initial.status()).toBe(200);
		const stale = await initial.json();
		expect(stale).toMatchObject({
			status: "CREATED",
			bitmovinEncodingId: null,
			liveEffectFenceVersion: 0,
		});
		expect(stale.queuedStart).not.toBe(true);
		const staleName = "Installed manual Live start fixture from stale detail";
		const staleDelivery = Promise.withResolvers<void>();
		const page = await context.newPage();
		try {
			await page.setViewportSize({ width: 1440, height: 900 });
			let serveStale = false;
			let posted = false;
			await page.route(endpoint, async (route) => {
				if (serveStale && route.request().method() === "GET") {
					await staleDelivery.promise;
					return route.fulfill({ json: { ...stale, name: staleName } });
				}
				return route.fallback();
			});
			await page.route(action, (route) => {
				const request = route.request();
				if (
					!posted &&
					request.method() === "POST" &&
					request.postData() === JSON.stringify({ action: "start" })
				) {
					posted = true;
					return route.continue();
				}
				return route.fallback();
			});

			await page.goto(`/live/${id}`);
			const title = page.getByRole("heading", { level: 1 });
			const start = page.getByRole("button", {
				name: ja.live.start,
				exact: true,
			});
			const cancel = page.getByRole("button", {
				name: ja.live.cancelStart,
				exact: true,
			});
			const prompt = page.locator('[data-next-action="START_ENCODER"]');
			const stage = page
				.getByRole("figure", { name: ja.lifecycle.aria, exact: true })
				.locator('[aria-current="step"]');
			await expect(title).toHaveText(plan.name);
			await expect(stage).toHaveText(ja.lifecycle.readyToStart);
			await expect(start).toBeEnabled();
			await expect(prompt).toBeVisible();
			serveStale = true;
			const acknowledgement = page.waitForResponse(
				(response) =>
					response.url() === action && response.request().method() === "POST",
			);
			await start.click();
			const response = await acknowledgement;
			expect(response.status()).toBe(200);
			const reply = await response.json();
			expect(reply).toMatchObject({ status: "PROVISIONING", generation: 1 });
			await expect(stage).toHaveText(ja.lifecycle.s1);
			staleDelivery.resolve();
			// The heading proves React rendered the stale body before we check its controls.
			await expect(title).toHaveText(staleName);
			await expect(stage).toHaveText(ja.lifecycle.s1);
			await expect(prompt).toHaveCount(0);
			await expect(start).toHaveCount(0);
			await expect(cancel).toBeEnabled();

			const persisted = await context.request.get(endpoint);
			expect(persisted.status()).toBe(200);
			expect(await persisted.json()).toMatchObject({
				status: "PROVISIONING",
				bitmovinEncodingId: null,
				liveEffectFenceVersion: reply.generation,
			});
			serveStale = false;
			await page.reload();
			await expect(title).toHaveText(plan.name);
			await expect(stage).toHaveText(ja.lifecycle.s2);
			await expect(prompt).toHaveCount(0);
			await expect(start).toHaveCount(0);
			await expect(cancel).toBeEnabled();
		} finally {
			staleDelivery.resolve();
			await page.close();
		}
	} finally {
		try {
			removeManualStartDelivery(redis, organizationId, id, previousWaiting);
		} finally {
			sql(`DELETE FROM "LiveChannel" WHERE ${channel};`);
		}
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
		// A feature probe may catch EvalError before the pageerror listener sees it.
		await page.addInitScript(() => {
			document.addEventListener("securitypolicyviolation", (event) => {
				if (
					event.effectiveDirective === "script-src" &&
					event.blockedURI === "eval"
				) {
					throw new Error("Client code tried to compile a script under CSP");
				}
			});
		});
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
				await expectUsableAction(
					scenario.control,
					`${scenario.name} primary control at ${width}px`,
				);
				await navigateWithinWidth(page, width, scenario.control);
				await expect(scenario.panel).toHaveJSProperty("open", false);
				await expectUsableAction(
					summary,
					`${scenario.name} detail toggle at ${width}px`,
				);
				await summary.click();
				await expect(scenario.panel).toHaveJSProperty("open", true);
				await expectUsableAction(
					scenario.control,
					`${scenario.name} detail opened at ${width}px`,
				);
				await summary.click();
				await expect(scenario.panel).toHaveJSProperty("open", false);
			}
			if (scenario.name === "VOD") {
				await page.setViewportSize({ width: 320, height: 900 });
				await expectUsableAction(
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
					expect(await measureActionGeometry(scenario.control)).toMatchObject({
						unclipped: false,
						hittable: false,
					});
				} finally {
					await scenario.control.evaluate((element, previous) => {
						(element as HTMLElement).style.cssText = previous;
					}, style);
				}
				await expectUsableAction(
					scenario.control,
					"VOD after restoring the clipped-action control",
				);
			}
		}
		const editFixtures: EditFixture[] = [
			{ id: vodId, kind: "vod", title: vodName },
			{ id: liveId, kind: "live", title: liveName },
		];
		await verifyListToEdit(page, info, editFixtures);
		await verifyCompactHeaders(page, fixture.baseURL, editFixtures);
		await verifyCenteredObstruction(page);
		await verifyInstalledListReturn(
			page,
			sql,
			organizationId,
			{ id: vodId, title: vodName, label: detailName("タグ") },
			{
				id: liveId,
				title: liveName,
				query: "連続配信の検証用コンテンツタイトル",
			},
		);
		await verifyPersistedStatus(
			page,
			sql,
			organizationId,
			vodId,
			vodName,
			liveId,
		);
		await verifyManualStartWithStaleDetail(
			context,
			sql,
			fixture,
			organizationId,
			accountId,
			credentialId,
		);
		expect(unexpected).toEqual([]);
		info.annotations.push({
			type: "evidence-scope",
			description: `Real Japanese detail pages at ${widths.join(", ")}px; VOD and Live column widths and copy journeys at 1440px; both return controls recover list filters, loaded pages and row focus, including when the opened row is on page one; cleared filters stay cleared on reload; full titles with keyboard at 320×400px and 150% text in English and Japanese; real manual Start accepted with a stale detail response and durable readback; persisted queue and start state across reload; injected clipping and exact-center obstruction detected`,
		});
	} finally {
		try {
			await context.close();
		} finally {
			if (cleanup) sql(cleanup);
		}
	}
}
