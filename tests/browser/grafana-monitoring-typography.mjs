import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { assertGrafanaMonitoringTypography } from "./live-monitoring-typography.mjs";

const origin = new URL(process.env.BITOVP_GRAFANA_LAYOUT_URL ?? "");
assert.equal(origin.protocol, "http:");
assert.equal(origin.hostname, "127.0.0.1");
assert.ok(!origin.username && !origin.password && origin.pathname === "/");

const cases = [
	{
		name: "stopped",
		width: 1440,
		channel: "25000",
		run: "25001",
		summary: ["STOPPED", "2025-01-01 00:00:03", "2025-01-01 00:20:00"],
	},
	{
		name: "stopped-narrow",
		width: 768,
		channel: "25000",
		run: "25001",
		summary: ["STOPPED", "2025-01-01 00:00:03", "2025-01-01 00:20:00"],
	},
	{
		name: "running",
		width: 1440,
		channel: "25000",
		run: "25002",
		summary: ["RUNNING", "2025-01-01 00:00:05", "—"],
	},
	{
		name: "error",
		width: 1440,
		channel: "25000",
		run: "25003",
		summary: ["ERROR", "—", "2025-01-01 00:01:00"],
	},
	{
		name: "created",
		width: 1440,
		channel: "25100",
		run: "25101",
		summary: ["CREATED", "—", "—"],
	},
];

const browser = await chromium.launch();
try {
	for (const item of cases) {
		const page = await browser.newPage({
			viewport: { width: item.width, height: 1000 },
			locale: "en-US",
			timezoneId: "UTC",
		});
		try {
			const url = new URL("/d/bitovp-live/bitovp-live-operations", origin);
			url.search = new URLSearchParams({
				from: String(Date.parse("2025-01-01T00:00:00Z")),
				to: String(Date.parse("2025-01-01T00:25:00Z")),
				timezone: "utc",
				"var-channel": `00000000-0000-4000-8000-${item.channel.padStart(12, "0")}`,
				"var-run": `00000000-0000-4000-8000-${item.run.padStart(12, "0")}`,
			}).toString();
			await page.goto(url.toString(), { waitUntil: "domcontentloaded" });
			const status = page.getByRole("gridcell", {
				name: item.summary[0],
				exact: true,
			});
			await status.waitFor({ state: "visible", timeout: 25_000 });
			const summary = page
				.getByRole("region", { name: "Broadcast summary", exact: true })
				.getByRole("grid");
			assert.deepEqual(
				await summary.getByRole("columnheader").allTextContents(),
				["Status", "Input started (UTC)", "Ended (UTC)"],
			);
			assert.deepEqual(
				(await summary.getByRole("gridcell").allTextContents()).map((text) =>
					text.trim(),
				),
				item.summary,
			);
			const evidence = await assertGrafanaMonitoringTypography(page, {
				label: item.name,
			});
			if (item.name === "stopped") {
				await page
					.getByRole("heading", { name: "Input bitrate", exact: true })
					.waitFor();
				const receipts = page.getByRole("region", {
					name: "Recent heartbeat receipts",
					exact: true,
				});
				await receipts.scrollIntoViewIfNeeded();
				await receipts
					.getByRole("gridcell", { name: "push", exact: true })
					.first()
					.waitFor({ timeout: 12_000 });
				await summary.scrollIntoViewIfNeeded();
				// Deliberately perturb a rendered cell in this disposable fixture.
				await status.evaluate((element) => {
					for (const child of [element, ...element.querySelectorAll("*")]) {
						child.style.fontSize = "2rem";
					}
				});
				await assert.rejects(
					assertGrafanaMonitoringTypography(page, { label: "mutated Grafana" }),
					/grafana-value, font size 3200/,
				);
				await page.reload({ waitUntil: "domcontentloaded" });
				await status.waitFor();
			}
			if (process.env.BITOVP_MONITORING_SCREENSHOTS) {
				await page.screenshot({
					path: join(
						process.env.BITOVP_MONITORING_SCREENSHOTS,
						`grafana-${item.name}.png`,
					),
				});
			}
			console.log(
				`Grafana ${item.name}: ${evidence.text.length} text measurements, summary height ${evidence.summaryHeight / 100}px`,
			);
		} finally {
			await page.close();
		}
	}
} finally {
	await browser.close();
}
