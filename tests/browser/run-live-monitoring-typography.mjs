import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";
import { openLiveLayoutFixture } from "./live-layout-pilot-fixture.mjs";
import { launchLiveSource } from "./live-layout-server.mjs";
import { expandLiveLayoutDisclosures } from "./live-monitoring-disclosures.mjs";

const { values } = parseArgs({
	options: { baseline: { type: "boolean" }, source: { type: "string" } },
});
const root = resolve(import.meta.dirname, "../..");
const source = resolve(values.source ?? root);
assert.ok(
	!existsSync(join(source, ".env")),
	"The Live layout fixture must not load a repository .env",
);
const databaseUrl = process.env.BITOVP_PILOT_DATABASE_URL;
assert.ok(
	databaseUrl,
	"Set BITOVP_PILOT_DATABASE_URL for the fixture database",
);
const database = new URL(databaseUrl);
assert.equal(database.protocol, "postgresql:");
assert.equal(database.hostname, "127.0.0.1");
assert.ok(database.port, "Use a disposable loopback PostgreSQL instance");
const cases = [
	{ output: "hls", phase: "STOPPED", locale: "en", width: 1440 },
	{ output: "hls", phase: "STOPPED", locale: "en", width: 768 },
	{ output: "hls", phase: "STOPPED", locale: "ja", width: 360 },
	{ output: "moq", phase: "RUNNING", locale: "ja", width: 360 },
	{ output: "moq", phase: "STOPPED", locale: "ja", width: 768 },
];

async function checkOversizedTitle(page, typography, label) {
	const title = page
		.locator('main [data-live-text="section-title"]:visible')
		.first();
	const originalStyle = await title.evaluate((element) => {
		const before = element.getAttribute("style");
		element.style.setProperty("font-size", "2rem", "important");
		return before;
	});
	try {
		await assert.rejects(
			typography.assertLiveMonitoringTypography(page, { label }),
			/live-section-title, font size 3200/,
			"Lean should reject the measured 32px section title",
		);
	} finally {
		await title.evaluate((element, before) => {
			if (before === null) element.removeAttribute("style");
			else element.setAttribute("style", before);
		}, originalStyle);
	}
	await typography.assertLiveMonitoringTypography(page, { label });
	console.log(
		"PASS Lean rejected an oversized Live title measured by Chromium",
	);
}

const nextEnvPath = join(source, "apps/web/next-env.d.ts");
const nextEnvBefore = await readFile(nextEnvPath, "utf8");
const devNextEnv = nextEnvBefore.replaceAll(
	'import "./.next/types/',
	'import "./.next/dev/types/',
);
const evidence = await mkdtemp(join(tmpdir(), "bitovp-monitoring-layout-"));
let server;
let browser;
try {
	server = launchLiveSource(
		{ root: source },
		database.href,
		join(source, "apps/web/node_modules/next/dist/bin/next"),
		join(evidence, "next-exit.json"),
	);
	const baseURL = await server.ready;
	browser = await chromium.launch({ timeout: 10_000 });
	const typography = values.baseline
		? null
		: await import("./live-monitoring-typography.mjs");
	for (const scenario of cases) {
		const { output, phase, locale, width } = scenario;
		const label = `${output}/${phase}/${locale}/${width}`;
		const context = await browser.newContext({
			viewport: { width, height: 900 },
			locale: locale === "ja" ? "ja-JP" : "en-US",
			timezoneId: "UTC",
			colorScheme: "dark",
			serviceWorkers: "block",
		});
		context.setDefaultTimeout(10_000);
		context.setDefaultNavigationTimeout(40_000);
		const errors = [];
		context.on("page", (page) =>
			page.on("pageerror", (error) => errors.push(error.message)),
		);
		try {
			const { page, deniedRequests } = await openLiveLayoutFixture({
				context,
				baseURL,
				role: "OPERATOR",
				output,
				phase,
				locale,
				monitoring: true,
				title:
					locale === "ja"
						? "ライブ詳細 レイアウト検証"
						: "Live monitoring layout fixture",
			});
			const log = page.locator("#sec-heartbeat-log");
			await expect(log).toBeVisible();
			if ((await log.getAttribute("open")) === null) {
				await log.locator(":scope > summary").press("Enter");
			}
			// Wait for both sources to appear before opening their per-record
			// disclosures. A missing fixture response then fails visibly.
			await expect(log.locator("tbody > tr")).toHaveCount(4);
			await expect(log.locator("tbody details > summary")).toHaveCount(4);
			const opened = await expandLiveLayoutDisclosures(page);
			await expect(log.locator("tbody details[open]")).toHaveCount(4);
			// The fifth detail is the independently fetched provider response.
			await expect(log.locator("details[open] > pre")).toHaveCount(5);
			assert.ok(opened > 15, `${label} did not exercise enough sections`);
			assert.deepEqual(errors, [], `${label} raised a browser error`);
			assert.deepEqual(
				deniedRequests,
				[],
				`${label} attempted a non-fixture request`,
			);
			if (typography) {
				await typography.assertLiveMonitoringTypography(page, { label });
				if (scenario === cases[0]) {
					await checkOversizedTitle(page, typography, label);
				}
				console.log(`PASS ${label} (${opened} disclosure actions)`);
			} else {
				const sample = await page
					.locator("main details > summary")
					.evaluateAll((nodes) =>
						nodes
							.filter((element) => element.getClientRects().length > 0)
							.map((element) => {
								const title = element.querySelector("h2, h3, h4") ?? element;
								return {
									title: title.textContent.trim(),
									depth: element.parentElement?.parentElement?.closest(
										"details",
									)
										? "nested"
										: "section",
									fontSize: getComputedStyle(title).fontSize,
								};
							}),
					);
				console.log(JSON.stringify({ label, opened, sample }));
			}
		} finally {
			await context.close();
		}
	}
} catch (error) {
	if (server) console.error(server.getLog());
	throw error;
} finally {
	try {
		await browser?.close();
	} finally {
		if (server) {
			await server.terminate();
			// launchLiveSource requires that this directory was absent at startup.
			await rm(join(source, "apps/web/.next"), {
				recursive: true,
				force: true,
			});
			// Restore only the generated change Next dev made to this tracked file.
			if (
				devNextEnv !== nextEnvBefore &&
				(await readFile(nextEnvPath, "utf8")) === devNextEnv
			) {
				await writeFile(nextEnvPath, nextEnvBefore);
			}
		}
		await rm(evidence, { recursive: true, force: true });
	}
}
