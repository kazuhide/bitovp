import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
	atomic,
	DEV_SMOKE_SNAP_SCOPE_FILE,
	inspectPublication,
	isDevSmokeSnapScope,
} from "./dev-main.mjs";

const origin = "http://127.0.0.1:3185";
const vodName = "Dev smoke VOD";
const liveName = "Dev smoke Live";
// Cached against the dev-only fixture namespace and retained across dev upgrades.
const expiresAt = new Date("2099-01-01T00:00:00Z");
const slotPattern = /^([a-f0-9]{40})-([a-f0-9]{10})$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const referenceMedia = () =>
	readFileSync(
		new URL(
			"../tests/browser/fixtures/safari-qc-frame-marker.mp4",
			import.meta.url,
		),
	);
let phase = "installation";

function privateText(path) {
	const stat = lstatSync(path);
	assert(
		stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077),
	);
	assert(realpathSync(path) === path && stat.size <= 32 * 1024);
	return readFileSync(path, "utf8");
}

export function devSmokeDatabaseUrl(value, slot) {
	const match = slotPattern.exec(slot);
	const url = URL.parse(value ?? "");
	assert(match && url, "Invalid dev smoke database identity");
	assert(
		url.protocol === "postgresql:" &&
			url.host === "127.0.0.1:15485" &&
			url.username === "bitovp_dev_admin" &&
			url.pathname === `/dev_${match[1].slice(0, 16)}_${match[2]}` &&
			Boolean(url.password) &&
			!url.search &&
			!url.hash,
		"Dev smoke database must be the selected private dev database",
	);
	return url.href;
}

const idKeys = [
	"org",
	"user",
	"vod",
	"live",
	"credential",
	"probe",
	"preview",
	"file",
];
function fixtureConfig(path, configure) {
	if (configure && !existsSync(path)) {
		const ids = Object.fromEntries(idKeys.map((key) => [key, randomUUID()]));
		const generated = {
			...ids,
			password: randomBytes(36).toString("base64url"),
		};
		atomic(path, JSON.stringify(generated));
	}
	const config = JSON.parse(privateText(path));
	assert(idKeys.every((key) => uuid.test(config[key] ?? "")));
	assert(new Set(idKeys.map((key) => config[key])).size === idKeys.length);
	assert(/^[a-zA-Z0-9_-]{48}$/.test(config.password ?? ""));
	return { ...config, email: `dev-smoke-${config.user}@example.invalid` };
}

async function configureFixture({ config: f, base, slot, directory }) {
	phase = "fixture";
	const { PrismaClient } = await import(
		"../packages/db/generated/client/index.js"
	);
	const { hashPassword } = await import("../apps/web/src/lib/auth/password.ts");
	const url = devSmokeDatabaseUrl(
		parseEnv(privateText(join(directory, "migrate.env"))).DATABASE_URL,
		slot,
	);
	const db = new PrismaClient({ datasources: { db: { url } } });
	try {
		assert(
			await db.user.count({ where: { active: true, platformOwner: true } }),
		);
		const media = referenceMedia();
		const digest = sha256(media);
		const mediaDir = join(base, "vod-previews", f.org, f.preview, f.file);
		mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
		assert.equal(realpathSync(mediaDir), mediaDir);
		const artifactPath = join(mediaDir, "preview.mp4");
		if (!existsSync(artifactPath))
			writeFileSync(artifactPath, media, {
				flag: "wx",
				mode: 0o600,
				flush: true,
			});
		assert.equal(realpathSync(artifactPath), artifactPath);
		assert.equal(sha256(readFileSync(artifactPath)), digest);
		await db.$transaction(async (tx) => {
			const existing = await tx.user.findUnique({
				where: { id: f.user },
				include: { memberships: true },
			});
			if (existing) {
				assert(
					existing.email === f.email &&
						existing.active &&
						existing.role === "OPERATOR" &&
						!existing.platformOwner,
				);
				assert(
					existing.memberships.length === 1 &&
						existing.memberships[0].organizationId === f.org &&
						existing.memberships[0].role === "OPERATOR",
				);
			}
			const slug = `dev-smoke-${f.org}`;
			await tx.organization.upsert({
				where: { id: f.org, slug },
				update: {},
				create: { id: f.org, slug, name: "Dev smoke" },
			});
			// OPERATOR is required by the existing VOD input-preview reader. The
			// account belongs only to this synthetic organization.
			if (!existing)
				await tx.user.create({
					data: {
						id: f.user,
						email: f.email,
						displayName: "Dev smoke",
						role: "OPERATOR",
						passwordHash: hashPassword(f.password),
						memberships: {
							create: { organizationId: f.org, role: "OPERATOR" },
						},
					},
				});
			const scope = { organizationId: f.org };
			// Restore missing synthetic rows without rewriting existing records.
			const ensure = (table, create) =>
				table.upsert({
					where: { organizationId_id: { ...scope, id: create.id } },
					update: {},
					create: { ...scope, ...create },
				});
			await ensure(tx.encodingJob, {
				id: f.vod,
				name: vodName,
				plan: {},
				status: "FINISHED",
				libraryCaptureSuppressed: true,
			});
			await ensure(tx.liveChannel, {
				id: f.live,
				name: liveName,
				plan: {},
				status: "STOPPED",
			});
			await ensure(tx.credential, {
				id: f.credential,
				label: "Dev smoke source",
				provider: "AWS_S3",
				encryptedSecret: "unused-local-fixture",
			});
			const owner = {
				stage: "READY",
				status: "SUCCEEDED",
				finishedAt: new Date(),
				expiresAt,
			};
			const source = {
				key: "source",
				credentialId: f.credential,
				bucket: "dev-smoke",
				objectKey: "fixture.mp4",
			};
			const probe = { kind: "PROBE", sources: [source] };
			await ensure(tx.vodInputPreviewTask, {
				...owner,
				id: f.probe,
				kind: "PROBE",
				request: probe,
				requestHash: sha256(JSON.stringify(probe)),
				result: {
					sources: [
						{
							key: source.key,
							durationMs: 3000,
							video: {
								streamIndex: 0,
								width: 160,
								height: 90,
								displayAspectRatio: { num: 16, den: 9 },
							},
							audio: null,
							identity: { size: media.length, etag: `"${digest}"` },
						},
					],
				},
			});
			const preview = {
				kind: "PREVIEW",
				probeId: f.probe,
				document: {
					schemaVersion: 1,
					id: randomUUID(),
					audioEnabled: false,
					clips: [
						{ id: randomUUID(), sourceKey: source.key, inMs: 0, outMs: 2000 },
					],
				},
				range: { startMs: 0, durationMs: 2000 },
			};
			await ensure(tx.vodInputPreviewTask, {
				...owner,
				id: f.preview,
				probeId: f.probe,
				kind: "PREVIEW",
				request: preview,
				requestHash: sha256(JSON.stringify(preview)),
				artifactPath,
				artifactToken: f.file,
				artifactSize: BigInt(media.length),
				artifactSha256: digest,
			});
		});
	} finally {
		await db.$disconnect();
	}
}

export function devSmokeAllowsRequest(url, method) {
	const target = URL.parse(url);
	return (
		target?.origin === origin &&
		(["GET", "HEAD"].includes(method) ||
			(method === "POST" && target.pathname === "/api/auth/login"))
	);
}

export async function routeDevSmokeRequest(route) {
	const request = route.request();
	if (!devSmokeAllowsRequest(request.url(), request.method()))
		return route.abort();
	// Playwright's continue follows redirect hops outside the route handler.
	// Keep the password submission and pages on the dedicated origin.
	if (request.method() !== "POST" && !request.isNavigationRequest())
		return route.continue();
	const response = await route.fetch({ maxRedirects: 0, timeout: 8_000 });
	try {
		const status = response.status();
		if (status >= 300 && status < 400) await route.abort();
		else await route.fulfill({ response });
	} finally {
		await response.dispose();
	}
}

async function checkBrowser(page, f, revision, buildId) {
	phase = "anonymous-preview";
	const media = `/api/vod/input-previews/${f.preview}/content?expectedOrganizationId=${f.org}`;
	const denied = await page.request.head(origin + media, { maxRedirects: 0 });
	assert(
		[401, 403].includes(denied.status()),
		"Anonymous media was not denied",
	);
	phase = "sign-in";
	await page.goto(`${origin}/login?next=/vod/jobs`, {
		waitUntil: "domcontentloaded",
	});
	await page.locator('input[type="email"]').fill(f.email);
	await page.locator('input[type="password"]').fill(f.password);
	const [login] = await Promise.all([
		page.waitForResponse(
			(response) =>
				response.url() === `${origin}/api/auth/login` &&
				response.request().method() === "POST",
		),
		page.locator('button[type="submit"]').click(),
	]);
	assert(login.ok(), "Dev smoke login failed");
	await page.waitForURL(`${origin}/vod/jobs`, {
		waitUntil: "domcontentloaded",
	});
	phase = "session";
	const session = await (
		await page.request.get(`${origin}/api/auth/session`, { maxRedirects: 0 })
	).json();
	assert(
		session.authenticated &&
			session.organizationId === f.org &&
			session.role === "OPERATOR",
	);
	assert(
		session.actorUserId === f.user &&
			!session.isImpersonating &&
			!session.platformOwner,
	);
	phase = "vod-list";
	await page.getByRole("link", { name: vodName, exact: true }).waitFor();
	phase = "live-list";
	assert(
		(
			await page.goto(`${origin}/live`, { waitUntil: "domcontentloaded" })
		)?.ok(),
	);
	await page.getByRole("link", { name: liveName, exact: true }).waitFor();
	phase = "preview-range";
	const reference = referenceMedia();
	const start = reference.length - 32;
	const end = reference.length - 1;
	const range = await page.request.get(origin + media, {
		headers: { Range: `bytes=${start}-${end}` },
		maxRedirects: 0,
	});
	assert.equal(range.status(), 206);
	assert.equal(range.headers()["content-type"], "video/mp4");
	assert.equal(
		range.headers()["content-range"],
		`bytes ${start}-${end}/${reference.length}`,
	);
	assert.deepEqual(await range.body(), reference.subarray(start, end + 1));
	phase = "preview-playback";
	await page.evaluate((src) => {
		const preview = document.createElement("video");
		preview.muted = true;
		preview.playsInline = true;
		preview.id = "installed-dev-smoke-preview";
		preview.src = src;
		document.body.append(preview);
		void preview.play().catch(() => {});
	}, media);
	await page.waitForFunction(() => {
		const video = document.querySelector("video#installed-dev-smoke-preview");
		return (
			video?.videoWidth === 160 &&
			video.videoHeight === 90 &&
			video.currentTime > 0.25 &&
			video.getVideoPlaybackQuality().totalVideoFrames > 0
		);
	});
	phase = "build-identity";
	const health = await (
		await page.request.get(`${origin}/api/health`, { maxRedirects: 0 })
	).json();
	assert(inspectPublication(health, revision, buildId).observedIdentity);
	return {
		status: "passed",
		session: true,
		vodList: true,
		liveList: true,
		preview: true,
	};
}

/** The Snap launcher hands off to its own scope. Record that invocation before sign-in. */
export async function recordDevSmokeBrowserScope(context, profile) {
	const session = await context.browser().newBrowserCDPSession();
	let pid;
	try {
		const { processInfo } = await session.send("SystemInfo.getProcessInfo");
		pid = processInfo.find((entry) => entry.type === "browser")?.id;
	} finally {
		await session.detach();
	}
	assert(Number.isSafeInteger(pid) && pid > 0);
	assert.equal(lstatSync(`/proc/${pid}`).uid, process.getuid());
	const group = readFileSync(`/proc/${pid}/cgroup`, "utf8").trim();
	if (group === readFileSync("/proc/self/cgroup", "utf8").trim()) return;
	assert(group.startsWith("0::/user.slice/"));
	const unit = basename(group);
	assert(isDevSmokeSnapScope(unit));
	const output = execFileSync(
		"/usr/bin/systemctl",
		["--user", "show", unit, "--property=ControlGroup,InvocationID"],
		{ encoding: "utf8", timeout: 4_000, killSignal: "SIGKILL" },
	);
	const properties = Object.fromEntries(
		output
			.trim()
			.split("\n")
			.map((line) => line.split("=")),
	);
	const receipt = { unit, invocation: properties.InvocationID };
	assert(
		properties.ControlGroup === group.slice(3) &&
			/^[a-f0-9]{32}$/.test(receipt.invocation ?? ""),
	);
	atomic(join(profile, DEV_SMOKE_SNAP_SCOPE_FILE), JSON.stringify(receipt));
}

async function runBrowser(config, revision, buildId, profile) {
	phase = "browser-launch";
	const { chromium } = await import("@playwright/test");
	const executablePath = [
		"/usr/bin/chromium",
		"/usr/bin/google-chrome",
		"/snap/bin/chromium",
	].find(existsSync);
	let context;
	try {
		context = await chromium.launchPersistentContext(profile, {
			executablePath,
			chromiumSandbox: true,
			headless: true,
			locale: "en-US",
			serviceWorkers: "block",
			timeout: 12_000,
		});
		context.setDefaultTimeout(8_000);
		context.setDefaultNavigationTimeout(8_000);
		if (process.platform === "linux") {
			phase = "browser-scope";
			await recordDevSmokeBrowserScope(context, profile);
		}
		await context.route("**/*", routeDevSmokeRequest);
		return await checkBrowser(
			context.pages()[0] ?? (await context.newPage()),
			config,
			revision,
			buildId,
		);
	} finally {
		await context?.close();
	}
}

async function main([mode, base, slot, buildId, profile]) {
	const match = slotPattern.exec(slot ?? "");
	assert(match && /^[A-Za-z0-9_-]{1,128}$/.test(buildId ?? ""));
	assert(
		base === join(homedir(), ".local/share/bitovp-dev") &&
			realpathSync(base) === base,
	);
	const directory = join(base, "releases", slot);
	assert.equal(realpathSync(join(base, "current")), directory);
	assert.equal(
		realpathSync(dirname(dirname(fileURLToPath(import.meta.url)))),
		join(directory, "source"),
	);
	assert(mode === "configure" || mode === "check");
	const config = fixtureConfig(
		join(base, "authenticated-smoke.json"),
		mode === "configure",
	);
	if (mode === "configure") {
		await configureFixture({ config, base, slot, directory });
		return { status: "configured" };
	}
	assert(
		[base, join(homedir(), "snap/chromium/common")].includes(
			dirname(profile ?? ""),
		) &&
			/^bitovp-dev-smoke-[a-zA-Z0-9]+$/.test(basename(profile)) &&
			realpathSync(profile) === profile,
	);
	const stat = lstatSync(profile);
	assert(
		stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077),
	);
	return runBrowser(config, match[1], buildId, profile);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	main(process.argv.slice(2)).then(
		(report) => console.log(JSON.stringify(report)),
		() => console.log(JSON.stringify({ status: "failed", phase })),
	);
}
