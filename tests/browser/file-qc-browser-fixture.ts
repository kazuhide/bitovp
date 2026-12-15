import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import {
	type Browser,
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	type TestInfo,
} from "@playwright/test";
import { admFixture } from "../../apps/web/src/app/qc/files/adm/fixture";
import { FEATURE_FLAGS_KEY } from "../../packages/core/src/settings/feature-flags";
import { verificationRequestSha256 } from "../../packages/core/src/verify/resource-intent";
import {
	installedFileQcInput,
	installedFileQcObject,
} from "../../scripts/installed-gui-media.mjs";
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
const RECIPE = { kind: "REMUX_TIMECODE", timecode: "01:00:00:00" };
const FILE_QC_JOBS = "/api/file-qc/jobs";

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
  const intake = fs.readFileSync("/fixture-media/beta.mp4");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  execFileSync("/usr/bin/ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-n",
    "-filter_threads", "1", "-i", input, "-frames:v", "1", "-vf", "scale=160:-2", "-c:v", "mjpeg", "-threads", "1",
    "-update", "1", jpeg], { timeout: 10_000 });
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  console.log(JSON.stringify({ sha256: sha256(original), bytes: original.length,
    intakeSha256: sha256(intake), intakeBytes: intake.length,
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

async function expectComparisonFrame(
	panel: Locator,
	frame: number,
	timeMs: number,
) {
	// Read the numbered blocks in the paused picture. The lower marker is
	// unique to beta, so a repeated or reversed source cannot pass on time alone.
	const check = (label: string, beta: boolean) =>
		expect
			.poll(() =>
				panel
					.getByLabel(label, { exact: true })
					.evaluate((video: HTMLVideoElement) => {
						if (!video.paused || video.seeking || video.readyState < 2)
							return null;
						const context = document.createElement("canvas").getContext("2d", {
							willReadFrequently: true,
						});
						if (!context) throw new Error("Missing canvas for frame markers");
						context.drawImage(video, 0, 0);
						const red = (x: number, y: number) =>
							context.getImageData(x, y, 1, 1).data[0] ?? 0;
						let decoded = 0;
						for (let bit = 0; bit < 7; bit++) {
							const sample = red(13 + 22 * bit, 23);
							if (sample > 190) decoded |= 1 << bit;
							else if (sample >= 64) return null;
						}
						return {
							frame: decoded,
							timeMs: Math.round(video.currentTime * 1000),
							beta: red(13, 62) > 190,
						};
					}),
			)
			.toEqual({ frame, timeMs, beta });
	await Promise.all([check("Input video", true), check("Output video", false)]);
}

async function verifyVideoComparison(
	page: Page,
	previewPath: string,
	orgId: string,
	intakeId: string,
) {
	const open = page.getByRole("button", { name: "Compare video", exact: true });
	const panel = page.getByRole("region", { name: "Video comparison" });
	const next = panel.getByRole("button", { name: "Next frame" });
	const responseFor = (side: "input" | "output" | null) =>
		page.waitForResponse((response) => {
			const url = new URL(response.url());
			return (
				url.pathname === previewPath &&
				url.searchParams.get("expectedOrganizationId") === orgId &&
				url.searchParams.get("compare") === intakeId &&
				url.searchParams.get("side") === side &&
				url.searchParams.has("grant") === (side !== null) &&
				response.request().method() === "GET"
			);
		});
	const [descriptor, input, output] = await Promise.all([
		responseFor(null),
		responseFor("input"),
		responseFor("output"),
		open.click(),
		expect(next).toBeEnabled(),
	]);
	expect(descriptor.status()).toBe(200);
	const { inputGrant, outputGrant, range, frameGrid } = await descriptor.json();
	expect(range).toEqual({ startSeconds: 0, endSeconds: 3 });
	expect(frameGrid).toEqual({ num: 1, den: 30, count: 90 });
	expect(inputGrant === outputGrant).toBe(false);
	for (const [transfer, grant] of [
		[input, inputGrant],
		[output, outputGrant],
	] as const) {
		expect(transfer.status()).toBe(206);
		expect(transfer.headers()["content-type"]).toBe("video/mp4");
		expect(transfer.headers()["cache-control"]).toBe("private, no-store");
		expect(new URL(transfer.url()).searchParams.get("grant") === grant).toBe(
			true,
		);
	}
	const videos = panel.locator("video");
	await expect(videos).toHaveCount(2);
	await expectComparisonFrame(panel, 15, PREVIEW.startSeconds * 1000);
	const scopes = panel.getByRole("region", { name: "Video scopes" });
	const inspectFrames = scopes.getByRole("button", {
		name: "Video scopes",
		exact: true,
	});
	await inspectFrames.click();
	for (const name of ["Luma waveform", "RGB histogram", "A/B difference"]) {
		await expect(scopes.getByRole("img", { name, exact: true })).toBeVisible();
	}
	await inspectFrames.click();
	await next.click();
	await expectComparisonFrame(panel, 16, 550);
	const wipe = panel.getByRole("slider", { name: "Wipe position" });
	await wipe.press("End");
	await expect(wipe).toHaveValue("100");
	const sideBySide = panel.getByRole("button", { name: "Side by side" });
	await sideBySide.click();
	await expect(sideBySide).toHaveAttribute("aria-pressed", "true");
	await panel.getByRole("slider", { name: "Comparison position" }).fill("1550");
	await expectComparisonFrame(panel, 46, 1550);
	const playhead = page.getByRole("slider", { name: "Timeline position" });
	await expect(playhead).toHaveValue("1550");
	await page.getByRole("button", { name: "Show visual evidence" }).click();
	await page
		.getByRole("region", { name: "Visual evidence" })
		.getByRole("button", { name: /^Compare COLOR_PRIMARIES / })
		.click();
	await expectComparisonFrame(panel, 46, 1550);
	await expect(playhead).toHaveValue("1550");
	await expect(sideBySide).toHaveAttribute("aria-pressed", "true");
	await page.getByRole("button", { name: "Hide visual evidence" }).click();
	await panel.getByRole("button", { name: "Play", exact: true }).click();
	await expect
		.poll(() =>
			videos.evaluateAll(
				(elements) =>
					elements.filter(
						(video) =>
							video instanceof HTMLVideoElement && video.currentTime > 1.7,
					).length,
			),
		)
		.toBe(2);
	await panel.getByRole("button", { name: "Finding start" }).click();
	await expectComparisonFrame(panel, 15, PREVIEW.startSeconds * 1000);
	const close = page.getByRole("button", {
		name: "Close comparison",
		exact: true,
	});
	await expect(close).toHaveCount(1);
	await close.click();
	await expect(panel).toHaveCount(0);
	await expect(open).toBeFocused();
	return [new URL(input.url()), new URL(output.url())];
}

async function verifyAdmReferences(page: Page) {
	const name = "ADM BWF inspection";
	await page.getByRole("button", { name, exact: true }).click();
	const inspector = page.getByRole("region", { name, exact: true });
	const input = inspector.locator('input[type="file"]');
	const stereo = admFixture({ container: "BW64" });
	await input.setInputFiles({
		name: "stereo.bw64",
		mimeType: "audio/wav",
		buffer: Buffer.from(stereo),
	});
	await expect(
		inspector.getByText("Track references match", { exact: true }),
	).toBeVisible();
	const waveforms = inspector.getByRole("region", { name: "PCM waveforms" });
	await expect(waveforms.getByRole("listitem")).toHaveCount(0);
	await waveforms.getByRole("button", { name: "Show PCM waveforms" }).click();
	await expect(waveforms.getByText("Digital silence")).toHaveCount(2);
	await expect(waveforms.getByText("32 sample frames")).toBeVisible();
	await expect(waveforms.getByRole("radio")).toHaveCount(2);
	await expect(waveforms.getByText("All samples are zero")).toBeVisible();
	await expect(
		waveforms.getByRole("button", { name: /Highest peak/ }),
	).toHaveCount(0);
	// Opposite signs, identical magnitudes. The first peak in CH 02 is negative.
	const dataBytes = 1400 * 6;
	const transient = admFixture({ container: "BW64", dataBytes });
	const start = transient.length - dataBytes;
	transient.set([0, 0, 192], start + 6 * 700 + 3);
	transient.set([0, 0, 64], start + 6 * 1100 + 3);
	await input.setInputFiles({
		name: "levels.bw64",
		mimeType: "audio/wav",
		buffer: Buffer.from(transient),
	});
	await waveforms.getByRole("button", { name: "Show PCM waveforms" }).click();
	await waveforms.getByRole("button", { name: /Highest peak.*CH 02/ }).click();
	const second = waveforms.getByRole("radio", { name: /CH 02.*-6.0 dBFS/ });
	await expect(second).toBeChecked();
	await expect(waveforms.getByText("PCM −4194304")).toBeVisible();
	await expect(waveforms.getByText("First peak at sample 700")).toBeVisible();
	// With two frames per column, peak 700 occupies column 350 of 700, descending from the center
	// to 75% of the plot. A marker painted over it would hide the impulse.
	const plot = waveforms.locator('li[aria-current="true"] svg');
	await plot.scrollIntoViewIfNeeded();
	expect(
		await plot.evaluate((svg) => {
			const bounds = svg.getBoundingClientRect();
			return document.elementFromPoint(
				bounds.left + (bounds.width * 350.5) / 700,
				bounds.top + bounds.height * 0.7,
			)?.tagName;
		}),
	).toBe("path");
	await second.press("ArrowLeft");
	await expect(
		waveforms.getByRole("radio", { name: /CH 01.*Digital silence/ }),
	).toBeChecked();
	await expect(waveforms.getByText("All samples are zero")).toBeVisible();
	await expect(waveforms.getByText(/First peak at sample/)).toHaveCount(0);
	const artifact = await download(
		page,
		inspector.getByRole("button", { name: "Save track references as JSON" }),
		".json",
	);
	const report = JSON.parse(artifact.toString());
	expect(report).toMatchObject({
		scope: "ADM_TRACK_REFERENCES",
		status: "matched",
		container: "BW64",
		channels: 2,
		tracks: [{ uid: "ATU_00000001" }, { uid: "ATU_00000002" }],
	});
	expect(report.bytesRead).toBeLessThan(stereo.length);
	expect(report).not.toHaveProperty("pcm");
	expect(report).not.toHaveProperty("peaks");
	expect(report).not.toHaveProperty("file");
	await input.setInputFiles({
		name: "conflicting.wav",
		mimeType: "audio/wav",
		buffer: Buffer.from(
			admFixture({
				xml: (xml) => xml.replace("AT_00010002_01", "AT_00010003_01"),
			}),
		),
	});
	await expect(
		inspector.getByText("Inconsistent track references", { exact: true }),
	).toBeVisible();
	await expect(
		waveforms.getByRole("button", { name: "Show PCM waveforms" }),
	).toHaveAttribute("aria-expanded", "false");
	await inspector.getByRole("checkbox", { name: "Unverified only" }).check();
	await expect(
		inspector.getByRole("cell", { name: "ATU_00000001" }),
	).toHaveCount(0);
	await expect(
		inspector.getByRole("cell", { name: "ATU_00000002" }),
	).toBeVisible();
	await inspector.getByRole("button", { name: "Clear file" }).click();
	await expect(inspector.getByRole("table")).toHaveCount(0);
}

async function verifyRemediationViewer(
	browser: Browser,
	options: {
		baseURL: string;
		organizationId: string;
		userId: string;
		email: string;
		password: string;
		sourceId: string;
		remediationPath: string;
		verificationId: string;
		verificationKey: string;
		unexpected: string[];
	},
) {
	const { baseURL, unexpected } = options;
	const viewer = await browser.newContext({
		baseURL,
		locale: "en-US",
		serviceWorkers: "block",
	});
	try {
		await viewer.addCookies([
			{ name: "ovp-locale", value: "en", url: baseURL },
		]);
		await viewer.route("**/*", async (route) => {
			const request = route.request();
			if (
				new URL(request.url()).origin === baseURL &&
				["GET", "HEAD"].includes(request.method())
			)
				return route.continue();
			unexpected.push("Unexpected browser request in File QC viewer session");
			return route.abort();
		});
		const headers = { origin: baseURL };
		const login = await viewer.request.post("/api/auth/login", {
			headers,
			maxRedirects: 0,
			data: { email: options.email, password: options.password },
		});
		expect(login.status()).toBe(200);
		const page = await viewer.newPage();
		page.on("pageerror", () =>
			unexpected.push("Installed File QC viewer page error"),
		);
		const [session] = await Promise.all([
			page.waitForResponse(
				(response) => new URL(response.url()).pathname === "/api/auth/session",
			),
			page.goto(`/qc/files/${options.sourceId}`, {
				waitUntil: "domcontentloaded",
			}),
		]);
		expect(session.status()).toBe(200);
		expect(await session.json()).toMatchObject({
			actorUserId: options.userId,
			organizationId: options.organizationId,
			role: "VIEWER",
			platformOwner: false,
		});
		const verification = page.getByRole("link", {
			name: "Open verification QC",
		});
		await expect(verification).toHaveAttribute(
			"href",
			`/qc/files/${options.verificationId}`,
		);
		await expect(
			page.getByRole("button", { name: "Run remediation" }),
		).toHaveCount(0);
		const refused = await viewer.request.post(options.remediationPath, {
			headers,
			maxRedirects: 0,
			data: { recipe: RECIPE, requestId: randomUUID() },
		});
		expect(refused.status()).toBe(403);
		await verification.click();
		await expect(page).toHaveURL(
			`${baseURL}/qc/files/${options.verificationId}`,
		);
		await expect(
			page.getByRole("heading", { name: options.verificationKey, exact: true }),
		).toBeVisible();
	} finally {
		await viewer.close();
	}
}

async function verifyStructuralFileQc(
	page: Page,
	sql: ReturnType<typeof installedPostgres>,
	options: {
		baseURL: string;
		organizationId: string;
		credentialId: string;
		identity: { size: number; etag: string; versionId: string };
	},
) {
	const { baseURL, organizationId, credentialId, identity } = options;
	const { bucket } = installedFileQcObject;
	await page.goto("/storage", { waitUntil: "domcontentloaded" });
	await page
		.getByLabel("Credential", { exact: true })
		.selectOption(credentialId);
	await page
		.getByRole("textbox", { name: "Bucket name", exact: true })
		.fill(bucket);
	await page.getByRole("button", { name: "Open", exact: true }).click();
	await page.getByRole("button", { name: `Run File QC ${NAME}` }).click();
	const scope = page.getByLabel("Inspection scope");
	await expect(scope).toHaveValue("FULL");
	await scope.selectOption({ label: "Structure only" });
	await expect(page.getByLabel("QC profile", { exact: true })).toHaveCount(0);
	const [created] = await Promise.all([
		page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === FILE_QC_JOBS &&
				response.request().method() === "POST",
		),
		page
			.getByRole("button", { name: "Inspect structure", exact: true })
			.click(),
	]);
	expect(created.status()).toBe(201);
	expect(created.request().postDataJSON()).toEqual({
		credentialId,
		bucket,
		objectKey: NAME,
		direction: "INTAKE",
		mode: "FAST_STRUCTURAL",
		requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/u),
	});
	const job = await created.json();
	expect(job).toMatchObject({
		mode: "FAST_STRUCTURAL",
		status: "PENDING",
		verdict: null,
	});
	const id: string = job.id;
	assert.match(id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
	await expect(page).toHaveURL(`${baseURL}/qc/files/${id}`);
	await expect(page.getByText("Queued", { exact: true })).toBeVisible();
	await expect(page.getByText("Structure only", { exact: true })).toBeVisible();

	// The Worker stays stopped. The native round-trip lane verifies the actual
	// probes; render a synthetic completed receipt for the admitted job here.
	const acquisition = {
		bytesTransferred: 64,
		requests: { head: 0, range: 2 },
		tools: { ffprobeVersion: "synthetic-ffprobe", mediaInfoVersion: "23.04" },
	};
	const structuralProbe = {
		tools: { ...acquisition.tools, mediaInfoAvailable: true },
		container: {
			formats: ["mov", "mp4", "m4a", "3gp", "3g2", "mj2"],
			mediaInfoFormat: "MPEG-4",
			durationMs: 3000,
			rangeFamily: "MP4",
			rangeEvidence: {
				ffprobeMajorBrand: "isom",
				mediaInfoMajorBrand: "isom",
				ffprobeCompatibleBrands: "isomiso2avc1mp41",
				mediaInfoCompatibleBrands: ["isom", "iso2", "avc1", "mp41"],
				mediaInfoProfile: "Base Media",
				legacyQuickTimePcmTag: null,
			},
		},
		video: [{ index: 0, codec: "h264" }],
		audio: [],
	};
	const provenance = {
		mode: "FAST_STRUCTURAL",
		source: {
			orgId: organizationId,
			credentialId,
			namespaceId: "s3:aws",
			bucket,
			key: NAME,
			identity,
		},
		runtime: acquisition.tools,
	};
	const completed = sql(`WITH completed AS (
UPDATE "FileQcJob" SET status = 'FINISHED', "finishedAt" = now(), "progressPct" = 100,
  "structuralProbe" = ${sqlJson(structuralProbe)}, "acquisition" = ${sqlJson(acquisition)}, provenance = ${sqlJson(provenance)}
WHERE "organizationId" = ${sqlText(organizationId)} AND id = ${sqlText(id)} AND mode = 'FAST_STRUCTURAL'
  AND status = 'PENDING' AND "sourceIdentity" = ${sqlJson(identity)} RETURNING id
) SELECT id FROM completed;`);
	expect(completed).toBe(id);

	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(page.getByText("Finished", { exact: true })).toBeVisible();
	await expect(page.getByText("Structure only", { exact: true })).toBeVisible();
	await expect(
		page.getByText("QC verdict not assessed", { exact: true }).first(),
	).toBeVisible();
	const sourceVersion = page.locator("dl > div").filter({
		has: page.getByText("Object version ID", { exact: true }),
	});
	await expect(
		sourceVersion.getByText(identity.versionId, { exact: true }),
	).toBeVisible();
	await expect(
		page.getByText("Object version digest", { exact: true }),
	).toHaveCount(0);
	await expect(page.getByText("Bytes read", { exact: true })).toBeVisible();
	await expect(page.getByText("Range requests", { exact: true })).toBeVisible();
	await expect(
		page.getByText(
			/^(?:SHA-256|Signal summary|Delivery constraints|Findings|Pass)$/u,
		),
	).toHaveCount(0);
	await expect(
		page.getByRole("link", { name: /Download (?:PDF report|notice draft)/u }),
	).toHaveCount(0);
	const receipt = JSON.parse(
		(
			await download(
				page,
				page.getByRole("link", { name: "Download JSON report" }),
				".json",
			)
		).toString(),
	);
	expect(receipt).toMatchObject({
		id,
		mode: "FAST_STRUCTURAL",
		status: "FINISHED",
		verdict: null,
		targetBytes: null,
		sourceIdentity: identity,
		acquisition,
		structuralProbe,
		provenance,
		signalSummary: null,
		findings: [],
	});
	expect(receipt).not.toHaveProperty("targetSha256");
	expect(receipt.provenance).not.toHaveProperty("target");
}

/** Real installed reports and authorized reads with manually seeded synthetic observations. */
export async function verifyFileQcBrowser(
	browser: Browser,
	fixture: InstalledDatabase & {
		baseURL: string;
		mediaContainer: string;
		email: string;
		password: string;
	},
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
	const seriesPath = `${reportPath}?series=audio&track=0`;
	const intakeId = randomUUID();
	const referencePath = `${reportPath}?series=reference`;
	const findingPath = `${reportPath}/findings/${findingId}`;
	const previewPath = `${findingPath}/preview`;
	const orgParam = "expectedOrganizationId";
	const verificationId = randomUUID();
	const viewerId = randomUUID();
	const viewerEmail = `file-qc-viewer-${viewerId}@example.test`;
	const remediationPath = `${reportPath}/remediations`;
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
	let starts = 0;
	let videoComparisonRequests = 0;
	let structuralRequestKey: string | undefined;
	const flagsKey = sqlText(FEATURE_FLAGS_KEY);
	try {
		await context.addCookies([
			{ name: "ovp-locale", value: "en", url: baseURL },
		]);
		await context.route("**/*", async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (
				url.pathname === previewPath &&
				(url.searchParams.has("compare") || url.searchParams.has("side"))
			)
				videoComparisonRequests++;
			if (url.origin === baseURL && ["GET", "HEAD"].includes(request.method()))
				return route.continue();
			if (
				url.origin === baseURL &&
				url.pathname === findingPath &&
				request.method() === "PATCH" &&
				++reviews === 1
			)
				return route.continue();
			if (
				url.origin === baseURL &&
				url.pathname === remediationPath &&
				request.method() === "POST" &&
				++starts === 1
			)
				return route.continue();
			if (
				url.origin === baseURL &&
				url.pathname === FILE_QC_JOBS &&
				request.method() === "POST" &&
				structuralRequestKey === undefined
			) {
				const payload = request.postDataJSON();
				if (
					payload?.mode === "FAST_STRUCTURAL" &&
					typeof payload.requestKey === "string"
				) {
					structuralRequestKey = payload.requestKey;
					return route.continue();
				}
			}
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
		assert.match(result.intakeSha256, /^[a-f0-9]{64}$/u);
		assert.match(result.thumbnailSha256, /^[a-f0-9]{64}$/u);
		assert(Number.isSafeInteger(result.bytes) && result.bytes > 0);
		assert(Number.isSafeInteger(result.intakeBytes) && result.intakeBytes > 0);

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
		const intakeIdentity = {
			size: result.intakeBytes,
			etag: installedFileQcInput.etag,
			versionId: installedFileQcInput.versionId,
		};
		const structuralProbe = {
			container: { formats: ["mp4"], startMs: 0, durationMs: 3000 },
			// Both frame-marker clips carry 90 frames at 30 fps in this MP4 time base.
			observedVideoTimeline: {
				clock: "FILTER_PRESENTATION",
				streamIndex: 0,
				timeBase: { num: 1, den: 15360 },
				frameCount: 90,
				firstPts: 0,
				lastPts: 45568,
				cadenceTicks: 512,
			},
			audio: [
				{
					index: 1,
					codec: "aac",
					channels: 2,
					sampleRate: 48000,
					startMs: 0,
					durationMs: 3000,
					isDolbyE: false,
					skipAudioAnalysis: false,
				},
			],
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
		const intakeTarget = {
			...target,
			key: installedFileQcInput.key,
			objectVersion: verificationRequestSha256(intakeIdentity),
			sha256: result.intakeSha256,
		};
		const loudness = [
			{
				atMs: 950,
				momentaryCentiLufs: -2410,
				shortTermCentiLufs: null,
				integratedCentiLufs: -2350,
			},
			{
				atMs: 1950,
				momentaryCentiLufs: -2270,
				shortTermCentiLufs: null,
				integratedCentiLufs: -2320,
			},
			{
				atMs: 2950,
				momentaryCentiLufs: -2290,
				shortTermCentiLufs: -2310,
				integratedCentiLufs: -2310,
			},
		];
		const phase = [
			{ atMs: 0, correlationMilli: 910 },
			{ atMs: 1000, correlationMilli: -730 },
			{ atMs: 2000, correlationMilli: 560 },
		];
		const summary = {
			completed: true,
			progress: { ended: true },
			processErrors: { count: 0 },
			durationMs: 3000,
			decodeErrors: { count: 0 },
			truncated: {
				stderrLines: 0,
				progressLines: 0,
				phaseLines: 0,
				intervals: 0,
				intervalEdges: 0,
				samples: 0,
				filterInstances: 0,
			},
			audio: [
				{
					track: { stream: 1, isDolbyE: false },
					observedEndMs: 3000,
					overall: { sampleCount: 144000 },
					openSilenceAtMs: null,
					silence: [{ startMs: 710, endMs: 810 }],
					loudnessSampleCount: loudness.length,
					phaseSampleCount: phase.length,
					loudness: { integratedCentiLufs: -2310, truePeakCentiDbTp: -190 },
				},
			],
			artifactConstraintResults: [
				{ ...artifactConstraints[0], outcome: "unmeasuredFail" },
			],
		};
		const inputLoudness = loudness.map((row, i) => ({
			...row,
			momentaryCentiLufs: row.momentaryCentiLufs - (i === 1 ? 300 : 50),
		}));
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
  "profileSnapshot", provenance, "structuralProbe", "signalSummary", "progressPct", "finishedAt", "updatedAt")
VALUES (${sqlText(orgId)}, '${intakeId}', 'INTAKE', 'FINISHED', 'PASS', '${verificationRequestSha256({ target: intakeTarget, snapshot })}',
  ${sqlText(credentialId)}, 's3:aws', ${sqlText(intakeTarget.bucket)}, ${sqlText(intakeTarget.key)}, ${sqlJson(intakeIdentity)},
  '${result.intakeSha256}', ${result.intakeBytes}, ${sqlJson({ ...snapshot, profileDigest })}, ${sqlJson({ ...provenance, target: intakeTarget })},
  ${sqlJson(structuralProbe)}, ${sqlJson(summary)}, 100, now(), now());
INSERT INTO "FileQcTimeSeries" ("organizationId", id, "qcJobId", "streamTag", metric, "intervalMs", "samplesJson")
VALUES (${sqlText(orgId)}, '${randomUUID()}', '${intakeId}', 'a0', 'LOUDNESS', 1000, ${sqlJson(inputLoudness)}),
       (${sqlText(orgId)}, '${randomUUID()}', '${intakeId}', 'a0', 'STEREO_PHASE', 1000, ${sqlJson(phase)});
INSERT INTO "FileQcJob" ("organizationId", id, direction, status, verdict, "requestHash",
  "referenceQcJobId", "credentialId", "namespaceId", bucket, "objectKey", "sourceIdentity", "targetSha256", "targetBytes",
  "qcProfileId", "qcProfileRevision", "profileSnapshot", provenance, "structuralProbe", "signalSummary",
  "findingCounts", "progressPct", "finishedAt", "updatedAt")
VALUES (${sqlText(orgId)}, '${id}', 'OUTPUT', 'FINISHED', 'FAIL', '${verificationRequestSha256({ target, snapshot })}',
  '${intakeId}', ${sqlText(credentialId)}, 's3:aws', ${sqlText(target.bucket)}, ${sqlText(NAME)}, ${sqlJson(identity)},
  '${result.sha256}', ${result.bytes}, '${profileId}', 1, ${sqlJson({ ...snapshot, profileDigest })}, ${sqlJson(provenance)},
  ${sqlJson(structuralProbe)}, ${sqlJson(summary)}, '{"ERROR":1}', 100, now(), now());
INSERT INTO "FileQcTimeSeries" ("organizationId", id, "qcJobId", "streamTag", metric, "intervalMs", "samplesJson", "samplesGzip")
VALUES (${sqlText(orgId)}, '${randomUUID()}', '${id}', 'a0', 'LOUDNESS', 1000, NULL, decode('${gzipSync(JSON.stringify(loudness)).toString("hex")}', 'hex')),
       (${sqlText(orgId)}, '${randomUUID()}', '${id}', 'a0', 'STEREO_PHASE', 1000, ${sqlJson(phase)}, NULL);
INSERT INTO "FileQcFinding" ("organizationId", id, "qcJobId", "ruleId", category, severity, "streamIndex", "startSec",
  "endSec", "timecodeStart", measured, expected, message, "evidenceThumbnailKey")
VALUES (${sqlText(orgId)}, '${findingId}', '${id}', 'COLOR_PRIMARIES', 'ARTIFACT_SPEC', 'ERROR', 0,
  ${PREVIEW.startSeconds}, ${PREVIEW.endSeconds}, '${START_TIMECODE}', '{"outcome":"unmeasuredFail"}',
  '{"required":true}', ${sqlText(FINDING)}, '${lease}/${findingId}.jpg');
INSERT INTO "User" (id, email, "displayName", "passwordHash", role, "updatedAt")
SELECT '${viewerId}', ${sqlText(viewerEmail)}, 'File QC history viewer', "passwordHash", 'VIEWER', now()
FROM "User" WHERE email = ${sqlText(fixture.email)} AND "platformOwner";
INSERT INTO "Membership" (id, "userId", "organizationId", role)
VALUES ('${randomUUID()}', '${viewerId}', ${sqlText(orgId)}, 'VIEWER');
COMMIT;`);

		const unsigned = await browser.newContext({
			baseURL,
			serviceWorkers: "block",
		});
		try {
			expect((await unsigned.request.get(seriesPath)).status()).toBe(401);
			expect((await unsigned.request.get(referencePath)).status()).toBe(401);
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
		await verifyAdmReferences(page);
		await page.getByRole("link", { name: "QC profiles", exact: true }).click();
		await expect(page.getByText(PROFILE, { exact: true })).toBeVisible();
		await page
			.getByRole("main")
			.getByRole("link", { name: "File QC", exact: true })
			.click();
		const [measurements] = await Promise.all([
			page.waitForResponse((response) => {
				const url = new URL(response.url());
				return (
					url.pathname === reportPath &&
					url.searchParams.get("series") === "audio" &&
					response.request().method() === "GET"
				);
			}),
			page.getByRole("link", { name: NAME, exact: true }).click(),
		]);
		expect(measurements.status()).toBe(200);
		expect(await measurements.json()).toEqual({
			track: 0,
			streamIndex: 1,
			durationMs: 3000,
			partial: false,
			loudness,
			phase,
		});
		await expect(page).toHaveURL(`${baseURL}/qc/files/${id}`);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(
			page.getByRole("heading", { name: NAME, exact: true }),
		).toBeVisible();
		await expect(
			page.getByText("Required measurement missing", { exact: true }),
		).toBeVisible();
		const technical = page.getByText("Technical details", { exact: true });
		const checksum = page.getByText(result.sha256, { exact: true });
		await expect(checksum).toBeHidden();
		await technical.click();
		await expect(checksum).toBeVisible();
		await technical.click();
		await expect(checksum).toBeHidden();
		const timeline = page.getByRole("region", { name: "Review timeline" });
		const slider = timeline.getByRole("slider", { name: "Timeline position" });
		await slider.press("Home");
		await expect(slider).toHaveValue("0");
		await expect(
			timeline.getByText("-24.1 LUFS", { exact: true }),
		).toBeVisible();
		await expect(timeline.getByText("0.91", { exact: true })).toBeVisible();
		await slider.press("End");
		await slider.press("ArrowLeft");
		await expect(slider).toHaveValue("2999");
		await expect(
			timeline.getByText("-22.9 LUFS", { exact: true }),
		).toBeVisible();
		await expect(timeline.getByText("0.56", { exact: true })).toBeVisible();
		const compare = timeline.getByRole("button", {
			name: "Compare with input",
		});
		await compare.click();
		await timeline
			.getByRole("button", { name: /Jump to largest change/ })
			.click();
		await expect(slider).toHaveValue("1950");
		await expect(timeline.getByText("+3.00 LU", { exact: true })).toBeVisible();
		await timeline.getByRole("button", { name: "Stereo phase" }).click();
		await expect(timeline.getByText("0.000", { exact: true })).toBeVisible();
		await compare.click();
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

		const subtitles = page.getByRole("region", { name: "External subtitles" });
		const localVtt = Buffer.from(
			"WEBVTT\n\n00:00.500 --> 00:01.000\nLocal transcript\n\n00:00.900 --> 00:03.001\nSecond cue\n",
		);
		await subtitles.locator('input[type="file"]').setInputFiles({
			name: "private.vtt",
			mimeType: "text/vtt",
			buffer: localVtt,
		});
		await subtitles.getByRole("button", { name: /Second cue/ }).click();
		await expect(slider).toHaveValue("900");
		await expect(subtitles.locator('button[aria-current="time"]')).toHaveCount(
			2,
		);
		const sync = page.getByRole("region", { name: "Audio sync" });
		const inspectSync = sync.getByRole("button", {
			name: "Audio sync",
			exact: true,
		});
		await inspectSync.click();
		await sync
			.getByRole("button", { name: "Jump to cue #1 at 00:00:00.710" })
			.click();
		await expect(slider).toHaveValue("710");
		await inspectSync.click();
		await subtitles
			.getByRole("button", { name: "Readability", exact: true })
			.click();
		await expect(subtitles.getByText("Too short · 500 ms")).toBeVisible();
		const html = (
			await download(
				page,
				page.getByRole("button", { name: "Download review summary (HTML)" }),
				".html",
			)
		).toString("utf8");
		expect(html).toContain("Local subtitle timing and readability");
		expect(html).toContain("Fast reading");
		expect(html).toContain("Overlap");
		expect(html).toContain("Past end");
		expect(html).toContain("00:00:03.001");
		expect(html).not.toMatch(/private\.vtt|Local transcript|Second cue/u);
		await subtitles.getByRole("button", { name: "Remove subtitles" }).click();
		await expect(page.getByText("Local transcript")).toHaveCount(0);

		const evidence = page.getByRole("region", {
			name: "Visual evidence",
			exact: true,
		});
		const images = evidence.locator("img");
		const show = evidence.getByRole("button", {
			name: "Show visual evidence",
			exact: true,
		});
		await expect(show).toHaveAttribute("aria-expanded", "false");
		await expect(images).toHaveCount(0);
		// The single finding covers [500, 1200) ms.
		await expect(
			evidence.getByText("00:00:00.700", { exact: true }),
		).toBeVisible();
		await show.click();
		const hide = evidence.getByRole("button", {
			name: "Hide visual evidence",
			exact: true,
		});
		await expect(hide).toHaveAttribute("aria-expanded", "true");
		await expect(images).toHaveCount(1);
		const tile = evidence.locator("button[aria-pressed]");
		await expect(tile).toHaveAttribute("aria-pressed", "true");
		await expect(tile).toContainText("00:00:00.500");
		const tileImage = tile.locator("img");
		await expect(tileImage).toHaveAttribute("src", source);
		await expect(tileImage).toBeVisible();
		await expect(thumbnail).toHaveCount(1);
		await slider.press("Home");
		await expect(slider).toHaveValue("0");
		await tile.click();
		await expect(tile).toHaveAttribute("aria-pressed", "true");
		await expect(slider).toHaveValue(String(PREVIEW.startSeconds * 1000));
		await expect(tileImage).toHaveJSProperty("naturalWidth", 160);
		await hide.click();
		await expect(show).toHaveAttribute("aria-expanded", "false");
		await expect(images).toHaveCount(0);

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
		const closePreview = page.getByRole("button", {
			name: "Close interval preview",
			exact: true,
		});
		await expect(closePreview).toHaveCount(1);
		await closePreview.click();
		await expect(interval).toHaveCount(0);
		await expect(preview).toBeFocused();
		expect(videoComparisonRequests).toBe(0);
		const comparisonLinks = await verifyVideoComparison(
			page,
			previewPath,
			orgId,
			intakeId,
		);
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

		await expect(
			page.getByRole("heading", { name: "Automatic remediation" }),
		).toBeVisible();
		const start = page.getByRole("button", {
			name: "Run remediation",
			exact: true,
		});
		await expect(start).toBeDisabled();
		await page.getByLabel("Remediation recipe").selectOption(RECIPE.kind);
		const timecode = page.getByLabel("Start timecode");
		await timecode.fill("invalid");
		await start.click();
		await expect(
			page.getByText("Check the selected recipe settings."),
		).toBeVisible();
		expect(starts).toBe(0);
		await timecode.fill(RECIPE.timecode);
		const [submitted] = await Promise.all([
			page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === remediationPath &&
					response.request().method() === "POST",
			),
			start.click(),
		]);
		expect(submitted.status()).toBe(202);
		expect(submitted.request().postDataJSON()).toEqual({
			recipe: RECIPE,
			requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
		});
		const queued = await submitted.json();
		expect(queued).toMatchObject({ status: "PENDING", outputQcJobId: null });
		assert.match(queued.id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
		const dstKey = `bitovp-file-qc-remediation/${queued.id}/output.mov`;
		await expect(page.getByText(dstKey, { exact: true })).toBeVisible();
		await expect(
			page.getByRole("button", { name: "Cancel remediation" }),
		).toBeVisible();
		expect(
			JSON.parse(
				sql(
					`SELECT recipes FROM "RemediationJob" WHERE ${owned} AND id = ${sqlText(queued.id)} AND "sourceQcJobId" = '${id}' AND "dstKey" = ${sqlText(dstKey)} AND status = 'PENDING';`,
				),
			),
		).toEqual([RECIPE]);

		// Model the completed verification result in the private fixture. The
		// installed Worker stays stopped, so neither the source nor output is read.
		const outputIdentity = {
			...identity,
			etag: '"synthetic-remediation-output"',
		};
		const outputTarget = {
			...target,
			key: dstKey,
			objectVersion: verificationRequestSha256(outputIdentity),
		};
		const outputProvenance = { ...provenance, target: outputTarget };
		sql(`BEGIN;
INSERT INTO "FileQcJob" ("organizationId", id, direction, status, verdict, "requestHash",
  "credentialId", "namespaceId", bucket, "objectKey", "sourceIdentity", "targetSha256", "targetBytes",
  "profileSnapshot", provenance, "structuralProbe", "progressPct", "finishedAt", "updatedAt")
SELECT "organizationId", '${verificationId}', 'OUTPUT', 'FINISHED', 'PASS', '${verificationRequestSha256(outputTarget)}',
  "credentialId", "namespaceId", bucket, ${sqlText(dstKey)}, ${sqlJson(outputIdentity)}, "targetSha256", "targetBytes",
  "profileSnapshot", ${sqlJson(outputProvenance)}, '{"container":{"durationMs":1000}}', 100, now(), now()
FROM "FileQcJob" WHERE ${owned} AND id = '${id}';
UPDATE "RemediationJob" SET status = 'FINISHED', "outputQcJobId" = '${verificationId}',
  "dstSha256" = '${result.sha256}', attempts = 1, "finishedAt" = now(), "updatedAt" = now()
WHERE ${owned} AND id = ${sqlText(queued.id)} AND "sourceQcJobId" = '${id}' AND status = 'PENDING';
COMMIT;`);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(
			page.getByText("Verification passed", { exact: true }),
		).toBeVisible();
		const verification = page.getByRole("link", {
			name: "Open verification QC",
		});
		await expect(verification).toHaveAttribute(
			"href",
			`/qc/files/${verificationId}`,
		);
		await verification.click();
		await expect(
			page.getByRole("heading", { name: dstKey, exact: true }),
		).toBeVisible();
		await page.goto(`/qc/files/${id}`, { waitUntil: "domcontentloaded" });
		await expect(
			page.getByRole("heading", { name: NAME, exact: true }),
		).toBeVisible();

		await verifyRemediationViewer(browser, {
			baseURL,
			organizationId: orgId,
			userId: viewerId,
			email: viewerEmail,
			password: fixture.password,
			sourceId: id,
			remediationPath,
			verificationId,
			verificationKey: dstKey,
			unexpected,
		});
		const history = await context.request.get(remediationPath, {
			maxRedirects: 0,
		});
		expect(history.status()).toBe(200);
		expect(await history.json()).toMatchObject({
			jobs: [
				{ id: queued.id, status: "FINISHED", outputQcJobId: verificationId },
			],
		});

		await context.addCookies([
			{ name: "ovp-locale", value: "ja", url: baseURL },
		]);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expect(
			page.getByText("必須項目が未測定", { exact: true }),
		).toBeVisible();
		const japanese = await download(
			page,
			page.getByRole("link", { name: "確認依頼の下書きをダウンロード" }),
			".txt",
		);
		expect(japanese.toString()).toContain(
			`件名　納品ファイルの QC 結果（${NAME}）`,
		);
		expect(japanese.toString()).toContain(START_TIMECODE);
		const reviewStatus = page.getByRole("combobox", {
			name: "確認状況",
			exact: true,
		});
		await reviewStatus.selectOption("WAIVED");
		const save = page.getByRole("button", { name: "保存", exact: true });
		await expect(save).toBeDisabled();
		await page.getByLabel("判断の理由").fill(NOTE);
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
		await expect(reviewStatus).toHaveValue("WAIVED");
		await expect(page.getByText("Failure", { exact: true })).toBeVisible();
		await expect
			.poll(() =>
				page
					.getByRole("img", { name: "指摘箇所の画像" })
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
		await context.addCookies([
			{ name: "ovp-locale", value: "en", url: baseURL },
		]);
		await verifyStructuralFileQc(page, sql, {
			baseURL,
			organizationId: orgId,
			credentialId,
			identity,
		});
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
		for (const [expectedOrg, status] of [
			[orgId, 409],
			[otherOrgId, 404],
		] as const) {
			const series = await context.request.get(seriesPath, {
				headers: {
					"sec-fetch-site": "same-origin",
					"x-bitovp-expected-org": expectedOrg,
				},
			});
			expect(series.status()).toBe(status);
			const inputSeries = await context.request.get(referencePath, {
				headers: {
					"sec-fetch-site": "same-origin",
					"x-bitovp-expected-org": expectedOrg,
				},
			});
			expect(inputSeries.status()).toBe(status);
		}
		const originalReport = `${reportPath}/report?format=json&${orgParam}=${orgId}`;
		for (const link of [
			savedPreview,
			...comparisonLinks,
			new URL(originalReport, baseURL),
			new URL(source, baseURL),
		]) {
			expect((await context.request.get(link.toString())).status()).toBe(409);
			link.searchParams.set(orgParam, otherOrgId);
			expect((await context.request.get(link.toString())).status()).toBe(404);
		}
		expect(unexpected).toEqual([]);
		expect(reviews).toBe(1);
		expect(starts).toBe(1);
		info.annotations.push({
			type: "evidence-scope",
			description:
				"Installed File QC keyboard review of synthetic audio measurements, linked input deltas, local PCM windows and ADM BWF reference checks, version-bound playback, decoded input/output frame markers, exports, audited waiver, remediation admission, verification link, viewer access and organization isolation. Storage admits an opt-in structure inspection and displays its synthetic receipt with the Worker stopped.",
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
					const structuralTrigger = structuralRequestKey
						? ` OR (mode = 'FAST_STRUCTURAL' AND "triggerKey" = ${sqlText(`manual:${structuralRequestKey}`)})`
						: "";
					sql(`BEGIN;
DELETE FROM "AuditLog" WHERE ${owned} AND path IN (${sqlText(findingPath)}, ${sqlText(remediationPath)});
DELETE FROM "RemediationJob" WHERE ${owned} AND "sourceQcJobId" = '${id}';
DELETE FROM "FileQcJob" WHERE ${owned} AND (id IN ('${id}', '${verificationId}', '${intakeId}')${structuralTrigger});
DELETE FROM "QcProfile" WHERE ${owned} AND id = '${profileId}';
DELETE FROM "AccessEvent" WHERE "organizationId" = '${otherOrgId}';
DELETE FROM "AppSetting" WHERE "organizationId" = '${otherOrgId}';
DELETE FROM "Membership" WHERE "organizationId" = '${otherOrgId}';
DELETE FROM "Organization" WHERE id = '${otherOrgId}';
DELETE FROM "AccessEvent" WHERE ${owned} AND "userId" = '${viewerId}';
DELETE FROM "Membership" WHERE ${owned} AND "userId" = '${viewerId}';
DELETE FROM "User" WHERE id = '${viewerId}';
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
