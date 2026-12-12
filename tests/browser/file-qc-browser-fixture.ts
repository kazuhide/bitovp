import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	type Browser,
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	type TestInfo,
} from "@playwright/test";
import { FEATURE_FLAGS_KEY } from "../../packages/core/src/settings/feature-flags";
import { verificationRequestSha256 } from "../../packages/core/src/verify/resource-intent";
import { installedFileQcObject } from "../../scripts/installed-gui-media.mjs";
import {
	type InstalledDatabase,
	installedFixtureExec,
	installedPostgres,
	sqlJson,
	sqlText,
} from "./installed-postgres";

const NAME = installedFileQcObject.key;
const PROFILE = "Synthetic installed File QC rules";
const FINDING = "Synthetic review finding";
const NOTE = "Synthetic exception reviewed through the installed GUI";
const PREVIEW = { startSeconds: 0.5, endSeconds: 1.2 };
const START_TIMECODE = "00:00:00:15";

const mediaScript = `
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const [mode, organization, job, lease, finding] = process.argv.slice(1);
for (const id of [organization, job, lease, finding])
  assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
const dir = path.join("/vod-input-previews", "file-qc", organization, job, lease);
const jpeg = path.join(dir, finding + ".jpg");
if (mode === "cleanup") {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
  if (fs.existsSync(path.dirname(dir))) fs.rmdirSync(path.dirname(dir));
} else {
  assert.equal(mode, "create");
  const input = "/fixture-media/alpha.mp4";
  const original = fs.readFileSync(input);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  execFileSync("/usr/bin/ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-n",
    "-filter_threads", "1", "-i", input, "-frames:v", "1", "-vf", "scale=160:-2", "-c:v", "mjpeg", "-threads", "1",
    "-update", "1", jpeg], { timeout: 10_000 });
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  console.log(JSON.stringify({ sha256: sha256(original), bytes: original.length,
    thumbnailSha256: sha256(fs.readFileSync(jpeg)) }));
}
`;

async function download(page: Page, link: Locator, extension: string) {
	const [file] = await Promise.all([
		page.waitForEvent("download"),
		link.click(),
	]);
	try {
		expect(file.suggestedFilename()).toMatch(
			extension === ".txt"
				? /-notice-(?:ja|en)\.txt$/u
				: new RegExp(`\\${extension}$`, "u"),
		);
		expect(await file.failure()).toBeNull();
		const path = await file.path();
		assert(path);
		return await readFile(path);
	} finally {
		await file.delete();
	}
}

/** Real installed reports and authorized reads with manually seeded synthetic observations. */
export async function verifyFileQcBrowser(
	browser: Browser,
	fixture: InstalledDatabase & { baseURL: string; mediaContainer: string },
	authenticated: Awaited<ReturnType<BrowserContext["storageState"]>>,
	credentialId: string,
	info: TestInfo,
) {
	const { baseURL } = fixture;
	const sql = installedPostgres(fixture);
	const media = installedFixtureExec(
		fixture.id,
		fixture.mediaContainer,
		"fixture-media",
	);
	const id = randomUUID();
	const profileId = randomUUID();
	const findingId = randomUUID();
	const lease = randomUUID();
	const otherOrgId = randomUUID();
	const reportPath = `/api/file-qc/jobs/${id}`;
	const findingPath = `${reportPath}/findings/${findingId}`;
	const previewPath = `${findingPath}/preview`;
	const orgParam = "expectedOrganizationId";
	const context = await browser.newContext({
		baseURL,
		storageState: authenticated,
		acceptDownloads: true,
		locale: "en-US",
		serviceWorkers: "block",
	});
	const unexpected: string[] = [];
	let organization: string | undefined;
	let seedAttempted = false;
	let priorFeature: { value: unknown; updatedAt: string } | null = null;
	let reviews = 0;
	const flagsKey = sqlText(FEATURE_FLAGS_KEY);
	try {
		await context.addCookies([
			{ name: "ovp-locale", value: "en", url: baseURL },
		]);
		await context.route("**/*", async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (url.origin === baseURL && ["GET", "HEAD"].includes(request.method()))
				return route.continue();
			if (
				url.origin === baseURL &&
				url.pathname === findingPath &&
				request.method() === "PATCH" &&
				++reviews === 1
			)
				return route.continue();
			unexpected.push("Unexpected network request during File QC review");
			return route.abort();
		});
		const session = await context.request.get("/api/auth/session");
		expect(session.status()).toBe(200);
		const actor = await session.json();
		expect(actor.role).toBe("ADMIN");
		const orgId: string = actor.organizationId;
		const actorId: string = actor.actorUserId;
		assert.match(orgId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
		assert.match(actorId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
		assert.match(
			credentialId,
			/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u,
		);
		organization = orgId;
		const owned = `"organizationId" = ${sqlText(orgId)}`;
		const setting = `${owned} AND key = ${flagsKey}`;
		const previous = sql(
			`SELECT json_build_object('value', value, 'updatedAt', "updatedAt") FROM "AppSetting" WHERE ${setting};`,
		);
		priorFeature = previous ? JSON.parse(previous) : null;
		const result = JSON.parse(
			media(["node", "-e", mediaScript, "create", orgId, id, lease, findingId]),
		);
		assert.match(result.sha256, /^[a-f0-9]{64}$/u);
		assert.match(result.thumbnailSha256, /^[a-f0-9]{64}$/u);
		assert(Number.isSafeInteger(result.bytes) && result.bytes > 0);

		const rules = {
			formatVersion: 1,
			standardProfile: "STANDARD_FULL_GUARD",
			ignoreRegions: { headSec: 0, tailSec: 0, explicitRanges: [] },
			rules: [],
		};
		const artifactConstraints = [
			{
				id: "COLOR_PRIMARIES",
				path: "video.0.color.primaries.bitstream",
				requirement: "Required color primaries present",
				severity: "ERROR",
				requireMeasured: true,
				expect: { eq: "bt709" },
			},
		];
		const snapshot = { formatVersion: 1, rules, artifactConstraints };
		const profileDigest = verificationRequestSha256(snapshot);
		const identity = {
			size: result.bytes,
			etag: installedFileQcObject.etag,
			versionId: installedFileQcObject.versionId,
		};
		const structuralProbe = {
			container: { formats: ["mp4"], startMs: 0, durationMs: 3000 },
			video: [
				{
					index: 0,
					codec: "h264",
					attachedPicture: false,
					startMs: 0,
					durationMs: 3000,
				},
			],
		};
		const target = {
			orgId,
			credentialId,
			namespaceId: "s3:aws",
			bucket: installedFileQcObject.bucket,
			key: NAME,
			objectVersion: verificationRequestSha256(identity),
			sha256: result.sha256,
			profileDigest,
			algorithmVersion: "file-qc-v1",
		};
		const provenance = {
			target,
			runtime: {
				ffmpegVersion: "Synthetic fixture",
				ffprobeVersion: null,
				mediaInfoVersion: null,
			},
		};
		const summary = {
			artifactConstraintResults: [
				{ ...artifactConstraints[0], outcome: "unmeasuredFail" },
			],
		};
		seedAttempted = true;
		sql(`BEGIN;
INSERT INTO "Organization" (id, name, slug)
VALUES ('${otherOrgId}', 'File QC isolation witness', 'synthetic-${otherOrgId}');
INSERT INTO "Membership" (id, "userId", "organizationId", role)
VALUES ('${randomUUID()}', '${actorId}', '${otherOrgId}', 'OPERATOR');
INSERT INTO "AppSetting" ("organizationId", key, value, "updatedAt")
VALUES ('${otherOrgId}', ${flagsKey}, '{"qcVmaf":true}', now());
INSERT INTO "AppSetting" ("organizationId", key, value, "updatedAt")
VALUES (${sqlText(orgId)}, ${flagsKey}, '{"qcVmaf":true}', now())
ON CONFLICT ("organizationId", key) DO UPDATE SET
  value = CASE WHEN jsonb_typeof("AppSetting".value) = 'object'
    THEN "AppSetting".value || '{"qcVmaf":true}' ELSE '{"qcVmaf":true}' END, "updatedAt" = now();
INSERT INTO "QcProfile" ("organizationId", id, slug, name, direction, rules, "updatedAt")
VALUES (${sqlText(orgId)}, '${profileId}', 'synthetic-${profileId}', ${sqlText(PROFILE)}, 'OUTPUT', ${sqlJson(rules)}, now());
INSERT INTO "FileQcJob" ("organizationId", id, direction, status, verdict, "requestHash",
  "credentialId", "namespaceId", bucket, "objectKey", "sourceIdentity", "targetSha256", "targetBytes",
  "qcProfileId", "qcProfileRevision", "profileSnapshot", provenance, "structuralProbe", "signalSummary",
  "findingCounts", "progressPct", "finishedAt", "updatedAt")
VALUES (${sqlText(orgId)}, '${id}', 'OUTPUT', 'FINISHED', 'FAIL', '${verificationRequestSha256({ target, snapshot })}',
  ${sqlText(credentialId)}, 's3:aws', ${sqlText(target.bucket)}, ${sqlText(NAME)}, ${sqlJson(identity)},
  '${result.sha256}', ${result.bytes}, '${profileId}', 1, ${sqlJson({ ...snapshot, profileDigest })}, ${sqlJson(provenance)},
  ${sqlJson(structuralProbe)}, ${sqlJson(summary)}, '{"ERROR":1}', 100, now(), now());
INSERT INTO "FileQcFinding" ("organizationId", id, "qcJobId", "ruleId", category, severity, "streamIndex", "startSec",
  "endSec", "timecodeStart", measured, expected, message, "evidenceThumbnailKey")
VALUES (${sqlText(orgId)}, '${findingId}', '${id}', 'COLOR_PRIMARIES', 'ARTIFACT_SPEC', 'ERROR', 0,
  ${PREVIEW.startSeconds}, ${PREVIEW.endSeconds}, '${START_TIMECODE}', '{"outcome":"unmeasuredFail"}',
  '{"required":true}', ${sqlText(FINDING)}, '${lease}/${findingId}.jpg');
COMMIT;`);

		const unsigned = await browser.newContext({
			baseURL,
			serviceWorkers: "block",
		});
		try {
			expect(
				(
					await unsigned.request.get(`${reportPath}/report?format=json`)
				).status(),
			).toBe(401);
			expect(
				(await unsigned.request.get(`${findingPath}/thumbnail`)).status(),
			).toBe(401);
		} finally {
			await unsigned.close();
		}
		const page = await context.newPage();
		page.on("pageerror", () => unexpected.push("Installed File QC page error"));
		await page.goto("/qc/files", { waitUntil: "domcontentloaded" });
		await expect(
			page.getByRole("heading", { name: "File QC", exact: true }),
		).toBeVisible();
		await page.getByRole("link", { name: "QC profiles", exact: true }).click();
		await expect(page.getByText(PROFILE, { exact: true })).toBeVisible();
		await page.getByRole("link", { name: "File QC", exact: true }).click();
		await page.getByRole("link", { name: NAME, exact: true }).click();
		await expect(page).toHaveURL(`${baseURL}/qc/files/${id}`);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(
			page.getByRole("heading", { name: NAME, exact: true }),
		).toBeVisible();
		await expect(
			page.getByText("Required measurement missing", { exact: true }),
		).toBeVisible();
		await expect(page.getByText(result.sha256, { exact: true })).toBeVisible();
		const thumbnail = page.getByRole("img", { name: "Evidence thumbnail" });
		await expect(thumbnail).toBeVisible();
		await expect
			.poll(() =>
				thumbnail.evaluate((image) => (image as HTMLImageElement).naturalWidth),
			)
			.toBe(160);
		const source = await thumbnail.getAttribute("src");
		assert(source);
		expect(source).toBe(
			`${findingPath}/thumbnail?expectedOrganizationId=${orgId}`,
		);
		const bytes = await context.request.get(source);
		expect(bytes.status()).toBe(200);
		expect(bytes.headers()["content-type"]).toBe("image/jpeg");
		expect(
			createHash("sha256")
				.update(await bytes.body())
				.digest("hex"),
		).toBe(result.thumbnailSha256);
		const preview = page.getByRole("button", {
			name: "Preview finding interval",
		});
		const responseFor = (media: boolean) =>
			page.waitForResponse((response) => {
				const url = new URL(response.url());
				return (
					url.pathname === previewPath &&
					url.searchParams.get(orgParam) === orgId &&
					url.searchParams.has("grant") === media
				);
			});
		const descriptorResponse = responseFor(false);
		const mediaResponse = responseFor(true);
		await preview.click();
		const descriptor = await descriptorResponse;
		expect(descriptor.status()).toBe(200);
		const { grant, range } = await descriptor.json();
		expect(range).toEqual(PREVIEW);
		const transfer = await mediaResponse;
		expect(transfer.status()).toBe(206);
		expect(transfer.headers()["content-type"]).toBe("video/mp4");
		expect(transfer.headers()["cache-control"]).toBe("private, no-store");
		const interval = page.getByRole("region", {
			name: "File QC interval preview · COLOR_PRIMARIES",
		});
		await expect(
			interval.getByText("Interval finished", { exact: true }),
		).toBeVisible();
		const video = interval.locator("video");
		const position = await video.evaluate((element: HTMLVideoElement) => ({
			width: element.videoWidth,
			frames: element.getVideoPlaybackQuality().totalVideoFrames,
			paused: element.paused,
			time: element.currentTime,
		}));
		expect(position.width).toBe(160);
		expect(position.frames).toBeGreaterThan(0);
		expect(position.paused).toBe(true);
		expect(position.time).toBeCloseTo(PREVIEW.endSeconds, 1);
		const savedPreview = new URL(transfer.url());
		expect(savedPreview.searchParams.get("grant") === grant).toBe(true);
		await interval
			.getByRole("button", { name: "Close interval preview" })
			.click();
		await expect(preview).toBeFocused();
		const json = await download(
			page,
			page.getByRole("link", { name: "Download JSON report" }),
			".json",
		);
		expect(JSON.parse(json.toString())).toMatchObject({
			id,
			verdict: "FAIL",
			provenance,
			signalSummary: summary,
			findings: [{ id: findingId, reviewStatus: "OPEN" }],
		});
		const pdf = await download(
			page,
			page.getByRole("link", { name: "Download PDF report" }),
			".pdf",
		);
		expect(pdf.subarray(0, 8).toString()).toBe("%PDF-1.4");
		expect(pdf.includes(Buffer.from("/Subtype /Image"))).toBe(true);
		const english = await download(
			page,
			page.getByRole("link", { name: "Download notice draft" }),
			".txt",
		);
		expect(english.toString()).toContain(
			`Subject: Delivery file QC findings (${NAME})`,
		);
		expect(english.toString()).toContain(FINDING);

		await context.addCookies([
			{ name: "ovp-locale", value: "ja", url: baseURL },
		]);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(
			page.getByText("必須項目の測定なし", { exact: true }),
		).toBeVisible();
		const japanese = await download(
			page,
			page.getByRole("link", { name: "不備連絡の下書きをダウンロード" }),
			".txt",
		);
		expect(japanese.toString()).toContain(
			`件名　納品ファイルの QC 結果（${NAME}）`,
		);
		expect(japanese.toString()).toContain(START_TIMECODE);
		await page.getByLabel("レビュー状態").selectOption("WAIVED");
		const save = page.getByRole("button", { name: "保存", exact: true });
		await expect(save).toBeDisabled();
		await page.getByLabel("レビュー理由").fill(NOTE);
		const [saved] = await Promise.all([
			page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === findingPath &&
					response.request().method() === "PATCH",
			),
			save.click(),
		]);
		expect(saved.status()).toBe(200);
		expect(await saved.json()).toMatchObject({
			id: findingId,
			reviewStatus: "WAIVED",
			reviewNote: NOTE,
		});
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(page.getByText(NOTE, { exact: true })).toBeVisible();
		await expect(page.getByLabel("レビュー状態")).toHaveValue("WAIVED");
		await expect(page.getByText("不合格", { exact: true })).toBeVisible();
		await expect
			.poll(() =>
				page
					.getByRole("img", { name: "証拠サムネイル" })
					.evaluate((image) => (image as HTMLImageElement).naturalWidth),
			)
			.toBe(160);
		const audit = JSON.parse(
			sql(
				`SELECT coalesce(json_agg(json_build_object('status', "statusCode", 'request', request, 'actorBound', actor LIKE 'user:%')), '[]') FROM "AuditLog" WHERE ${owned} AND path = ${sqlText(findingPath)} AND method = 'PATCH';`,
			),
		);
		expect(audit).toEqual([
			{
				status: 200,
				actorBound: true,
				request: { reviewStatus: "WAIVED", reason: NOTE },
			},
		]);
		const switched = await context.request.post("/api/account/organization", {
			headers: { origin: baseURL },
			data: { organizationId: otherOrgId },
		});
		expect(switched.status()).toBe(200);
		const otherSession = await context.request.get("/api/auth/session");
		expect(await otherSession.json()).toMatchObject({
			actorUserId: actorId,
			organizationId: otherOrgId,
		});
		const originalReport = `${reportPath}/report?format=json&${orgParam}=${orgId}`;
		for (const link of [
			savedPreview,
			new URL(originalReport, baseURL),
			new URL(source, baseURL),
		]) {
			expect((await context.request.get(link.toString())).status()).toBe(409);
			link.searchParams.set(orgParam, otherOrgId);
			expect((await context.request.get(link.toString())).status()).toBe(404);
		}
		expect(unexpected).toEqual([]);
		expect(reviews).toBe(1);
		info.annotations.push({
			type: "evidence-scope",
			description:
				"Installed authenticated File QC profile/list/detail, version-bound interval playback and JPEG after reload, JSON/PDF and bilingual notices, audited waiver, and cross-organization denial. Synthetic report; Worker stopped.",
		});
	} finally {
		try {
			await context.close();
		} finally {
			try {
				if (organization)
					media([
						"node",
						"-e",
						mediaScript,
						"cleanup",
						organization,
						id,
						lease,
						findingId,
					]);
			} finally {
				if (seedAttempted && organization) {
					const owned = `"organizationId" = ${sqlText(organization)}`;
					const setting = `${owned} AND key = ${flagsKey}`;
					sql(`BEGIN;
DELETE FROM "AuditLog" WHERE ${owned} AND path = ${sqlText(findingPath)};
DELETE FROM "FileQcJob" WHERE ${owned} AND id = '${id}';
DELETE FROM "QcProfile" WHERE ${owned} AND id = '${profileId}';
DELETE FROM "AccessEvent" WHERE "organizationId" = '${otherOrgId}';
DELETE FROM "AppSetting" WHERE "organizationId" = '${otherOrgId}';
DELETE FROM "Membership" WHERE "organizationId" = '${otherOrgId}';
DELETE FROM "Organization" WHERE id = '${otherOrgId}';
${
	priorFeature
		? `UPDATE "AppSetting" SET value = ${sqlJson(priorFeature.value)}, "updatedAt" = ${sqlText(priorFeature.updatedAt)} WHERE ${setting};`
		: `DELETE FROM "AppSetting" WHERE ${setting};`
}
COMMIT;`);
				}
			}
		}
	}
}
