import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";
import { openLiveLayoutFixture } from "./live-layout-pilot-fixture.mjs";
import {
	handleLiveLayoutSignals,
	launchLiveSource,
} from "./live-layout-server.mjs";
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

async function checkRejectedStyle(page, typography, target, styles, violation) {
	const originalStyle = await target.evaluate((element, changes) => {
		const before = element.getAttribute("style");
		for (const [property, value] of Object.entries(changes)) {
			element.style.setProperty(property, value, "important");
		}
		return before;
	}, styles);
	try {
		await assert.rejects(
			typography.assertLiveMonitoringTypography(page),
			violation,
		);
	} finally {
		await target.evaluate((element, before) => {
			if (before === null) element.removeAttribute("style");
			else element.setAttribute("style", before);
		}, originalStyle);
	}
	await typography.assertLiveMonitoringTypography(page);
	console.log(`PASS Lean rejected ${violation.source}`);
}

const evidence = await mkdtemp(join(tmpdir(), "bitovp-monitoring-layout-"));
let server;
let browserLaunch;
let cleanup;
function cleanUp() {
	cleanup ??= (async () => {
		try {
			const browser = await browserLaunch?.catch(() => undefined);
			await browser?.close();
		} finally {
			try {
				await server?.terminate();
			} finally {
				await rm(evidence, { recursive: true, force: true });
			}
		}
	})();
	return cleanup;
}
const { signal, dispose } = handleLiveLayoutSignals(cleanUp);
try {
	server = launchLiveSource(
		{ root: source },
		database.href,
		join(source, "apps/web/node_modules/next/dist/bin/next"),
		join(evidence, "next-exit.json"),
	);
	const baseURL = await server.ready;
	signal.throwIfAborted();
	browserLaunch = chromium.launch({
		timeout: 10_000,
		handleSIGHUP: false,
		handleSIGINT: false,
		handleSIGTERM: false,
	});
	const browser = await browserLaunch;
	const typography = values.baseline
		? null
		: await import("./live-monitoring-typography.mjs");
	for (const scenario of cases) {
		signal.throwIfAborted();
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
			// The provider response adds a disclosure asynchronously. Wait for that
			// response before opening the rest of the details on the page.
			const diagnostics = log.locator("summary").filter({
				hasText:
					locale === "ja" ? "エンコーダーの診断" : "Provider diagnostics",
			});
			const provider = diagnostics.locator("..");
			const wasClosed = (await provider.getAttribute("open")) === null;
			if (wasClosed) await diagnostics.press("Enter");
			await expect(provider.locator(":scope details > summary")).toBeVisible();
			const opened =
				Number(wasClosed) + (await expandLiveLayoutDisclosures(page));
			await expect(log.locator("tbody details[open]")).toHaveCount(4);
			await expect(provider.locator("details[open] > pre")).toHaveCount(1);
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
					await checkRejectedStyle(
						page,
						typography,
						page.locator('[data-live-text="section-title"]:visible').first(),
						{ "font-size": "2rem" },
						/live-section-title, font size 3200/,
					);
				}
				if (scenario === cases[2]) {
					const jump = page.locator("nav[data-live-section-nav] > button");
					await expect(jump).toHaveAttribute("aria-expanded", "true");
					await checkRejectedStyle(
						page,
						typography,
						jump,
						{ "font-size": "2rem" },
						/live-action, font size 3200/,
					);
					await checkRejectedStyle(
						page,
						typography,
						page.locator('[data-live-text="summary"]:visible').first(),
						{ "max-width": "1ch", overflow: "hidden", "white-space": "nowrap" },
						/clipped monitoring text/,
					);
					await checkRejectedStyle(
						page,
						typography,
						page
							.locator(
								'summary[data-live-disclosure-heading="section"]:visible',
							)
							.first(),
						{ "max-height": "0.5rem", overflow: "hidden" },
						/clipped monitoring text/,
					);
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
	if (!signal.aborted) {
		if (server) console.error(server.getLog());
		throw error;
	}
} finally {
	try {
		await cleanUp();
	} finally {
		dispose();
	}
}
