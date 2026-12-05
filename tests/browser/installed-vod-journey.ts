import { execFileSync } from "node:child_process";
import { type Browser, expect } from "@playwright/test";

import { en } from "../../apps/web/src/lib/i18n/messages/en";
import { encodingPlanSchema } from "../../packages/core/src/plan/schema";
import { QUEUE_NAMES } from "../../packages/core/src/queues";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
} from "../../packages/core/src/wizard/build-plan";
import {
	createInstalledJourneyAccount,
	type InstalledJourneyFixture,
	journeyContainer,
	journeyControl,
	openInstalledJourney,
} from "./installed-journey";
import { installedPostgres, sqlText } from "./installed-postgres";

const jobName = "Installed VOD recovery journey";
const outputBucket = "fixture-output";
const manifest = "/vod/recovery/stream.m3u8";
type ProviderState = {
	encodingId: string;
	status: string;
	starts: number;
	reads: number;
	mediaReads: number;
	published: boolean;
	manifestStarted: boolean;
	creations: string[];
	unexpected: string[];
};

function fixturePlan(accountId: string, credentialId: string) {
	return encodingPlanSchema.parse(
		buildPlan({
			...structuredClone(DEFAULT_WIZARD_STATE),
			name: jobName,
			accountId,
			inputFiles: [
				{
					key: "main",
					inputKey: "main",
					kind: "S3",
					credentialId,
					bucket: "fixture-input",
					path: "fixture.mp4",
				},
			],
			output: {
				...DEFAULT_WIZARD_STATE.output,
				credentialId,
				bucket: outputBucket,
				basePath: "recovery",
				publicRead: false,
				explicitPrivateAcl: true,
			},
			videos: [
				{
					height: 90,
					bitrate: 200_000,
					extras: { hlsVariantUri: "media.m3u8" },
					muxing: {
						kind: "TS",
						segmentLength: 1,
						segmentNaming: "segment-%number%.ts",
						path: "",
					},
				},
			],
			audios: [],
			timing: "POST_ENCODING",
		}),
	);
}

function restartDeadWorker(
	fixture: InstalledJourneyFixture,
	jobId: string,
	providerId: string,
) {
	const docker = (...args: string[]) =>
		execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
			encoding: "utf8",
			timeout: 15_000,
		}).trim();
	const worker = journeyContainer(fixture, "worker");
	const redis = journeyContainer(fixture, "redis");
	const redisCommand = (...args: string[]) =>
		docker("exec", redis, "redis-cli", "--raw", ...args);
	const namespace = `bull:${QUEUE_NAMES.orchestrator}`;
	const key = `${namespace}:${jobId}:lock`;
	const before = docker("inspect", "--format", "{{.State.StartedAt}}", worker);
	expect(Number(redisCommand("PTTL", key))).toBeGreaterThan(0);
	expect(docker("kill", "--signal", "SIGKILL", worker)).toBe(worker);
	expect(docker("inspect", "--format", "{{.State.Running}}", worker)).toBe(
		"false",
	);
	// Advance the dead process's ownership clocks, including its Redis
	// stalled-check lease. The replacement's own checker has to detect and
	// reclaim the active delivery. Neither the queue state nor the job status
	// is advanced by this fixture.
	expect(redisCommand("PEXPIRE", key, "1")).toBe("1");
	expect(["0", "1"]).toContain(
		redisCommand("PEXPIRE", `${namespace}:stalled-check`, "1"),
	);
	const sql = installedPostgres(fixture);
	expect(
		sql(`UPDATE "EncodingJob" SET "attemptClaimedAt" = now() - interval '11 minutes'
			WHERE id = ${sqlText(jobId)} AND "bitmovinEncodingId" = ${sqlText(providerId)}
			AND status = 'RUNNING' AND "attemptClaimedAt" IS NOT NULL RETURNING id;`).split(
			"\n",
		)[0],
	).toBe(jobId);
	expect(docker("start", worker)).toBe(worker);
	expect(
		docker("inspect", "--format", "{{.State.StartedAt}}", worker),
	).not.toBe(before);
}

export async function verifyInstalledVodJourney(
	browser: Browser,
	fixture: InstalledJourneyFixture,
) {
	const { context, page, outside } = await openInstalledJourney(
		browser,
		fixture,
	);
	const state = () => journeyControl<ProviderState>(fixture, "vod", "state");
	try {
		const accountId = await createInstalledJourneyAccount(
			context,
			fixture,
			"vod",
		);
		const credential = await context.request.post("/api/credentials", {
			headers: { origin: fixture.baseURL },
			maxRedirects: 0,
			data: {
				label: "Installed VOD journey output",
				provider: "AWS_S3",
				config: {
					region: "ap-northeast-1",
					publicBaseUrls: { [outputBucket]: `${fixture.mediaURL}/vod` },
				},
				secret: {
					accessKeyId: "installed-vod-fixture",
					secretAccessKey: "installed-vod-fixture",
				},
			},
		});
		expect(credential.status()).toBe(201);
		const plan = fixturePlan(accountId, (await credential.json()).id);
		await page.goto("/vod/new");
		await page.getByRole("button", { name: /Import plan JSON/ }).click();
		await page
			.getByRole("textbox", { name: /Import plan JSON/ })
			.fill(JSON.stringify(plan));
		await page.getByRole("button", { name: /Validate.*load/i }).click();
		await expect(page.locator("#wz-name")).toHaveValue(jobName);
		await page
			.getByRole("navigation", { name: /wizard steps/i })
			.getByRole("button", { name: /^8\. Review$/ })
			.click();
		const created = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/encoding-jobs" &&
				response.request().method() === "POST",
		);
		await page
			.getByRole("button", { name: "Start encoding", exact: true })
			.click();
		const submission = await created;
		expect(submission.status()).toBe(201);
		const { id } = await submission.json();
		expect(id).toMatch(/^[a-f0-9-]{36}$/);
		const route = `/vod/jobs/${id}`;
		await expect(page).toHaveURL(fixture.baseURL + route);
		const readJob = async () => {
			const response = await context.request.get(`/api/encoding-jobs/${id}`, {
				maxRedirects: 0,
			});
			expect(response.status()).toBe(200);
			const job = await response.json();
			expect(job.id).toBe(id);
			return job as {
				bitmovinEncodingId: string;
				status: string;
				stepLog: { kind: string; status: string; response?: unknown }[];
			};
		};
		const readStart = async () =>
			(await readJob()).stepLog.find(({ kind }) => kind === "START_ENCODING");

		await expect.poll(() => state().starts, { timeout: 30_000 }).toBe(1);
		const accepted = state();
		expect(accepted).toMatchObject({ status: "RUNNING", unexpected: [] });
		expect(await readJob()).toMatchObject({
			status: "RUNNING",
			bitmovinEncodingId: accepted.encodingId,
		});
		expect(await readStart()).toMatchObject({ status: "RUNNING" });
		expect((await readStart())?.response).toBeUndefined();
		await expect(
			page
				.locator("header")
				.filter({
					has: page.getByRole("heading", {
						name: jobName,
						level: 1,
						exact: true,
					}),
				})
				.getByText("RUNNING", { exact: true }),
		).toBeVisible();
		await expect(page.locator("video")).toHaveCount(0);
		restartDeadWorker(fixture, id, accepted.encodingId);
		await expect.poll(readStart, { timeout: 55_000 }).toMatchObject({
			status: "DONE",
			response: { started: true, resumed: true, status: "RUNNING" },
		});
		expect(await readJob()).toMatchObject({
			status: "RUNNING",
			bitmovinEncodingId: accepted.encodingId,
		});
		expect(state()).toMatchObject({
			starts: 1,
			creations: accepted.creations,
			unexpected: [],
		});

		journeyControl(fixture, "vod", "finish");
		await expect
			.poll(async () => (await readJob()).status, { timeout: 35_000 })
			.toBe("FINISHED");
		const manifestURL = fixture.mediaURL + manifest;
		const missing = page.waitForResponse(
			(response) => response.url() === manifestURL && response.status() === 404,
		);
		await page.reload();
		await missing;
		expect(state()).toMatchObject({
			starts: 1,
			published: false,
			manifestStarted: true,
		});
		expect(state().mediaReads).toBeGreaterThan(0);

		const retry = page.getByRole("button", { name: en.playback.retry });
		await expect(retry).toBeVisible();
		journeyControl(fixture, "vod", "publish");
		const available = page.waitForResponse(
			(response) => response.url() === manifestURL && response.status() === 200,
		);
		await retry.click();
		await available;
		const video = page.locator("video");
		await expect
			.poll(() =>
				video.evaluate((element) => {
					const media = element as HTMLVideoElement;
					return media.videoWidth === 160 && media.currentTime > 0.2;
				}),
			)
			.toBe(true);

		await page.goto("/vod/jobs");
		await page.getByRole("link", { name: jobName, exact: true }).click();
		await expect(page).toHaveURL(fixture.baseURL + route);
		expect(await readJob()).toMatchObject({
			status: "FINISHED",
			bitmovinEncodingId: accepted.encodingId,
		});
		await expect
			.poll(() =>
				video.evaluate((element) => {
					const media = element as HTMLVideoElement;
					return {
						width: media.videoWidth,
						decoded: media.getVideoPlaybackQuality().totalVideoFrames > 0,
					};
				}),
			)
			.toEqual({
				width: 160,
				decoded: true,
			});
		expect(state()).toMatchObject({
			encodingId: accepted.encodingId,
			starts: 1,
			status: "FINISHED",
			published: true,
			unexpected: [],
		});
		expect(state().creations.slice(0, accepted.creations.length)).toEqual(
			accepted.creations,
		);
		expect(outside).toEqual([]);
	} finally {
		await context.close();
	}
}
