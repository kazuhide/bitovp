import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import {
	type Browser,
	type BrowserContextOptions,
	expect,
} from "@playwright/test";
import { sqlJson, sqlText } from "./installed-postgres";

type RetainedReport = {
	format: string;
	model: string;
	scoringVersion: number;
	hdrMeasurement?: unknown;
	pooled: { mean: number; min: number; max: number; harmonicMean: number };
	frames: { frameNum: number; vmaf: number }[];
};

const sdrControl: RetainedReport = {
	format: "SDR zero and missing control",
	model: "vmaf_v0.6.1",
	scoringVersion: 2,
	pooled: { mean: 45, min: 0, max: 90, harmonicMean: 0 },
	frames: [
		{ frameNum: 0, vmaf: 0 },
		{ frameNum: 2, vmaf: 90 },
	],
};

export async function verifyStoredHdrComparison(
	browser: Browser,
	fixture: { baseURL: string },
	storageState: BrowserContextOptions["storageState"],
	sql: (command: string) => string,
) {
	const hdr = JSON.parse(
		readFileSync(
			new URL("./fixtures/hdr-qc-measurements.json", import.meta.url),
			"utf8",
		),
	) as RetainedReport[];
	expect(hdr.map((report) => report.format)).toEqual([
		"HDR10",
		"HLG",
		"Dolby Vision 10.1",
	]);
	const cases = [...hdr, sdrControl].map((report) => ({
		report,
		jobId: randomUUID(),
		resultId: randomUUID(),
	}));
	const organizationId = "00000000-0000-4000-8000-000000000001";
	const jobs = cases
		.map(({ jobId, report }) => {
			assert(Number.isSafeInteger(report.scoringVersion));
			return `('${jobId}', '${organizationId}', 'VOD', ${sqlText(report.model)}, ${report.scoringVersion}, 'FINISHED', now())`;
		})
		.join(",");
	const results = cases
		.map(
			({ jobId, resultId, report }) =>
				`('${resultId}', '${organizationId}', '${jobId}', ${sqlJson({ label: report.format, fps: 24, width: 384, height: 216 })}::jsonb, ${sqlJson(report.pooled)}::jsonb, decode('${gzipSync(JSON.stringify(report.frames)).toString("hex")}','hex'), ${sqlJson(report.hdrMeasurement ? { hdrMeasurement: report.hdrMeasurement } : {})}::jsonb)`,
		)
		.join(",");
	sql(`BEGIN;
    INSERT INTO "VmafJob" (id, "organizationId", mode, model, "scoringVersion", status, "updatedAt") VALUES ${jobs};
    INSERT INTO "VmafResult" (id, "organizationId", "vmafJobId", "renditionRef", pooled, "framesGzip", provenance) VALUES ${results};
    COMMIT;`);

	try {
		const context = await browser.newContext({
			baseURL: fixture.baseURL,
			storageState,
			locale: "en-US",
			serviceWorkers: "block",
		});
		let restoreQc = false;
		const setQc = async (enabled: boolean) => {
			const response = await context.request.patch("/api/settings/features", {
				headers: { origin: fixture.baseURL },
				data: { qcVmaf: enabled },
			});
			expect(response.status()).toBe(200);
			expect((await response.json()).qcVmaf).toBe(enabled);
		};
		try {
			const flags = await context.request.get("/api/settings/features");
			expect(flags.status()).toBe(200);
			const qcVmaf: unknown = (await flags.json()).qcVmaf;
			assert(typeof qcVmaf === "boolean");
			if (!qcVmaf) {
				restoreQc = true;
				await setQc(true);
			}
			const requests: string[] = [];
			await context.route("**/*", async (route) => {
				const request = route.request();
				if (
					new URL(request.url()).origin !== new URL(fixture.baseURL).origin ||
					!["GET", "HEAD"].includes(request.method())
				) {
					requests.push(`${request.method()} out of fixture scope`);
					await route.abort();
					return;
				}
				await route.continue();
			});
			for (const { jobId, report, resultId } of cases) {
				const response = await context.request.get(`/api/vmaf-jobs/${jobId}`);
				expect(response.status()).toBe(200);
				const detail = await response.json();
				expect(detail.model).toBe(report.model);
				expect(detail.results).toHaveLength(1);
				expect(detail.results[0]).toMatchObject({
					id: resultId,
					frames: report.frames,
					frameCount: report.frames.length,
					pooled: report.pooled,
					...(report.hdrMeasurement
						? { hdrMeasurement: report.hdrMeasurement }
						: {}),
				});
			}
			const page = await context.newPage();
			const failures: string[] = [];
			page.on("pageerror", () => failures.push("uncaught page error"));
			await page.goto(
				`/qc/compare?jobs=${cases.map((entry) => entry.jobId).join(",")}`,
			);
			for (const [index, { jobId, report }] of cases.entries()) {
				const domain = ["HDR_PQ", "HDR_HLG_PQ_1000", "HDR_PQ", "SDR"][index];
				const suffix = ["HDR PQ", "HDR HLG → PQ (1000 nit)", "HDR PQ", "SDR"][
					index
				];
				const region = page.locator(
					`section[aria-labelledby="measurement-context-${jobId}-${domain}"]`,
				);
				assert(suffix);
				await expect(
					region.getByRole("heading", { level: 2, name: suffix }),
				).toBeVisible();
				await expect(
					region.getByRole("checkbox", {
						name: new RegExp(report.format, "u"),
					}),
				).toBeVisible();
				await expect(
					region
						.getByText(report.pooled.mean.toFixed(1), { exact: true })
						.first(),
				).toBeVisible();
			}
			expect(failures).toEqual([]);
			expect(requests).toEqual([]);
		} finally {
			try {
				if (restoreQc) await setQc(false);
			} finally {
				await context.close();
			}
		}
	} finally {
		sql(
			`DELETE FROM "VmafJob" WHERE "organizationId" = '${organizationId}' AND id IN (${cases.map(({ jobId }) => `'${jobId}'`).join(",")});`,
		);
	}
}
