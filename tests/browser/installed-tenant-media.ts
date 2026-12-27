import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	type Browser,
	expect,
	type Page,
	type TestInfo,
} from "@playwright/test";
import { messagesFor } from "../../apps/web/src/lib/i18n/messages";
import { LOCALE_COOKIE } from "../../apps/web/src/lib/i18n/runtime";
import {
	cfrTimeMapSchema,
	editingDocumentSchema,
} from "../../packages/core/src/content-editing/schema";
import { encodingPlanSchema } from "../../packages/core/src/plan/schema";
import { FEATURE_FLAGS_KEY } from "../../packages/core/src/settings/feature-flags";
import { enumerateExistingQcMirrorTargets } from "../../packages/core/src/vmaf/targets";
import { detectBlockedScriptCompilation } from "./installed-csp";
import {
	type InstalledDatabase,
	installedPostgres,
	sqlJson,
	sqlText,
} from "./installed-postgres";
import { expectUsableAction, withLargeText } from "./layout-geometry";
import { nonpaidVodPlan } from "./nonpaid-submit";

const organizationParam = "expectedOrganizationId";
const switchPath = "/api/account/organization";
const sessionPath = "/api/auth/session";
const firstByte = 2048;
const lastByte = 2179;
const range = `bytes=${firstByte}-${lastByte}`;
const expectedBytes = (media: Buffer) =>
	media.subarray(firstByte, lastByte + 1);

function tenantFixture(side: "alpha" | "beta") {
	const suffix = side === "alpha" ? "" : "-b";
	const media = readFileSync(
		new URL(`./fixtures/safari-qc-frame-marker${suffix}.mp4`, import.meta.url),
	);
	return {
		id: randomUUID(),
		clipId: randomUUID(),
		runId: randomUUID(),
		qcId: randomUUID(),
		resultId: randomUUID(),
		clipLabel: `Private ${side} clip`,
		qcLabel: `Private ${side} QC result`,
		caseLabel: `Tenant media fixture ${side}`,
		bucket: `tenant-fixture-${side}`,
		accessKeyId: `installed${side}`,
		etag: `"installed-${side}-v1"`,
		score: side === "alpha" ? 82.25 : 93.5,
		media,
	};
}

type TenantFixture = ReturnType<typeof tenantFixture>;

function seedTenantResources(
	sql: ReturnType<typeof installedPostgres>,
	tenant: TenantFixture,
	credentialId: string,
) {
	const { id: organization, clipLabel, qcLabel, score, media } = tenant;
	const [job, source, content, mediaVersion, project, revision] = [
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
		randomUUID(),
	];
	const planInput = nonpaidVodPlan(randomUUID(), credentialId);
	planInput.qc = { vmaf: true, model: "vmaf_v0.6.1", mirrorPath: "qc-fixture" };
	planInput.name = qcLabel;
	const output = planInput.outputs.find(({ key }) => key === "origin");
	if (output?.kind !== "S3") throw new Error("Missing fixture output");
	output.bucket = tenant.bucket;
	const plan = encodingPlanSchema.parse(planInput);
	const [target] = enumerateExistingQcMirrorTargets(plan);
	expect(target?.distorted).toEqual({
		outputKey: "origin",
		path: "qc-fixture/qc/v720.mp4",
	});
	const identity = { size: media.length, etag: tenant.etag };
	const sha256 = createHash("sha256").update(media).digest("hex");
	const clipStorage = {
		bucket: tenant.bucket,
		key: "clip.mp4",
		credentialId,
		size: media.length,
		expect: { etag: tenant.etag },
	};
	const timeMap = cfrTimeMapSchema.parse({
		id: randomUUID(),
		mediaVersionId: mediaVersion,
		kind: "CFR",
		sourceStartUs: 0,
		sourceEndUs: 3_000_000,
		editingStartFrame: 0,
		editingEndFrame: 90,
		fps: { num: 30, den: 1 },
	});
	const doc = editingDocumentSchema.parse({
		schemaVersion: 1,
		mediaVersionId: mediaVersion,
		timeMapId: timeMap.id,
		analysisRevisionId: null,
		locale: "und",
		sourceTimeDomain: "ORIGINAL_PRESENTATION_US",
		canvas: { width: 1920, height: 1080 },
		fps: { num: 30, den: 1 },
		clips: [
			{
				id: randomUUID(),
				sourceInUs: 0,
				durationFrames: 90,
				timelineStartFrame: 0,
				framing: [{ fromFrame: 0, toFrame: 90, mode: "FIT", origin: "MANUAL" }],
				audio: { mode: "SOURCE" },
			},
		],
	});
	const pooled = {
		mean: score,
		harmonicMean: score,
		min: score,
		max: score,
		percentiles: { p1: score, p5: score, p10: score, p25: score, p50: score },
		low1Percent: score,
		worstFrame: { frameNum: 0, vmaf: score },
	};
	const snapshot = {
		schemaVersion: 1,
		kind: "VOD_JOB",
		name: clipLabel,
		planHash: "synthetic-fixture",
		identity: "UNVERIFIED",
		inputs: [],
		playbackLinks: [],
		qcVerdict: null,
		qcOverriddenAt: null,
	};
	sql(`BEGIN;
INSERT INTO "EncodingJob" (id, "organizationId", name, status, plan, "updatedAt")
VALUES ('${job}', '${organization}', ${sqlText(qcLabel)}, 'FINISHED', ${sqlJson(plan)}, now());
INSERT INTO "LibrarySource" (id, "organizationId", "sourceKey", "jobId", "originalJobId", "encodingId", "accountId", snapshot, locales, state, "updatedAt")
VALUES ('${source}', '${organization}', '${source}', '${job}', '${job}', '${job}', '${organization}', ${sqlJson(snapshot)}, '{}', 'READY', now());
INSERT INTO "Content" (id, "organizationId", "registrationKey", title, tags, locale, "updatedAt")
VALUES ('${content}', '${organization}', '${source}', ${sqlText(clipLabel)}, '{}', 'und', now());
INSERT INTO "LibraryMediaVersion" (id, "organizationId", "sourceId", "credentialId", "outputCredentialId", storage, state,
 sha256, "durationUs", width, height, "fpsNum", "fpsDen", "timeMap", probe, "updatedAt")
VALUES ('${mediaVersion}', '${organization}', '${source}', '${credentialId}', '${credentialId}',
 ${sqlJson({ source: clipStorage, prepared: clipStorage, output: { credentialId, bucket: tenant.bucket, prefix: "" } })},
 'READY', '${sha256}', 3000000, 160, 90, 30, 1, ${sqlJson(timeMap)}, '{}', now());
INSERT INTO "EditProject" (id, "organizationId", "contentId", "mediaVersionId", title, variant, draft, "updatedAt")
VALUES ('${project}', '${organization}', '${content}', '${mediaVersion}', ${sqlText(clipLabel)}, 'LANDSCAPE', ${sqlJson(doc)}, now());
INSERT INTO "EditRevision" (id, "organizationId", "projectId", revision, document)
VALUES ('${revision}', '${organization}', '${project}', 1, ${sqlJson(doc)});
INSERT INTO "RenderRun" (id, "organizationId", "projectId", "revisionId", profile, "requestKey", "requestHash", generation, state,
 "outputCredentialId", "outputBucket", "outputPrefix", "updatedAt")
VALUES ('${tenant.runId}', '${organization}', '${project}', '${revision}', '{"kind":"EXPORT"}',
 '${tenant.runId}', '${sha256}', 1, 'SUCCEEDED', '${credentialId}', ${sqlText(tenant.bucket)}, '', now());
INSERT INTO "RenderArtifact" (id, "organizationId", "runId", storage, sha256, size, probe)
VALUES ('${tenant.clipId}', '${organization}', '${tenant.runId}', ${sqlJson(clipStorage)}, '${sha256}', ${media.length}, '{}');
INSERT INTO "VmafJob" (id, "organizationId", "encodingJobId", mode, model, "scoringVersion", params, status, "doneUnits", "totalUnits", "updatedAt")
VALUES ('${tenant.qcId}', '${organization}', '${job}', 'VOD', 'vmaf_v0.6.1', 2, '{"reference":{"fps":30}}', 'FINISHED', 1, 1, now());
INSERT INTO "VmafResult" (id, "organizationId", "vmafJobId", "renditionRef", pooled, frames, provenance)
VALUES ('${tenant.resultId}', '${organization}', '${tenant.qcId}',
 ${sqlJson({ label: qcLabel, renditionKey: "v720", height: 720, bitrate: 1500000 })}, ${sqlJson(pooled)},
 ${sqlJson([{ frameNum: 0, vmaf: score }])},
 ${sqlJson({ distorted: { bucket: tenant.bucket, key: "qc-fixture/qc/v720.mp4", identity, bytes: media.length, sha256, pinned: true } })});
COMMIT;`);
	return project;
}

async function verifyClipResultLayout(
	page: Page,
	baseURL: string,
	project: string,
	tenant: TenantFixture,
) {
	await page.setViewportSize({ width: 320, height: 900 });
	const path = `/library/edits/${project}/result?exportId=${tenant.runId}`;
	for (const locale of ["ja", "en"] as const) {
		await page
			.context()
			.addCookies([{ name: LOCALE_COOKIE, value: locale, url: baseURL }]);
		await page.goto(path);
		await expect(page.locator("html")).toHaveAttribute("lang", locale);
		const { editing } = messagesFor(locale);
		await withLargeText(page, async () => {
			await expect(
				page.getByRole("heading", {
					name: tenant.clipLabel,
					level: 1,
					exact: true,
				}),
			).toBeVisible();
			const video = page
				.locator("video")
				.and(page.getByLabel(tenant.clipLabel));
			await expect
				.poll(() =>
					video.evaluate((element: HTMLVideoElement) => element.videoWidth),
				)
				.toBe(160);
			const download = page.getByRole("link", {
				name: editing.downloadClip,
				exact: true,
			});
			await expectUsableAction(
				download,
				`${locale} clip download at 150% text`,
			);
			await expect(download).toHaveAttribute(
				"href",
				`/api/library/artifacts/${tenant.clipId}/download?expectedOrganizationId=${tenant.id}`,
			);
			const refresh = page.getByRole("button", {
				name: editing.refresh,
				exact: true,
			});
			await expectUsableAction(refresh, `${locale} clip refresh at 150% text`);
			await expect(refresh).toBeEnabled();
		});
	}
}

export async function verifyInstalledTenantMedia(
	browser: Browser,
	fixture: InstalledDatabase & {
		baseURL: string;
		email: string;
		password: string;
	},
	info: TestInfo,
	storage = { host: "media-fixture.internal", port: 3200 },
) {
	const alpha = tenantFixture("alpha");
	const beta = tenantFixture("beta");
	expect(expectedBytes(alpha.media)).not.toEqual(expectedBytes(beta.media));
	expect(fixture.baseURL).toMatch(
		/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d*$/,
	);
	expect(["media-fixture.internal", "127.0.0.1"]).toContain(storage.host);
	expect(
		Number.isInteger(storage.port) && storage.port > 0 && storage.port < 65536,
	).toBe(true);
	const tenants = `('${alpha.id}', '${beta.id}')`;
	const userId = randomUUID();
	const userEmail = `tenant-switch-${userId}@example.test`;
	const sql = installedPostgres(fixture);
	const context = await browser.newContext({
		baseURL: fixture.baseURL,
		locale: "en-US",
		serviceWorkers: "block",
	});
	const externalRequests: string[] = [];
	await context.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const auth =
			request.method() === "POST" &&
			["/api/auth/login", switchPath].includes(url.pathname);
		if (
			url.origin !== fixture.baseURL ||
			(!auth && !["GET", "HEAD"].includes(request.method()))
		) {
			externalRequests.push(
				"Unexpected browser request during tenant media check",
			);
			return route.abort();
		}
		return route.continue();
	});
	let seeded = false;
	try {
		sql(`BEGIN;
INSERT INTO "Organization" (id, name, slug)
VALUES ('${alpha.id}', ${sqlText(alpha.caseLabel)}, 'fixture-${alpha.id}'), ('${beta.id}', ${sqlText(beta.caseLabel)}, 'fixture-${beta.id}');
INSERT INTO "User" (id, email, "displayName", "passwordHash", role, "updatedAt")
SELECT '${userId}', ${sqlText(userEmail)}, 'Tenant media witness', "passwordHash", 'ADMIN', now()
FROM "User" WHERE email = ${sqlText(fixture.email)} AND "platformOwner";
INSERT INTO "Membership" (id, "userId", "organizationId", role)
VALUES ('${randomUUID()}', '${userId}', '${alpha.id}', 'ADMIN'), ('${randomUUID()}', '${userId}', '${beta.id}', 'ADMIN');
INSERT INTO "AppSetting" ("organizationId", key, value, "updatedAt")
VALUES ('${alpha.id}', ${sqlText(FEATURE_FLAGS_KEY)}, '{"qcVmaf":true}', now()), ('${beta.id}', ${sqlText(FEATURE_FLAGS_KEY)}, '{"qcVmaf":true}', now());
COMMIT;`);
		seeded = true;
		const page = await context.newPage();
		page.on("pageerror", () => externalRequests.push("Browser page error"));
		await detectBlockedScriptCompilation(page);
		await page.goto("/login");
		await page.locator("#email").fill(userEmail);
		await page.locator("#password").fill(fixture.password);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(page).toHaveURL(`${fixture.baseURL}/`);
		const session = async () => {
			const response = await context.request.get(sessionPath);
			expect(response.status()).toBe(200);
			return response.json();
		};
		expect(await session()).toMatchObject({
			actorUserId: userId,
			platformOwner: false,
		});
		const select = page.locator("select#current-organization");
		const switchTo = async (tenant: TenantFixture) => {
			const initial = await session();
			await expect(select).toHaveValue(initial.organizationId);
			if (initial.organizationId !== tenant.id) {
				const reloaded = page.waitForEvent("framenavigated", {
					predicate: (frame) =>
						frame === page.mainFrame() && frame.url() === `${fixture.baseURL}/`,
				});
				const switched = page.waitForResponse(
					(response) =>
						new URL(response.url()).pathname === switchPath &&
						response.request().method() === "POST",
				);
				await select.selectOption(tenant.id);
				expect((await switched).status()).toBe(200);
				await reloaded;
			}
			await expect(select).toHaveValue(tenant.id);
			expect(await session()).toMatchObject({
				actorUserId: userId,
				organizationId: tenant.id,
			});
			const flags = await context.request.get("/api/settings/features");
			expect(flags.status()).toBe(200);
			expect((await flags.json()).qcVmaf).toBe(true);
		};
		const seed = async (tenant: TenantFixture) => {
			await switchTo(tenant);
			const created = await context.request.post("/api/credentials", {
				headers: { origin: fixture.baseURL },
				data: {
					label: tenant.caseLabel,
					provider: "GENERIC_S3",
					config: { ...storage, ssl: false, accessStyle: "PATH" },
					secret: {
						accessKeyId: tenant.accessKeyId,
						secretAccessKey: "synthetic-media-fixture-key",
					},
				},
			});
			expect(created.status()).toBe(201);
			const { id } = await created.json();
			expect(id).toMatch(/^[0-9a-f-]{36}$/);
			return seedTenantResources(sql, tenant, id);
		};
		const alphaProject = await seed(alpha);
		await seed(beta);
		await switchTo(alpha);
		const [oldClipUrl, oldQcPreviewUrl] = await verifyOwnMedia(page, alpha);
		await verifyClipResultLayout(page, fixture.baseURL, alphaProject, alpha);
		await switchTo(beta);
		await page.reload();
		await expect(select).toHaveValue(beta.id);
		await verifyOwnMedia(page, beta);
		const qcNotFound = { error: "Not found" };
		for (const [path, notFound] of [
			[
				oldClipUrl,
				{
					error: "ARTIFACT_NOT_FOUND",
					details: { code: "ARTIFACT_NOT_FOUND" },
				},
			],
			[oldQcPreviewUrl, qcNotFound],
		] as const) {
			// Copied passive URL must fail at the organization binding. A copied
			// ID relabelled with the active organization must also fail down-stack.
			await expectDenied(page, path, 409, {
				error: "Organization changed — reload before continuing",
			});
			const relabelled = new URL(path, fixture.baseURL);
			relabelled.searchParams.set(organizationParam, beta.id);
			await expectDenied(
				page,
				`${relabelled.pathname}${relabelled.search}`,
				404,
				notFound,
			);
		}
		await expectDenied(page, `/api/library/renders/${alpha.runId}`, 404, {
			error: "RENDER_NOT_FOUND",
			details: { code: "RENDER_NOT_FOUND" },
		});
		for (const path of [
			`/api/vmaf-jobs/${alpha.qcId}`,
			`/api/vmaf-jobs/${alpha.qcId}/export?format=csv`,
		])
			await expectDenied(page, path, 404, qcNotFound);
		await page.goto(`/qc/${alpha.qcId}`);
		await expect(page.getByRole("alert")).toBeVisible();
		await expect(page.locator("#page-content")).not.toContainText(
			alpha.qcLabel,
		);
		expect(externalRequests).toEqual([]);
		info.annotations.push({
			type: "evidence-scope",
			description:
				"One installed app, ordinary dual-member user and real sign-in/switch/reload; both tenants' clip and QC ranges succeed only in their own scope; clip result media, download and refresh at 320px and 150% text in English and Japanese",
		});
	} finally {
		try {
			await context.close();
		} finally {
			if (seeded)
				sql(`BEGIN;
DELETE FROM "RenderArtifact" WHERE "organizationId" IN ${tenants};
DELETE FROM "RenderRun" WHERE "organizationId" IN ${tenants};
DELETE FROM "EditRevision" WHERE "organizationId" IN ${tenants};
DELETE FROM "EditProject" WHERE "organizationId" IN ${tenants};
DELETE FROM "LibraryMediaVersion" WHERE "organizationId" IN ${tenants};
DELETE FROM "Content" WHERE "organizationId" IN ${tenants};
DELETE FROM "LibrarySource" WHERE "organizationId" IN ${tenants};
DELETE FROM "VmafJob" WHERE "organizationId" IN ${tenants};
DELETE FROM "EncodingJob" WHERE "organizationId" IN ${tenants};
DELETE FROM "Credential" WHERE "organizationId" IN ${tenants};
DELETE FROM "AuditLog" WHERE "organizationId" IN ${tenants};
DELETE FROM "AccessEvent" WHERE "organizationId" IN ${tenants} OR "userId" = '${userId}';
DELETE FROM "AppSetting" WHERE "organizationId" IN ${tenants};
DELETE FROM "Membership" WHERE "organizationId" IN ${tenants};
DELETE FROM "User" WHERE id = '${userId}';
DELETE FROM "Organization" WHERE id IN ${tenants};
COMMIT;`);
		}
	}
}

async function verifyOwnMedia(page: Page, tenant: TenantFixture) {
	await page.goto(`/qc/${tenant.qcId}`);
	await expect(
		page.getByRole("heading", { name: tenant.qcLabel, exact: true }),
	).toBeVisible();
	const { clip, qc, legacyPreview } = await page.evaluate(
		async ({ runId, qcId }) => {
			const [clip, qc, legacy] = await Promise.all([
				fetch(`/api/library/renders/${runId}`),
				fetch(`/api/vmaf-jobs/${qcId}`, { headers: { "x-bitovp-vmaf": "2" } }),
				fetch(`/api/vmaf-jobs/${qcId}`),
			]);
			if (!clip.ok || !qc.ok || !legacy.ok)
				throw new Error("Own report and clip must be readable");
			return {
				clip: await clip.json(),
				qc: await qc.json(),
				legacyPreview: (await legacy.json()).results[0].preview,
			};
		},
		{ runId: tenant.runId, qcId: tenant.qcId },
	);
	expect(clip).toMatchObject({
		id: tenant.runId,
		state: "SUCCEEDED",
		artifact: { id: tenant.clipId },
	});
	expect(legacyPreview).toEqual({ unavailableReason: "RELOAD_REQUIRED" });
	expect(qc.results).toHaveLength(1);
	expect(qc.results[0]).toMatchObject({
		id: tenant.resultId,
		pooled: { mean: tenant.score },
	});
	const urls: [clip: string, qcPreview: string] = [
		clip.artifact.url,
		qc.results[0].preview.url,
	];
	for (const [index, path] of urls.entries()) {
		const url = new URL(path, page.url());
		expect(url.origin).toBe(new URL(page.url()).origin);
		expect(url.pathname).toBe(
			index === 0
				? `/api/library/artifacts/${tenant.clipId}/media`
				: `/api/vmaf-jobs/${tenant.qcId}/preview`,
		);
		expect(url.searchParams.get(organizationParam)).toBe(tenant.id);
		if (index === 1) {
			expect(url.searchParams.get("metric")).toBe("vmaf2");
			const saved = new URL(url);
			saved.searchParams.delete("metric");
			const retired = await page.evaluate(
				async ({ path, range }) => {
					const res = await fetch(path, { headers: { Range: range } });
					return {
						status: res.status,
						size: (await res.arrayBuffer()).byteLength,
					};
				},
				{ path: saved.href, range },
			);
			expect(retired).toEqual({ status: 410, size: 0 });
		}
		const response = await page.evaluate(
			async ({ path, range }) => {
				const response = await fetch(path, { headers: { Range: range } });
				return {
					status: response.status,
					contentRange: response.headers.get("content-range"),
					cacheControl: response.headers.get("cache-control"),
					location: response.headers.get("location"),
					bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
				};
			},
			{ path, range },
		);
		expect(response).toEqual({
			status: 206,
			contentRange: `bytes ${firstByte}-${lastByte}/${tenant.media.length}`,
			cacheControl: "private, no-store",
			location: null,
			bytes: Array.from(expectedBytes(tenant.media)),
		});
		// Native media requests cannot carry the app's fetch header. The
		// emitted URL must work on its own for the current browser session.
		const decoded = await page.evaluate(async (source) => {
			const video = document.createElement("video");
			video.muted = true;
			video.preload = "auto";
			document.body.append(video);
			let timer: number | undefined;
			try {
				return await new Promise<{ width: number; height: number }>(
					(resolve, reject) => {
						timer = window.setTimeout(
							() => reject(new Error("Fixture video decode timeout")),
							5_000,
						);
						video.addEventListener(
							"loadeddata",
							() =>
								resolve({
									width: video.videoWidth,
									height: video.videoHeight,
								}),
							{ once: true },
						);
						video.addEventListener(
							"error",
							() => reject(new Error("Fixture video decode failed")),
							{ once: true },
						);
						video.src = source;
					},
				);
			} finally {
				window.clearTimeout(timer);
				video.removeAttribute("src");
				video.load();
				video.remove();
			}
		}, path);
		expect(decoded).toEqual({ width: 160, height: 90 });
	}
	return urls;
}

async function expectDenied(
	page: Page,
	path: string,
	expectedStatus: 404 | 409,
	expectedBody: { error: string; details?: { code: string } },
) {
	const response = await page.evaluate(
		async ({ path, range }) => {
			const response = await fetch(path, {
				headers: { Range: range },
				redirect: "manual",
			});
			return {
				status: response.status,
				contentType: response.headers.get("content-type"),
				contentRange: response.headers.get("content-range"),
				contentDisposition: response.headers.get("content-disposition"),
				location: response.headers.get("location"),
				body: await response.text(),
			};
		},
		{ path, range },
	);
	expect(response.status).toBe(expectedStatus);
	expect(response.contentType).toContain("application/json");
	expect(response.contentRange).toBeNull();
	expect(response.contentDisposition).toBeNull();
	expect(response.location).toBeNull();
	expect(JSON.parse(response.body)).toStrictEqual(expectedBody);
}
