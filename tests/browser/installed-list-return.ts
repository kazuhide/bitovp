import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page } from "@playwright/test";
import { messagesFor } from "../../apps/web/src/lib/i18n";
import { type installedPostgres, sqlText } from "./installed-postgres";

const ja = messagesFor("ja");

export async function verifyInstalledListReturn(
	page: Page,
	sql: ReturnType<typeof installedPostgres>,
	organizationId: string,
	vod: { id: string; title: string; label: string },
	live: { id: string; title: string; query: string },
) {
	const organization = sqlText(organizationId);
	const newerVod = Array.from({ length: 50 }, () => randomUUID());
	const newerLive = Array.from({ length: 50 }, () => randomUUID());
	const values = (jobs: boolean, ids: string[]) =>
		ids
			.map(
				(id, index) =>
					`(${sqlText(id)}, ${organization}, ${sqlText(
						jobs
							? `Archive candidate ${index}`
							: `Archive ${live.query} ${index}`,
					)}, '${jobs ? "FINISHED" : "STOPPED"}', '{}', now(),
					now() + ${index + 1} * interval '1 second'${jobs ? `, ARRAY[${sqlText(vod.label)}]` : ""})`,
			)
			.join(",");
	const cleanup = (table: "EncodingJob" | "LiveChannel", ids: string[]) =>
		`DELETE FROM "${table}" WHERE "organizationId" = ${organization}
		AND id IN (${ids.map(sqlText).join(",")});`;

	sql(`BEGIN;
INSERT INTO "EncodingJob" (id, "organizationId", name, status, plan, "updatedAt", "createdAt", labels)
VALUES ${values(true, newerVod)};
INSERT INTO "LiveChannel" (id, "organizationId", name, status, plan, "updatedAt", "createdAt")
VALUES ${values(false, newerLive)};
COMMIT;`);
	try {
		await page.setViewportSize({ width: 1440, height: 800 });
		const status = page.locator("#job-status-filter");
		const label = page.locator("#job-label-filter");
		const sort = page.locator("#live-list-sort");
		const query = page.locator("#live-list-search");
		for (const list of [
			{ ...vod, href: "/vod/jobs", back: ja.jobs.title, jobs: true },
			{ ...live, href: "/live", back: ja.live.title, jobs: false },
		]) {
			await page.goto(list.href);
			if (list.jobs) {
				await status.selectOption("FINISHED");
				const filtered = page.waitForResponse((response) => {
					const url = new URL(response.url());
					return (
						response.ok() &&
						url.pathname === "/api/encoding-jobs" &&
						url.searchParams.get("status") === "FINISHED" &&
						url.searchParams.get("label") === vod.label
					);
				});
				await label.fill(vod.label);
				await filtered;
			} else {
				await page.locator("#live-list-filter").selectOption("all");
				await sort.selectOption("anomaly");
				await query.fill(live.query);
			}
			const row = page.getByRole("link", { name: list.title, exact: true });
			const more = page.getByRole("button", {
				name: list.jobs ? ja.jobs.loadMore : ja.live.loadMore,
				exact: true,
			});
			await expect(more).toBeEnabled();
			await expect(row).toHaveCount(0);
			await more.click();
			await expect(row).toBeVisible();
			await row.evaluate((link) => link.scrollIntoView({ block: "center" }));
			const top = (link: Locator) =>
				link.evaluate((element) => element.getBoundingClientRect().top);
			const originalTop = await top(row);
			expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200);

			const enter = async () => {
				await row.click();
				await expect(page).toHaveURL(
					(url) =>
						url.pathname === `${list.href}/${list.id}` && url.search === "",
				);
				await expect(
					page.getByRole("heading", {
						level: 1,
						name: list.title,
						exact: true,
					}),
				).toBeVisible();
			};
			const restored = async () => {
				await expect(page).toHaveURL(
					(url) => url.pathname === list.href && url.search === "",
				);
				if (list.jobs) {
					await expect(status).toHaveValue("FINISHED");
					await expect(label).toHaveValue(vod.label);
				} else {
					await expect(query).toHaveValue(live.query);
					await expect(sort).toHaveValue("anomaly");
				}
				await expect(row).toBeFocused();
				await expect
					.poll(async () => Math.abs((await top(row)) - originalTop))
					.toBeLessThan(3);
			};

			await enter();
			await page.goBack();
			await restored();

			// Reloading detail discards the previous React Query cache. The in-page
			// return must fetch the earlier page and focus its row again.
			await enter();
			await page.reload();
			await page
				.locator("#page-content")
				.getByRole("link", { name: list.back, exact: true })
				.click();
			await restored();

			await page.goto("/");
			await page.goto(list.href);
			await expect(list.jobs ? label : query).toHaveValue("");
			if (list.jobs) await expect(status).toHaveValue("");
		}
	} finally {
		sql(
			`BEGIN;${cleanup("EncodingJob", newerVod)}${cleanup("LiveChannel", newerLive)}COMMIT;`,
		);
	}
}
