import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Browser,
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	type TestInfo,
	test,
} from "@playwright/test";
import { CREATE_SESSION_HEADER } from "../../apps/web/src/lib/creation-submission-contract";
import { messagesFor } from "../../apps/web/src/lib/i18n/messages";
import type { NativeOperationReceipt } from "../../apps/web/src/lib/native-account-operations";
import { liveChannelPlanSchema } from "../../packages/core/src/live/schema";
import { encodingPlanSchema } from "../../packages/core/src/plan/schema";

import {
	type AuthenticationObservations,
	classifyNavigationContentType,
	observeSessionResponses,
	recordBrowserError,
	recordConsoleError,
	selectGuiStates,
} from "./diagnostics";
import { verifyFileQcBrowser } from "./file-qc-browser-fixture";
import { verifyStoredHdrComparison } from "./hdr-qc-journey";
import { verifyInstalledBombadil } from "./installed-bombadil";
import { verifyInstalledDetailLayout } from "./installed-detail-layout";
import { installedPostgres } from "./installed-postgres";
import { verifyInstalledTenantMedia } from "./installed-tenant-media";
import {
	LIBRARY_CONTENT,
	LIBRARY_TITLE,
	seedLibraryRemovalFixture,
} from "./library-fixture";
import { verifyLiveHeartbeatJourney } from "./live-heartbeat-journey";
import {
	nonpaidLivePlan,
	nonpaidVodPlan,
	writeNonpaidSubmission,
} from "./nonpaid-submit";
import { verifyQcCancelBrowser } from "./qc-cancel-fixture";
import { verifyQcComparisonBrowser } from "./qc-comparison-fixture";
import { verifyWizardLayout, verifyWizardToolbars } from "./wizard-layout";

const fixture = JSON.parse(
	readFileSync(process.env.BITOVP_GUI_SMOKE_FIXTURE as string, "utf8"),
);
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const CREDENTIAL = "44444444-4444-4444-8444-444444444444";
const JOB = "55555555-5555-4555-8555-555555555555";
const CHANNEL = "66666666-6666-4666-8666-666666666666";
let authenticated: Awaited<ReturnType<BrowserContext["storageState"]>>;
let syntheticProvider: { accountId: string; credentialId: string };
test.describe.configure({ mode: "serial" });

function only<T>(items: T[]): T {
	expect(items).toHaveLength(1);
	const first = items[0];
	if (!first) throw new Error("The expected submission was not captured");
	return first;
}

function submissionStage(
	info: TestInfo,
	description:
		| "submit-clicked"
		| "post-received"
		| "plan-validated"
		| "post-fulfilled"
		| "navigation-complete",
) {
	info.annotations.push({ type: "smoke-stage", description });
}

async function observeFailedPage(
	page: Page,
	info: TestInfo,
	observations: AuthenticationObservations,
	navigationStatus: number | undefined,
	navigationContentType: ReturnType<typeof classifyNavigationContentType>,
	unexpected: string[],
) {
	const states: string[] = [];
	try {
		const path = new URL(page.url()).pathname;
		states.push(
			path === "/vod/new"
				? "route-vod-new"
				: path === "/login"
					? "route-login"
					: path === "/setup"
						? "route-setup"
						: path === "/"
							? "route-root"
							: "route-other",
		);
		states.push(
			navigationStatus === undefined
				? "navigation-unknown"
				: navigationStatus === 200
					? "navigation-ok"
					: "navigation-error",
		);
		states.push(`navigation-content-${navigationContentType}`);
		states.push(
			...(await page.evaluate(() => {
				const visible = (element: Element | null) =>
					element instanceof HTMLElement &&
					element.getClientRects().length > 0 &&
					!["hidden", "collapse"].includes(
						getComputedStyle(element).visibility,
					);
				const knownText = (selector: string, text: string) =>
					Array.from(document.querySelectorAll(selector)).some(
						(element) =>
							visible(element) && element.textContent?.trim() === text,
					);
				const shell = document.querySelector("#page-content");
				const organization = document.querySelector("#current-organization");
				const field = document.querySelector("#wz-name");
				const nav = document.querySelector('nav[aria-label="Wizard steps"]');
				const currentStep = nav
					? Array.from(nav.querySelectorAll("button")).findIndex(
							(button) => button.getAttribute("aria-current") === "step",
						)
					: -1;
				const hasContent = (root: Element) =>
					Array.from(
						root.querySelectorAll(
							'section,form,h1,h2,p,input,button,nav,[role="status"],[role="alert"]',
						),
					).some(visible);
				const heading = knownText(
					"h1,h2",
					"Something broke while rendering this page",
				)
					? "global-error"
					: knownText("h1,h2", "Sign in required")
						? "sign-in-required"
						: knownText("h1,h2", "Page not found")
							? "content-not-found"
							: knownText("h1,h2", "New VOD Job")
								? "content-vod"
								: knownText("h1,h2", "Dashboard")
									? "content-dashboard"
									: hasContent(shell ?? document.body)
										? "content-other"
										: "content-empty";
				const permission = knownText("h1,h2", "Sign in required")
					? "sign-in-required"
					: visible(
								document.querySelector(
									'[role="status"][aria-label="Checking your permissions…"]',
								),
							)
						? "permission-checking"
						: knownText(
									'[role="alert"]',
									"Your permissions could not be confirmed. Reload the page or try again.",
								)
							? "permission-unverified"
							: knownText(
										'[role="alert"]',
										"You do not have permission to view this screen. Ask an administrator for access.",
									)
								? "permission-denied"
								: Array.from(document.querySelectorAll('[role="alert"]')).some(
											visible,
										)
									? "alert-visible"
									: "permission-none";
				return [
					document.readyState === "complete"
						? "ready-complete"
						: document.readyState === "interactive"
							? "ready-interactive"
							: document.readyState === "loading"
								? "ready-loading"
								: "ready-unknown",
					document.documentElement.id === "__next_error__"
						? "document-next-error"
						: shell
							? "document-app-shell"
							: !hasContent(document.body)
								? "document-empty"
								: "document-other",
					visible(organization)
						? "organization-visible"
						: organization
							? "organization-attached"
							: "organization-missing",
					heading,
					permission,
					knownText("button", "Discard import")
						? "wizard-imported"
						: !nav
							? "wizard-nav-missing"
							: !visible(nav)
								? "wizard-nav-hidden"
								: currentStep >= 0 && currentStep < 8
									? `wizard-step-${currentStep + 1}`
									: "wizard-nav-no-current",
					visible(field)
						? "wizard-visible"
						: field
							? "wizard-attached"
							: "wizard-missing",
				];
			})),
		);
	} catch {
		states.push("diagnostic-unavailable");
	}
	if (states.includes("route-login"))
		states.push(
			observations.login.fields,
			observations.login.http,
			observations.login.code,
		);
	states.push(
		...observations.browserErrors,
		...observations.history.map((entry) => entry.state),
	);
	if (unexpected.length) states.push("browser-error");
	if (observations.postLoginSessionStarted)
		states.push("session-post-login-started");
	for (const description of selectGuiStates(states))
		info.annotations.push({ type: "smoke-state", description });
}

async function open(
	browser: Browser,
	signedIn = true,
	accounts = true,
	accountDefaults?: { cloudRegion: string; encoderVersion: string },
) {
	const context = await browser.newContext({
		baseURL: fixture.baseURL,
		storageState: signedIn ? authenticated : undefined,
		viewport: { width: 1440, height: 1000 },
		locale: "en-US",
		serviceWorkers: "block",
	});
	const unexpected: string[] = [];
	await context.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (![fixture.baseURL, fixture.secondary.baseURL].includes(url.origin)) {
			unexpected.push(`${request.method()} external request`);
			return route.abort();
		}
		if (url.pathname === "/api/bitmovin-accounts")
			return route.fulfill({
				json: accounts
					? [
							{
								id: ACCOUNT,
								label: "Synthetic account",
								...(accountDefaults ? { defaults: accountDefaults } : {}),
							},
						]
					: [],
			});
		if (url.pathname === "/api/credentials")
			return route.fulfill({
				json: [
					{ id: CREDENTIAL, label: "Synthetic storage", provider: "AWS_S3" },
				],
			});
		if (url.pathname.endsWith("/storage/buckets"))
			return route.fulfill({ json: { buckets: [] } });
		if (url.pathname.endsWith("/storage/objects"))
			return route.fulfill({ json: { prefixes: [], objects: [] } });
		if (
			request.method() !== "GET" &&
			!url.pathname.startsWith("/api/auth/") &&
			url.pathname !== "/api/settings/live-heartbeat"
		) {
			unexpected.push(`${request.method()} ${url.pathname}`);
			return route.abort();
		}
		return route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => unexpected.push(error.message));
	return { context, page, unexpected };
}

const goTo = (page: Page, name: RegExp) =>
	page
		.getByRole("navigation", { name: /wizard steps/i })
		.getByRole("button", { name })
		.click();
const closePicker = (page: Page) =>
	page
		.getByRole("dialog")
		.getByRole("button", { name: "Close", exact: true })
		.click();

test("first administrator setup", async ({ browser, request }) => {
	const blocked = await request.get("/api/encoding-jobs");
	expect(blocked.status()).toBe(503);
	expect((await blocked.json()).error).toContain("setup");
	const { context, page, unexpected } = await open(browser, false, false);
	try {
		await page.goto("/vod/new");
		await expect(page).toHaveURL(/\/setup$/);
		await page.locator("#setup-code").fill(fixture.code);
		await page.locator("#setup-email").fill(fixture.email);
		await page
			.locator("#setup-display-name")
			.fill("Browser test administrator");
		await page.locator("#setup-password").fill(fixture.password);
		const created = page.waitForResponse(
			(response) =>
				response.url().endsWith("/api/auth/setup") &&
				response.request().method() === "POST",
		);
		await page
			.getByRole("button", { name: /create.*administrator|create.*admin/i })
			.click();
		expect((await created).status()).toBe(201);
		await expect(page).toHaveURL(`${fixture.baseURL}/`);
		const session = await context.request.get("/api/auth/session");
		expect((await session.json()).role).toBe("ADMIN");
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("sign in and reject unauthenticated access", async ({
	browser,
	request,
}) => {
	expect((await request.get("/api/encoding-jobs")).status()).toBe(401);
	const { context, page, unexpected } = await open(browser, false, false);
	try {
		await page.goto("/vod/new");
		await expect(page).toHaveURL(/\/login\?next=/);
		await page.locator("#email").fill(fixture.email);
		await page.locator("#password").fill(fixture.password);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(page).toHaveURL(`${fixture.baseURL}/vod/new`);
		await expect(page.locator("#wz-name")).toBeVisible();
		authenticated = await context.storageState();
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("configure CMAF DASH Content Protection in Encoding resources", async ({
	browser,
}) => {
	const { context, page, unexpected } = await open(browser);
	const id = (tail: number) =>
		`00000000-0000-4000-8000-${String(tail).padStart(12, "0")}`;
	const scopeVersion = id(40);
	const target = {
		manifestId: id(41),
		periodId: id(42),
		adaptationSetId: id(43),
		representationId: id(44),
	};
	const source = {
		sourceManifestId: id(45),
		sourcePeriodId: id(46),
		sourceAdaptationSetId: id(47),
		sourceRepresentationId: id(48),
		sourceContentProtectionId: id(49),
	};
	const child = id(50);
	const commandKeys: string[] = [];
	const receipts: NativeOperationReceipt[] = [];
	const commands: unknown[] = [];
	try {
		await page.route(
			(url) =>
				url.origin === fixture.baseURL &&
				url.pathname === "/api/encoding-native/operations",
			async (route) => {
				const request = route.request();
				if (request.method() === "GET")
					return route.fulfill({ json: { scopeVersion, rows: receipts } });
				expect(request.method()).toBe("POST");
				const command = request.postDataJSON() as { action: string };
				commands.push(command);
				const key = await request.headerValue("Idempotency-Key");
				expect(key).toMatch(/^[0-9a-f-]{36}$/);
				expect(await request.headerValue(CREATE_SESSION_HEADER)).toBeTruthy();
				commandKeys.push(key ?? "");
				const receipt: NativeOperationReceipt = {
					id: key ?? "",
					action: command.action,
					state: "ACCEPTED",
					targetId: target.representationId,
					providerId: child,
					passed: null,
					createdAt: "2026-11-28T00:00:00.000Z",
				};
				receipts.push(receipt);
				return route.fulfill({ json: receipt });
			},
		);
		await page.goto("/settings/encoding-native/operations");
		await page
			.getByRole("combobox", { name: "Bitmovin account", exact: true })
			.selectOption(ACCOUNT);
		await page
			.getByRole("combobox", { name: "Resource type" })
			.selectOption("manifests");
		const operation = page.getByRole("combobox", {
			name: "Operation",
			exact: true,
		});
		const submit = page.getByRole("button", {
			name: "Create",
			exact: true,
		});
		const targetFields = [
			["Target DASH manifest ID", target.manifestId],
			["Target period ID", target.periodId],
			["Target adaptation set ID", target.adaptationSetId],
			["Target representation ID", target.representationId],
		] as const;
		const fill = async (fields: ReadonlyArray<readonly [string, string]>) => {
			for (const [label, value] of fields)
				await page.getByLabel(label, { exact: true }).fill(value);
		};
		await operation.selectOption("create-cmaf-content-protection");
		await expect(
			page.getByText(/draft DASH manifest.*same encoding and CMAF muxing/),
		).toBeVisible();
		await fill([
			...targetFields,
			["Source DASH manifest ID", source.sourceManifestId],
			["Source period ID", source.sourcePeriodId],
			["Source adaptation set ID", source.sourceAdaptationSetId],
			["Source representation ID", source.sourceRepresentationId],
			["Source Content Protection ID", source.sourceContentProtectionId],
			["Confirm target representation ID", source.sourceRepresentationId],
		]);
		await submit.click();
		await expect(
			page.getByText("Check the fields and the confirmation."),
		).toBeVisible();
		expect(commands).toEqual([]);
		await fill([["Confirm target representation ID", target.representationId]]);
		await submit.click();
		const created = page
			.getByRole("listitem")
			.filter({ hasText: "Create CMAF DASH Content Protection" });
		await expect(created).toContainText(child);
		await expect(created).toContainText("Accepted by Bitmovin");
		await operation.selectOption("delete-cmaf-content-protection");
		await expect(
			page.getByLabel("Source Content Protection ID", { exact: true }),
		).toHaveCount(0);
		await fill([...targetFields, ["Content Protection ID", child]]);
		await page
			.getByRole("button", { name: "Review deletion", exact: true })
			.click();
		const confirmation = page.getByRole("dialog");
		await expect(confirmation).toContainText(child);
		expect(commands).toHaveLength(1);
		await confirmation
			.getByRole("button", { name: "Delete", exact: true })
			.click();
		const removed = page
			.getByRole("listitem")
			.filter({ hasText: "Delete CMAF DASH Content Protection" });
		await expect(removed).toContainText("Accepted by Bitmovin");
		const account = { bitmovinAccountId: ACCOUNT, scopeVersion };
		expect(commands).toEqual([
			{
				action: "create-cmaf-content-protection",
				...account,
				...target,
				...source,
				confirmId: target.representationId,
			},
			{
				action: "delete-cmaf-content-protection",
				...account,
				...target,
				resourceId: child,
				confirmId: child,
			},
		]);
		expect(new Set(commandKeys).size).toBe(2);
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

async function verifyResizableListColumns(page: Page) {
	const vodName = "Synthetic VOD list row";
	const liveName = "Synthetic Live list row";
	const timestamp = "2026-01-01T00:00:00.000Z";
	const baseRow = {
		error: null,
		bitmovinEncodingId: null,
		createdAt: timestamp,
		updatedAt: timestamp,
	};
	const lists: Record<string, unknown[]> = {
		"/api/encoding-jobs": [
			{
				...baseRow,
				id: JOB,
				name: vodName,
				status: "FINISHED",
				region: "AWS_AP_NORTHEAST_1",
				labels: [],
				doneSteps: 1,
				totalSteps: 1,
				qcVerdict: null,
				finishedAt: timestamp,
			},
		],
		"/api/live-channels": [
			{
				...baseRow,
				id: CHANNEL,
				name: liveName,
				status: "STOPPED",
				bitmovinAccountId: null,
			},
		],
	};
	await page.route(
		(url) =>
			url.origin === fixture.baseURL && Object.hasOwn(lists, url.pathname),
		(route) =>
			route.request().method() === "GET"
				? route.fulfill({
						json: { items: lists[new URL(route.request().url()).pathname] },
					})
				: route.fallback(),
	);
	await page
		.context()
		.addCookies([{ name: "ovp-locale", value: "en", url: fixture.baseURL }]);
	await page.setViewportSize({ width: 1600, height: 1000 });

	const header = (name: string) =>
		page.getByRole("columnheader", { name, exact: true });
	const cell = (name: string) => page.getByRole("cell", { name, exact: true });
	const handle = (name: string) =>
		page.getByRole("separator", { name: `Resize ${name} column`, exact: true });
	const width = (locator: Locator) =>
		locator.evaluate((el) => el.getBoundingClientRect().width);
	const expectWidth = (locator: Locator, expected: number) =>
		expect
			.poll(async () => Math.abs((await width(locator)) - expected))
			.toBeLessThanOrEqual(1);
	const moveDivider = async (name: string, delta: number) => {
		const divider = handle(name);
		await divider.scrollIntoViewIfNeeded();
		const box = await divider.boundingBox();
		if (!box) throw new Error(`The ${name} resize handle is not visible`);
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + delta, y, { steps: 4 });
		return box.x;
	};
	const selectAllJobs = page.getByRole("checkbox", {
		name: "Select all loaded jobs",
		exact: true,
	});

	await page.goto("/vod/jobs");
	await expect(cell(vodName)).toBeVisible();
	await expect(selectAllJobs).toBeVisible();
	const initialVodWidth = await width(header("Name"));
	const regionWidth = await width(header("Region"));
	const resizedVodWidth = initialVodWidth + 64;
	await moveDivider("Name", 64);
	await page.mouse.up();
	await expectWidth(header("Name"), resizedVodWidth);
	await expectWidth(cell(vodName), resizedVodWidth);
	await expectWidth(header("Region"), regionWidth);

	await page.goto("/live");
	await expect(cell(liveName)).toBeVisible();
	const initialStatusWidth = await width(header("Status"));
	const statusStart = await moveDivider("Status", 64);
	await expectWidth(header("Status"), initialStatusWidth + 64);
	await expect
		.poll(async () => {
			const left = await handle("Status").evaluate(
				(el) => el.getBoundingClientRect().left,
			);
			return Math.abs(left - statusStart - 64);
		})
		.toBeLessThanOrEqual(1);
	await page.mouse.up();
	await handle("Status").press("Enter");
	await expectWidth(header("Status"), initialStatusWidth);

	await page.setViewportSize({ width: 1024, height: 1000 });
	await moveDivider("Status", 32);
	await header("Status").evaluate((el) => {
		const scroller = el.closest(".overflow-x-auto");
		if (!scroller) throw new Error("The Live table is not scrollable");
		scroller.scrollLeft += 24;
	});
	await expectWidth(header("Status"), initialStatusWidth + 32 + 24);
	await page.mouse.up();
	await expectWidth(header("Status"), initialStatusWidth + 32 + 24);
	await handle("Status").press("Enter");
	await expectWidth(header("Status"), initialStatusWidth);

	const initialLiveWidth = await width(header("Name"));
	await handle("Name").press("ArrowRight");
	await expectWidth(cell(liveName), initialLiveWidth + 16);
	await page.reload();
	await expectWidth(header("Name"), initialLiveWidth + 16);
	await handle("Name").press("Enter");
	await expectWidth(header("Name"), initialLiveWidth);

	await page.setViewportSize({ width: 1600, height: 1000 });
	await page.goto("/vod/jobs");
	await expect(selectAllJobs).toBeVisible();
	await expectWidth(header("Name"), resizedVodWidth);
	await handle("Region").press("ArrowRight");
	await expectWidth(header("Region"), regionWidth + 16);
	await page.getByRole("button", { name: "Columns", exact: true }).click();
	const regionToggle = page.getByRole("checkbox", {
		name: "Region",
		exact: true,
	});
	await regionToggle.uncheck();
	await expect(header("Region")).toHaveCount(0);
	await regionToggle.check();
	await expectWidth(header("Region"), regionWidth + 16);
	await expectWidth(header("Name"), resizedVodWidth);
}

test("keep VOD and Live wizard steps compact across viewport widths", async ({
	browser,
}, info) => {
	// One serial case covers 28 layout measurements, both list pages and
	// six toolbar navigations. Keep the original one-minute ceiling on each
	// phase, including screenshots, while budgeting for both locales together.
	test.setTimeout(120_000);
	const phase = { timeout: 60_000 };
	const { context, page, unexpected } = await open(browser);
	try {
		for (const locale of ["en", "ja"] as const) {
			await test.step(
				`check wizard steps in ${locale}`,
				async () => {
					await context.addCookies([
						{ name: "ovp-locale", value: locale, url: fixture.baseURL },
					]);
					await verifyWizardLayout(page, locale, async (screen) => {
						await info.attach(
							`wizard-${locale}-${screen.screen}-${screen.width}`,
							{
								body: JSON.stringify(screen),
								contentType: "application/json",
							},
						);
					});
				},
				phase,
			);
		}
		await test.step(
			"resize VOD and Live list columns",
			() => verifyResizableListColumns(page),
			phase,
		);
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
	for (const locale of ["en", "ja"] as const) {
		await test.step(
			`check wizard toolbar geometry in ${locale}`,
			async () => {
				// Each locale starts with no saved draft from the previous layout checks.
				const { context, page, unexpected } = await open(browser);
				try {
					await context.addCookies([
						{ name: "ovp-locale", value: locale, url: fixture.baseURL },
					]);
					await verifyWizardToolbars(page, locale, async (name) => {
						const path = info.outputPath(name);
						await page.screenshot({
							path,
							animations: "disabled",
							caret: "hide",
						});
						await info.attach(name, { path, contentType: "image/png" });
					});
					expect(unexpected).toEqual([]);
				} finally {
					await context.close();
				}
			},
			phase,
		);
	}
});

test("configure and submit VOD", async ({ browser }, info) => {
	const { context, page, unexpected } = await open(browser);
	const submitted: {
		plan: ReturnType<typeof encodingPlanSchema.parse>;
		key: string;
	}[] = [];
	await page.route("**/api/encoding-jobs", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		submissionStage(info, "post-received");
		submitted.push({
			plan: encodingPlanSchema.parse(route.request().postDataJSON().plan),
			key: route.request().headers()["idempotency-key"] ?? "",
		});
		submissionStage(info, "plan-validated");
		await route.fulfill({ status: 201, json: { id: JOB } });
		submissionStage(info, "post-fulfilled");
	});
	await page.route(`**/api/encoding-jobs/${JOB}`, (route) =>
		route.fulfill({
			json: {
				id: JOB,
				name: "Browser VOD smoke",
				labels: [],
				status: "QUEUED",
				region: "synthetic",
				doneSteps: 0,
				totalSteps: 1,
				error: null,
				bitmovinEncodingId: null,
				cancelRequested: false,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				plan: only(submitted).plan,
				stepLog: [],
			},
		}),
	);
	await page.route(`**/api/encoding-jobs/${JOB}/analysis`, (route) =>
		route.fulfill({ json: { enabled: false, source: null } }),
	);
	try {
		await page.goto("/vod/new");
		await page.locator("#wz-name").fill("Browser VOD smoke");
		await page.locator("#wz-account").selectOption(ACCOUNT);
		await goTo(page, /sources/i);
		await page.locator("#wz-in-0-cred").selectOption(CREDENTIAL);
		await closePicker(page);
		await page.locator("#wz-in-0-bucket").fill("synthetic-input");
		await page.locator("#wz-in-0-path").fill("bbb-10s.mp4");
		await goTo(page, /ladder/i);
		await page.locator("#wz-v-0-height").fill("720");
		await page.locator("#wz-v-0-bitrate").fill("1500000");
		await goTo(page, /^4\. Output$/);
		await page.locator("#wz-out-cred").selectOption(CREDENTIAL);
		await closePicker(page);
		await page.locator("#wz-out-bucket").fill("synthetic-output");
		await page
			.getByRole("button", { name: "Show summary", exact: true })
			.click();
		await page
			.getByRole("button", { name: "Enter manually", exact: true })
			.click();
		await page.locator("#wz-out-path").fill("browser-smoke");
		const preview = page.getByTestId("wizard-plan-column");
		await expect(
			preview.getByRole("button", { name: "Template YAML", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await expect(preview.getByTestId("plan-yaml")).toContainText(
			"name: Browser VOD smoke",
		);
		for (const step of [
			/^5\. Packaging$/,
			/^6\. Encoding$/,
			/^7\. Manifests$/,
			/^8\. Review$/,
		])
			await goTo(page, step);
		await expect(
			page.getByRole("button", { name: "Plan JSON", exact: true }),
		).toBeVisible();
		submissionStage(info, "submit-clicked");
		await page
			.getByRole("button", { name: "Start encoding", exact: true })
			.click();
		await expect(page).toHaveURL(`${fixture.baseURL}/vod/jobs/${JOB}`);
		submissionStage(info, "navigation-complete");
		await expect(
			page.getByRole("heading", { name: "Browser VOD smoke", exact: true }),
		).toBeVisible();
		const creation = only(submitted);
		expect(creation.key).toMatch(/^[a-f0-9]{64}$/);
		expect(creation.plan.name).toBe("Browser VOD smoke");
		expect(creation.plan.bitmovin.accountId).toBe(ACCOUNT);
		expect(creation.plan.inputs[0]).toMatchObject({
			bucket: "synthetic-input",
			credentialId: CREDENTIAL,
		});
		expect(creation.plan.renditions[0]).toMatchObject({
			height: 720,
			bitrate: 1_500_000,
		});
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

// These two flows use synthetic account records. Only the input lookup is
// stubbed here. The installed Live journey uses its own RTMP provider.
async function syntheticLiveInputs(page: Page, accountId: string) {
	const reads: string[] = [];
	await page.route("**/api/live/rtmp-inputs?*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== fixture.baseURL || request.method() !== "GET")
			return route.fallback();
		reads.push(url.searchParams.get("bitmovinAccountId") ?? "");
		if (reads.at(-1) !== accountId || url.searchParams.get("offset") !== "0")
			return route.fulfill({
				status: 404,
				json: { error: "Unexpected lookup" },
			});
		return route.fulfill({
			json: {
				items: [{ id: "00000000-0000-4000-8000-000000000003", name: "Studio" }],
				offset: 0,
				totalCount: 1,
			},
		});
	});
	return reads;
}

test("configure and submit Live and inspect heartbeat", async ({
	browser,
}, info) => {
	const { context, page, unexpected } = await open(browser);
	const inputLookups = await syntheticLiveInputs(page, ACCOUNT);
	const submitted: {
		plan: ReturnType<typeof liveChannelPlanSchema.parse>;
		key: string;
	}[] = [];
	await page.route("**/api/live-channels", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		submissionStage(info, "post-received");
		submitted.push({
			plan: liveChannelPlanSchema.parse(route.request().postDataJSON().plan),
			key: route.request().headers()["idempotency-key"] ?? "",
		});
		submissionStage(info, "plan-validated");
		await route.fulfill({ status: 201, json: { id: CHANNEL } });
		submissionStage(info, "post-fulfilled");
	});
	const plan = JSON.parse(
		readFileSync(
			join(
				import.meta.dirname,
				"../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	let heartbeatAgeMs = 0;
	await page.route(`**/api/live-channels/${CHANNEL}`, (route) =>
		route.fulfill({
			json: {
				id: CHANNEL,
				name: "Browser Live smoke",
				status: "RUNNING",
				plan,
				stepLog: [],
				streamKey: "synthetic",
				encoderIp: "203.0.113.9",
				programStartAt: null,
				programEndAt: null,
				liveToVod: null,
				playbackLinks: [],
				maxRunMinutes: null,
				bitmovinEncodingId: null,
				bitmovinAccountId: null,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				currentRun: null,
				lastHeartbeat: {
					at: new Date(Date.now() - heartbeatAgeMs).toISOString(),
					raw: {
						ingest: {
							status: "CONNECTED",
							healthy: true,
							streams: [
								{
									streamId: "0",
									mediaType: "video",
									codec: "h264",
									width: 1280,
									height: 720,
									rate: 30,
									bitrate: 1_500_000,
									keyFrameIntervalAvg: 2000,
									keyFrameIntervalMax: 2400,
									keyFrameIntervalAvgLastMinute: 2000,
									keyFrameIntervalMaxLastMinute: 2400,
								},
							],
						},
						events: [
							{
								time: new Date().toISOString(),
								details: {
									eventType: "FIRST_CONNECT",
									message: "Synthetic input connected",
								},
							},
						],
					},
					deltas: {},
				},
			},
		}),
	);
	await page.route(`**/api/live-channels/${CHANNEL}/**`, (route) => {
		const path = new URL(route.request().url()).pathname;
		return route.fulfill({
			json: path.endsWith("/alerts")
				? { open: [], history: [] }
				: path.endsWith("/runs")
					? { runs: [] }
					: [],
		});
	});
	try {
		await page.goto("/live/new");
		await page.locator("#lw-name").fill("Browser Live smoke");
		await page.locator("#lw-account").selectOption(ACCOUNT);
		await goTo(page, /^2\. Sources$/);
		await page.locator("#lw-input-kind").selectOption("RTMP");
		await goTo(page, /^3\. Ladder$/);
		await page.locator("#lw-v-0-width").fill("1280");
		await page.locator("#lw-v-0-height").fill("720");
		await page.locator("#lw-v-0-bitrate").fill("1500000");
		await page.locator("#lw-v-0-preset").selectOption("LIVE_LOW_LATENCY");
		await goTo(page, /^5\. Packaging$/);
		await page.locator("#lw-v-0-segmentLength").fill("2");
		await expect(page.locator("#lw-v-0-segmentLength")).toHaveValue("2");
		await goTo(page, /^4\. Output$/);
		await page.locator("#lw-out-cred").selectOption(CREDENTIAL);
		await closePicker(page);
		await page.locator("#lw-out-bucket").fill("synthetic-output");
		await page.locator("#lw-out-base").fill("browser-live");
		await goTo(page, /^7\. Manifests$/);
		await expect(page.locator("#lw-hls-enabled")).toBeChecked();
		await goTo(page, /^2\. Sources$/);
		await page.locator("#lw-streamkey").fill("browserStream");
		await goTo(page, /review/i);
		submissionStage(info, "submit-clicked");
		await page
			.getByRole("button", { name: "Create live channel", exact: true })
			.click();
		await expect(page).toHaveURL(`${fixture.baseURL}/live/${CHANNEL}`);
		submissionStage(info, "navigation-complete");
		const creation = only(submitted);
		expect(creation.key).toMatch(/^[a-f0-9]{64}$/);
		expect(creation.plan.liveInput.kind).toBe("RTMP");
		expect(creation.plan.liveInput).not.toHaveProperty("inputId");
		expect(inputLookups).toEqual([ACCOUNT, ACCOUNT]);
		expect(creation.plan.renditions[0]).toMatchObject({
			width: 1280,
			height: 720,
			bitrate: 1_500_000,
			presetConfiguration: "LIVE_LOW_LATENCY",
		});
		expect(creation.plan.muxings[0]).toMatchObject({ segmentLength: 2 });
		await page.locator("#sec-heartbeat > summary").click();
		await expect(
			page.getByText("Keyframe avg (ms)", { exact: true }),
		).toBeVisible();
		await expect(
			page.getByText("Synthetic input connected", { exact: true }),
		).toBeVisible();
		heartbeatAgeMs = 600_000;
		await page.reload();
		await page.locator("#sec-heartbeat > summary").click();
		await expect(
			page.getByText("Waiting for the first heartbeat", { exact: true }),
		).toBeVisible();
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("persist and reset heartbeat cadence", async ({ browser }) => {
	const { context, page, unexpected } = await open(browser, true, false);
	try {
		await page.goto("/settings/live");
		const section = page.locator('section[aria-labelledby="hb-cadence-title"]');
		await expect(section.getByTestId("hb-effective")).toBeVisible();
		const original = await page.locator("#hb-interval").inputValue();
		await page.locator("#hb-interval").fill("7");
		const saved = page.waitForResponse(
			(response) =>
				response.url().endsWith("/api/settings/live-heartbeat") &&
				response.request().method() === "PUT",
		);
		await section.getByRole("button", { name: "Save", exact: true }).click();
		expect((await saved).status()).toBe(200);
		await expect(section.getByTestId("hb-effective")).toContainText("7 s");
		await page.reload();
		await expect(page.locator("#hb-interval")).toHaveValue("7");
		const removed = page.waitForResponse(
			(response) =>
				response.url().endsWith("/api/settings/live-heartbeat") &&
				response.request().method() === "DELETE",
		);
		await section
			.getByRole("button", { name: "Use the deployment default", exact: true })
			.click();
		expect((await removed).status()).toBe(200);
		await page.reload();
		await expect(page.locator("#hb-interval")).toHaveValue(original);
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("keep independent installation sessions isolated", async ({
	browser,
}, info) => {
	const { context, page, unexpected } = await open(browser, false, false);
	const observations = observeSessionResponses(page, fixture.baseURL, {
		email: fixture.email,
		password: fixture.password,
	});
	let navigationStatus: number | undefined;
	let navigationContentType: ReturnType<typeof classifyNavigationContentType> =
		"unknown";
	const secondary = await context.newPage();
	secondary.on("pageerror", (error) => {
		unexpected.push(error.message);
		recordBrowserError(observations, error);
	});
	secondary.on("console", (message) =>
		recordConsoleError(observations, message),
	);
	try {
		await page.goto(`${fixture.baseURL}/login`);
		await page.locator("#email").fill(fixture.email);
		await page.locator("#password").fill(fixture.password);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(page).toHaveURL(`${fixture.baseURL}/`);
		// URL commit alone does not establish an authenticated, hydrated shell.
		await expect(page.locator("#current-organization")).toBeVisible();
		const navigation = await page.goto(`${fixture.baseURL}/vod/new`);
		navigationStatus = navigation?.status();
		navigationContentType = classifyNavigationContentType(
			navigation?.headers()["content-type"],
		);
		await expect(page.locator("#wz-name")).toBeVisible();

		await secondary.goto(`${fixture.secondary.baseURL}/setup`);
		await secondary.locator("#setup-code").fill(fixture.secondary.code);
		await secondary.locator("#setup-email").fill(fixture.secondary.email);
		await secondary
			.locator("#setup-display-name")
			.fill("Independent test administrator");
		await secondary.locator("#setup-password").fill(fixture.secondary.password);
		await secondary
			.getByRole("button", { name: "Create admin and sign in", exact: true })
			.click();
		await expect(secondary).toHaveURL(`${fixture.secondary.baseURL}/`);
		await expect(secondary.locator("#current-organization")).toBeVisible();
		await secondary
			.getByRole("button", { name: "Sign out", exact: true })
			.click();
		await expect(secondary).toHaveURL(`${fixture.secondary.baseURL}/login`);
		await secondary.locator("#email").fill(fixture.secondary.email);
		await secondary.locator("#password").fill(fixture.secondary.password);
		await secondary
			.getByRole("button", { name: "Sign in", exact: true })
			.click();
		await expect(secondary).toHaveURL(`${fixture.secondary.baseURL}/`);
		await expect(secondary.locator("#current-organization")).toBeVisible();
		await secondary.goto(`${fixture.secondary.baseURL}/vod/new`);
		await expect(secondary.locator("#wz-name")).toBeVisible();
		await page.reload();
		await secondary.reload();
		await expect(page.locator("#wz-name")).toBeVisible();
		await expect(secondary.locator("#wz-name")).toBeVisible();
		const cookies = (await context.cookies()).filter(
			(cookie) => cookie.name === "bitovp_session",
		);
		expect(cookies.map((cookie) => cookie.domain).sort()).toEqual([
			"127.0.0.1",
			"localhost",
		]);
		expect(new Set(cookies.map((cookie) => cookie.value)).size).toBe(2);
		expect(
			(
				await (
					await context.request.get(`${fixture.baseURL}/api/auth/session`)
				).json()
			).email,
		).toBe(fixture.email);
		expect(
			(
				await (
					await context.request.get(
						`${fixture.secondary.baseURL}/api/auth/session`,
					)
				).json()
			).email,
		).toBe(fixture.secondary.email);
		await page.getByRole("button", { name: "Sign out", exact: true }).click();
		await expect(page).toHaveURL(`${fixture.baseURL}/login`);
		await secondary.reload();
		await expect(secondary.locator("#wz-name")).toBeVisible();
		expect(
			(
				await (
					await context.request.get(`${fixture.baseURL}/api/auth/session`)
				).json()
			).authenticated,
		).toBe(false);
		expect(
			(
				await (
					await context.request.get(
						`${fixture.secondary.baseURL}/api/auth/session`,
					)
				).json()
			).email,
		).toBe(fixture.secondary.email);
		expect(unexpected).toEqual([]);
	} catch (error) {
		await observeFailedPage(
			page,
			info,
			observations,
			navigationStatus,
			navigationContentType,
			unexpected,
		);
		throw error;
	} finally {
		await context.close();
	}
});

async function openSubmission(browser: Browser) {
	const context = await browser.newContext({
		baseURL: fixture.baseURL,
		storageState: authenticated,
		viewport: { width: 1440, height: 1000 },
		locale: "en-US",
		serviceWorkers: "block",
	});
	const unexpected: string[] = [];
	await context.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== fixture.baseURL) {
			unexpected.push(`${request.method()} external request`);
			return route.abort();
		}
		if (request.method() === "GET" && url.pathname.endsWith("/storage/buckets"))
			return route.fulfill({ json: { buckets: [] } });
		if (request.method() === "GET" && url.pathname.endsWith("/storage/objects"))
			return route.fulfill({ json: { prefixes: [], objects: [] } });
		if (
			!["GET", "HEAD"].includes(request.method()) &&
			!(
				request.method() === "POST" &&
				["/api/encoding-jobs", "/api/live-channels"].includes(url.pathname)
			)
		) {
			unexpected.push(`${request.method()} ${url.pathname}`);
			return route.abort();
		}
		return route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", (error) => unexpected.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") unexpected.push("Browser console error");
	});
	return { context, page, unexpected };
}

async function verifiedCreationHeaders(context: BrowserContext) {
	const response = await context.request.get("/api/auth/session", {
		maxRedirects: 0,
	});
	expect(response.status()).toBe(200);
	const value: unknown = await response.json();
	if (!value || typeof value !== "object")
		throw new Error("Expected an authenticated submission session");
	const session = value as Record<string, unknown>;
	if (
		session.mode !== "users" ||
		session.configured !== true ||
		session.authenticated !== true ||
		session.isImpersonating ||
		session.organizationUnavailable ||
		(session.role !== "ADMIN" && session.role !== "OPERATOR") ||
		typeof session.organizationId !== "string" ||
		!session.organizationId ||
		typeof session.effectiveUserId !== "string" ||
		!session.effectiveUserId ||
		session.actorUserId !== session.effectiveUserId
	)
		throw new Error("Expected a verified operator for direct submission");
	return {
		origin: fixture.baseURL,
		[CREATE_SESSION_HEADER]: JSON.stringify([
			session.organizationId,
			session.effectiveUserId,
		]),
	};
}

async function rejectInvalidSubmissions(
	context: BrowserContext,
	path: "/api/encoding-jobs" | "/api/live-channels",
	plan: ReturnType<typeof nonpaidVodPlan> | ReturnType<typeof nonpaidLivePlan>,
	headers: Awaited<ReturnType<typeof verifiedCreationHeaders>>,
) {
	const unbound = await context.request.post(path, {
		headers: { origin: fixture.baseURL },
		maxRedirects: 0,
		data: { plan },
	});
	expect(unbound.status()).toBe(409);
	expect(await unbound.json()).toMatchObject({
		details: { code: "CREATE_SESSION_CHANGED" },
	});
	const patches: Record<string, unknown>[] = [
		{ level: "INVALID_LEVEL" },
		{ level: "toString" },
		{ level: "__proto__" },
		{ trellis: "" },
		{ colorConfig: { colorSpace: "INVALID_COLOR_SPACE" } },
	];
	if (path === "/api/live-channels")
		patches.push(
			{ encodingMode: "TWO_PASS" },
			{
				burnInSrt: {
					inputKey: "subtitles",
					inputPath: "captions.srt",
					characterEncoding: "UTF_8",
				},
			},
		);
	for (const patch of patches) {
		const candidate = structuredClone(plan);
		Object.assign(candidate.renditions[0] as object, patch);
		const response = await context.request.post(path, {
			headers,
			maxRedirects: 0,
			data: { plan: candidate },
		});
		expect(response.status()).toBe(400);
		expect(JSON.stringify(await response.json())).toContain("renditions");
	}
}

test("persist VOD through the authenticated submission API", async ({
	browser,
	request,
}) => {
	const { context, page, unexpected } = await openSubmission(browser);
	try {
		const creationHeaders = await verifiedCreationHeaders(context);
		const account = await context.request.post("/api/bitmovin-accounts", {
			headers: { origin: fixture.baseURL },
			maxRedirects: 0,
			data: {
				label: "Nonpaid synthetic account",
				apiKey: "synthetic-never-valid",
			},
		});
		expect(account.status()).toBe(201);
		const credential = await context.request.post("/api/credentials", {
			headers: { origin: fixture.baseURL },
			maxRedirects: 0,
			data: {
				label: "Nonpaid synthetic storage",
				provider: "AWS_S3",
				config: { region: "ap-northeast-1" },
				secret: {
					accessKeyId: "synthetic-access-key",
					secretAccessKey: "synthetic-secret-key",
				},
			},
		});
		expect(credential.status()).toBe(201);
		syntheticProvider = {
			accountId: (await account.json()).id,
			credentialId: (await credential.json()).id,
		};
		const plan = nonpaidVodPlan(
			syntheticProvider.accountId,
			syntheticProvider.credentialId,
		);
		await rejectInvalidSubmissions(
			context,
			"/api/encoding-jobs",
			plan,
			creationHeaders,
		);
		const imported = structuredClone(plan);
		Object.assign(imported.renditions[0] as object, { level: "4.1" });
		await page.goto("/vod/new");
		await page.getByRole("button", { name: /Import plan JSON/ }).click();
		await page
			.getByRole("textbox", { name: /Import plan JSON/ })
			.fill(JSON.stringify(imported));
		await page.getByRole("button", { name: /Validate.*load/i }).click();
		await expect(page.locator("#wz-name")).toHaveValue(plan.name);
		plan.name = "Nonpaid VOD reviewed";
		await page.locator("#wz-name").fill(plan.name);
		await goTo(page, /ladder/i);
		await page.getByRole("button", { name: /Video 1 settings$/ }).click();
		await expect(page.locator("#wz-v-0-h264-level")).toHaveValue("L4_1");
		await page.locator("#wz-v-0-bitrate").fill("1600000");
		const video = plan.renditions[0];
		if (video?.codec !== "H264") throw new Error("Expected H264 video");
		video.bitrate = 1_600_000;
		await goTo(page, /^8\. Review$/);
		const created = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/encoding-jobs" &&
				response.request().method() === "POST",
		);
		await page
			.getByRole("button", { name: "Start encoding", exact: true })
			.click();
		const response = await created;
		expect(response.status()).toBe(201);
		const requestPlan = response.request().postDataJSON().plan;
		expect(encodingPlanSchema.parse(requestPlan)).toEqual(plan);
		const { id } = await response.json();
		expect(id).toMatch(/^[a-f0-9-]{36}$/);
		await expect(page).toHaveURL(`${fixture.baseURL}/vod/jobs/${id}`);
		const saved = await context.request.get(`/api/encoding-jobs/${id}`, {
			maxRedirects: 0,
		});
		expect(saved.status()).toBe(200);
		const savedJob = await saved.json();
		expect(savedJob.status).toBe("QUEUED");
		expect(savedJob.bitmovinEncodingId).toBeNull();
		expect(savedJob.plan).toEqual(plan);
		expect(savedJob.plan.renditions[0]).not.toHaveProperty("crf");
		expect(savedJob.plan.renditions[0]).toMatchObject({
			level: "L4_1",
			minGop: 0,
			openGop: false,
			cabac: false,
			colorConfig: { copyColorSpaceFlag: false },
			hlsVariantUri: "main-video.m3u8",
		});
		const key = response.request().headers()["idempotency-key"];
		expect(key).toMatch(/^[a-f0-9]{64}$/);
		expect(
			response.request().headers()[CREATE_SESSION_HEADER.toLowerCase()],
		).toBe(creationHeaders[CREATE_SESSION_HEADER]);
		const replayHeaders = {
			...creationHeaders,
			"idempotency-key": key as string,
		};
		const repeated = await context.request.post("/api/encoding-jobs", {
			headers: replayHeaders,
			maxRedirects: 0,
			data: { plan: requestPlan },
		});
		expect(repeated.status()).toBe(200);
		expect((await repeated.json()).id).toBe(id);
		const conflict = await context.request.post("/api/encoding-jobs", {
			headers: replayHeaders,
			maxRedirects: 0,
			data: { plan: { ...requestPlan, name: "Conflicting VOD request" } },
		});
		expect(conflict.status()).toBe(409);
		expect(await conflict.json()).toMatchObject({
			details: { code: "CREATE_REQUEST_CONFLICT" },
		});
		const denied = await request.post("/api/encoding-jobs", {
			maxRedirects: 0,
			data: { plan: requestPlan },
		});
		expect(denied.status()).toBe(401);
		writeNonpaidSubmission(fixture.directory, "vod", {
			id,
			requestPlan,
			savedPlan: savedJob.plan,
		});
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("persist Live through the authenticated submission API", async ({
	browser,
	request,
}) => {
	const { context, page, unexpected } = await openSubmission(browser);
	try {
		const inputLookups = await syntheticLiveInputs(
			page,
			syntheticProvider.accountId,
		);
		const creationHeaders = await verifiedCreationHeaders(context);
		const plan = nonpaidLivePlan(
			syntheticProvider.accountId,
			syntheticProvider.credentialId,
		);
		await rejectInvalidSubmissions(
			context,
			"/api/live-channels",
			plan,
			creationHeaders,
		);
		const imported = structuredClone(plan);
		Object.assign(imported.renditions[0] as object, { level: "4.1" });
		await page.goto("/live/new");
		await page.getByRole("button", { name: /Import plan JSON/ }).click();
		await page
			.getByRole("textbox", { name: "Live channel plan JSON", exact: true })
			.fill(JSON.stringify(imported));
		await page.getByRole("button", { name: "Load plan", exact: true }).click();
		await expect(page.locator("#lw-name")).toHaveValue(plan.name);
		plan.name = "Nonpaid Live reviewed";
		await page.locator("#lw-name").fill(plan.name);
		await goTo(page, /^3\. Ladder$/);
		const level = page.locator("#lw-v-0-h264-level");
		await expect(level).toHaveCount(0);
		await page.getByText("Advanced (H264)", { exact: true }).first().click();
		await expect(level).toBeVisible();
		await expect(level).toHaveValue("L4_1");
		await page.locator("#lw-v-0-bitrate").fill("4600000");
		const video = plan.renditions[0];
		if (video?.codec !== "H264") throw new Error("Expected H264 video");
		video.bitrate = 4_600_000;
		await goTo(page, /^8\. Review$/);
		const created = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/live-channels" &&
				response.request().method() === "POST",
		);
		await page
			.getByRole("button", { name: "Create live channel", exact: true })
			.click();
		const response = await created;
		expect(response.status()).toBe(201);
		const requestPlan = response.request().postDataJSON().plan;
		expect(liveChannelPlanSchema.parse(requestPlan)).toEqual(plan);
		expect(inputLookups).toEqual([
			syntheticProvider.accountId,
			syntheticProvider.accountId,
		]);
		const { id } = await response.json();
		expect(id).toMatch(/^[a-f0-9-]{36}$/);
		await expect(page).toHaveURL(`${fixture.baseURL}/live/${id}`);
		const saved = await context.request.get(`/api/live-channels/${id}`, {
			maxRedirects: 0,
		});
		expect(saved.status()).toBe(200);
		const savedChannel = await saved.json();
		expect(savedChannel.status).toBe("CREATED");
		expect(savedChannel.queuedStart).toBe(true);
		const caseVariant = await context.request.get(
			`/api/live-channels/${id.toUpperCase()}`,
			{ maxRedirects: 0 },
		);
		expect(caseVariant.status()).toBe(200);
		expect(await caseVariant.json()).toMatchObject({ id, queuedStart: true });
		const { lifecycle, live } = messagesFor("en");
		const cancelStart = page.getByRole("button", {
			name: live.cancelStart,
			exact: true,
		});
		await expect(cancelStart).toBeEnabled();
		await page.reload();
		await expect(cancelStart).toBeEnabled();
		await expect(
			page.getByRole("button", { name: live.start, exact: true }),
		).toHaveCount(0);
		await expect(
			page
				.getByRole("figure", { name: lifecycle.aria, exact: true })
				.locator('[aria-current="step"]'),
		).toHaveText(lifecycle.s1);
		expect(savedChannel.bitmovinEncodingId).toBeNull();
		expect(savedChannel.plan).toEqual(plan);
		expect(savedChannel.plan.renditions[0]).not.toHaveProperty("maxGop");
		expect(savedChannel.plan.renditions[0].level).toBe("L4_1");
		expect(savedChannel.plan.liveManifests[0]).toMatchObject({
			liveEdgeOffset: 0,
			insertProgramDateTime: false,
		});
		expect(savedChannel.plan.start.autoRestart).toMatchObject({
			restartOnEncoderError: false,
		});
		const key = response.request().headers()["idempotency-key"];
		expect(key).toMatch(/^[a-f0-9]{64}$/);
		expect(
			response.request().headers()[CREATE_SESSION_HEADER.toLowerCase()],
		).toBe(creationHeaders[CREATE_SESSION_HEADER]);
		const replayHeaders = {
			...creationHeaders,
			"idempotency-key": key as string,
		};
		const repeated = await context.request.post("/api/live-channels", {
			headers: replayHeaders,
			maxRedirects: 0,
			data: { plan: requestPlan },
		});
		expect(repeated.status()).toBe(200);
		expect((await repeated.json()).id).toBe(id);
		const conflict = await context.request.post("/api/live-channels", {
			headers: replayHeaders,
			maxRedirects: 0,
			data: { plan: { ...requestPlan, name: "Conflicting Live request" } },
		});
		expect(conflict.status()).toBe(409);
		expect(await conflict.json()).toMatchObject({
			details: { code: "CREATE_REQUEST_CONFLICT" },
		});
		const denied = await request.post("/api/live-channels", {
			maxRedirects: 0,
			data: { plan: requestPlan },
		});
		expect(denied.status()).toBe(401);
		writeNonpaidSubmission(fixture.directory, "live", {
			id,
			requestPlan,
			savedPlan: savedChannel.plan,
		});
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("VOD account defaults, ladder defaults and manual overrides", async ({
	browser,
}) => {
	const { context, page, unexpected } = await open(browser, true, true, {
		cloudRegion: "AKAMAI_JP_OSA",
		encoderVersion: "BETA",
	});
	try {
		await page.goto("/vod/new");
		await page.locator("#wz-account").selectOption(ACCOUNT);
		await expect(page.locator("#wz-region")).toHaveValue("AKAMAI_JP_OSA");
		await expect(page.locator("#wz-version")).toHaveValue("BETA");
		await page.locator("#wz-region").selectOption("AWS_US_WEST_2");
		await page.locator("#wz-version").selectOption("STABLE");

		await goTo(page, /^3\. Ladder$/);
		await expect(page.locator("#wz-a-0-codec")).toHaveValue("AAC");
		await expect(page.locator("#wz-a-0-bitrate")).toHaveValue("128000");
		await expect(page.locator("#wz-a-0-rate")).toHaveValue("48000");
		await expect(page.locator("#wz-a-0-cl")).toHaveValue("CL_STEREO");
		await page.locator("#wz-v-0-height").fill("360");
		await page.getByRole("radio", { name: "Per-Title", exact: true }).check();
		await expect(page.locator("#wz-v-0-height")).toHaveValue("");
		await page.locator("#wz-v-0-height").fill("720");

		await goTo(page, /^1\. Basics$/);
		await expect(page.locator("#wz-region")).toHaveValue("AWS_US_WEST_2");
		await expect(page.locator("#wz-version")).toHaveValue("STABLE");
		await goTo(page, /^3\. Ladder$/);
		await expect(page.locator("#wz-v-0-height")).toHaveValue("720");
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("Live account defaults and manual overrides survive step navigation", async ({
	browser,
}) => {
	const { context, page, unexpected } = await open(browser, true, true, {
		cloudRegion: "AKAMAI_JP_OSA",
		encoderVersion: "BETA",
	});
	try {
		await page.goto("/live/new");
		await page.locator("#lw-account").selectOption(ACCOUNT);
		await expect(page.locator("#lw-region")).toHaveValue("AKAMAI_JP_OSA");
		await expect(page.locator("#lw-version")).toHaveValue("BETA");
		await page.locator("#lw-region").selectOption("AWS_US_WEST_2");
		await page.locator("#lw-version").selectOption("STABLE");
		await goTo(page, /^3\. Ladder$/);
		await goTo(page, /^1\. Basics$/);
		await expect(page.locator("#lw-region")).toHaveValue("AWS_US_WEST_2");
		await expect(page.locator("#lw-version")).toHaveValue("STABLE");
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("remove and restore Library registration through the authenticated API", async ({
	browser,
	request,
}, info) => {
	const context = await browser.newContext({
		baseURL: fixture.baseURL,
		storageState: authenticated,
		viewport: { width: 1440, height: 1000 },
		locale: "en-US",
		serviceWorkers: "block",
	});
	const unexpected: string[] = [];
	await context.route("**/*", async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		if (
			url.origin !== fixture.baseURL ||
			(!["GET", "HEAD"].includes(req.method()) &&
				!(
					req.method() === "PATCH" &&
					url.pathname === `/api/library/${LIBRARY_CONTENT}`
				))
		) {
			unexpected.push(`${req.method()} unexpected request`);
			return route.abort();
		}
		return route.continue();
	});
	const page = await context.newPage();
	page.on("pageerror", () => unexpected.push("Browser page error"));
	page.on("console", (message) => {
		if (message.type() === "error") unexpected.push("Browser console error");
	});
	const apiPath = `/api/library/${LIBRARY_CONTENT}`;
	try {
		expect(
			(await (await context.request.get("/api/auth/session")).json()).role,
		).toBe("ADMIN");
		seedLibraryRemovalFixture(fixture, (args) =>
			execFileSync(
				"docker",
				["--host", "unix:///var/run/docker.sock", ...args],
				{ encoding: "utf8", timeout: 20_000 },
			).trim(),
		);
		expect(
			(
				await request.patch(apiPath, {
					headers: { origin: fixture.baseURL },
					data: { expectedRevision: 1, archived: true },
				})
			).status(),
		).toBe(401);
		await page.goto("/library");
		await expect(
			page.getByRole("link", { name: new RegExp(LIBRARY_TITLE) }),
		).toBeVisible();
		await page.getByRole("button", { name: "List view", exact: true }).click();
		await page
			.getByRole("button", {
				name: `Remove from Library: ${LIBRARY_TITLE}`,
				exact: true,
			})
			.click();
		await expect(page.getByRole("dialog")).toContainText(
			"Cloud media, encoding jobs and clip history are kept",
		);
		await page.setViewportSize({ width: 320, height: 900 });
		await page.screenshot({
			path: info.outputPath("library-removal-320.png"),
			fullPage: true,
		});
		const removal = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === apiPath &&
				response.request().method() === "PATCH",
		);
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Remove from Library", exact: true })
			.click();
		expect((await removal).status()).toBe(200);
		await expect(
			page.getByRole("link", { name: new RegExp(LIBRARY_TITLE) }),
		).toHaveCount(0);
		const removed = await (await context.request.get(apiPath)).json();
		expect(removed).toMatchObject({ archived: true, revision: 2 });
		expect(
			(
				await context.request.patch(apiPath, {
					headers: { origin: fixture.baseURL },
					data: { expectedRevision: 1, archived: false },
				})
			).status(),
		).toBe(409);
		await page
			.getByRole("checkbox", { name: "Archived content", exact: true })
			.check();
		await expect(
			page.getByRole("link", { name: new RegExp(LIBRARY_TITLE) }),
		).toBeVisible();
		await page
			.getByRole("button", {
				name: `Restore to Library: ${LIBRARY_TITLE}`,
				exact: true,
			})
			.click();
		const restoration = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === apiPath &&
				response.request().method() === "PATCH",
		);
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Restore", exact: true })
			.click();
		expect((await restoration).status()).toBe(200);
		await expect(
			page.getByRole("link", { name: new RegExp(LIBRARY_TITLE) }),
		).toHaveCount(0);
		await page
			.getByRole("checkbox", { name: "Archived content", exact: true })
			.uncheck();
		await expect(
			page.getByRole("link", { name: new RegExp(LIBRARY_TITLE) }),
		).toBeVisible();
		await page.setViewportSize({ width: 1440, height: 1000 });
		await page.getByRole("button", { name: "Grid view", exact: true }).click();
		await page.screenshot({
			path: info.outputPath("library-restored-1440.png"),
			fullPage: true,
		});
		await page.getByRole("link", { name: new RegExp(LIBRARY_TITLE) }).click();
		await expect(
			page.getByRole("button", {
				name: `Remove from Library: ${LIBRARY_TITLE}`,
				exact: true,
			}),
		).toBeVisible();
		expect(await (await context.request.get(apiPath)).json()).toMatchObject({
			archived: false,
			revision: 3,
		});
		expect(unexpected).toEqual([]);
	} finally {
		await context.close();
	}
});

test("decode and seek QC comparison previews and inspect violin distributions", async ({
	browser,
}, info) => {
	// This one case covers 42 cold navigations across VMAF, CAMBI,
	// combined scores, synchronized playback and HDR on a shared runner.
	test.setTimeout(150_000);
	await verifyQcComparisonBrowser(
		browser,
		fixture.baseURL,
		authenticated,
		info,
	);
});

test("explore installed VOD configuration with Bombadil and replay a fault", async ({
	browserName,
}, info) => {
	test.setTimeout(240_000);
	expect(browserName).toBe("chromium");
	await verifyInstalledBombadil(
		fixture.baseURL,
		authenticated,
		info,
		fixture.directory,
	);
});

test("cancel LOCAL QC and retain its result after reload", async ({
	browser,
}, info) => {
	await verifyQcCancelBrowser(
		browser,
		fixture.baseURL,
		authenticated,
		info,
		fixture,
	);
});

test("read exported File QC evidence and retain an audited review", async ({
	browser,
}, info) => {
	await verifyFileQcBrowser(
		browser,
		fixture,
		authenticated,
		syntheticProvider.credentialId,
		info,
	);
});

test("keep clip and QC media isolated when switching organizations", async ({
	browser,
}, info) => {
	await verifyInstalledTenantMedia(browser, fixture, info);
});

test("keep Japanese Live VOD and QC details usable across viewport widths", async ({
	browser,
}, info) => {
	test.setTimeout(120_000);
	await verifyInstalledDetailLayout(browser, authenticated, fixture, info);
});

test("keep late signed Push receipts and fenced Poll results on their own airing", () => {
	verifyLiveHeartbeatJourney(fixture);
});

test("compare stored measured HDR reports with a separate SDR control", async ({
	browser,
}) => {
	await verifyStoredHdrComparison(
		browser,
		fixture,
		authenticated,
		installedPostgres(fixture),
	);
});
