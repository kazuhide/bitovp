import { type Browser, expect } from "@playwright/test";
import { messagesFor } from "../../apps/web/src/lib/i18n/messages";
import { liveChannelPlanSchema } from "../../packages/core/src/live/schema";
import {
	createInstalledJourneyAccount,
	type InstalledJourneyFixture,
	journeyControl,
	openInstalledJourney,
} from "./installed-journey";
import { nonpaidLivePlan } from "./nonpaid-submit";

const TITLE = "Installed Live RTMP to HLS";
const BUCKET = "installed-live-output";
const PREFIX = "installed-live";
const en = messagesFor("en");

type ProviderState = {
	encodingId: string;
	status: "CREATED" | "RUNNING" | "FINISHED";
	starts: number;
	stops: number;
	heartbeats: number;
	terminalReads: number;
	outputReady: boolean;
	manifestPath: string;
	rejectedCalls: string[];
};

function installedLivePlan(accountId: string, credentialId: string) {
	const { liveInput, bitmovin, ingest, renditions, muxings } = nonpaidLivePlan(
		accountId,
		credentialId,
	);
	const video = renditions.find((row) => row.codec === "H264");
	const audio = renditions.find((row) => row.codec === "AAC");
	const audioMuxing = muxings.find((row) => row.streamKey === audio?.key);
	if (!video || !audio || !audioMuxing)
		throw new Error("Expected fixture video and audio tracks");
	return liveChannelPlanSchema.parse({
		name: TITLE,
		planVersion: 1,
		bitmovin,
		liveInput,
		ingest,
		outputs: [
			{
				key: "origin",
				kind: "GENERIC_S3",
				credentialId,
				bucket: BUCKET,
				name: "Journey fixture storage",
			},
		],
		renditions: [
			{ ...video, height: 90, bitrate: 300_000, hlsVariantUri: "source.m3u8" },
			audio,
		],
		muxings: [
			{
				key: video.key,
				kind: "TS",
				streamKey: video.key,
				segmentLength: 1,
				destination: {
					outputKey: "origin",
					path: `${PREFIX}/video`,
					acl: "PRIVATE",
				},
			},
			{
				...audioMuxing,
				segmentLength: 6,
				destination: {
					outputKey: "origin",
					path: `${PREFIX}/audio/128000`,
					acl: "PRIVATE",
				},
			},
		],
		liveManifests: [
			{
				key: "hls",
				kind: "HLS",
				manifestName: "stream.m3u8",
				name: "Journey stream",
				destination: { outputKey: "origin", path: PREFIX, acl: "PRIVATE" },
				liveEdgeOffset: 0,
				timeshift: 90,
			},
		],
		start: { streamKey: "installedFixture", encodingOption: "CUSTOM" },
	});
}

/** A real app and Worker, with an owned RTMP/HLS provider and storage substitute. */
export async function verifyInstalledLiveJourney(
	browser: Browser,
	fixture: InstalledJourneyFixture,
) {
	const { context, page, outside } = await openInstalledJourney(
		browser,
		fixture,
	);
	try {
		const accountId = await createInstalledJourneyAccount(
			context,
			fixture,
			"live",
		);
		const add = await context.request.post("/api/credentials", {
			headers: { origin: fixture.baseURL },
			maxRedirects: 0,
			data: {
				label: "Installed Live output",
				provider: "GENERIC_S3",
				config: {
					host: "journey-provider.internal",
					port: 3300,
					ssl: false,
					accessStyle: "PATH",
					signingRegion: "us-east-1",
					publicBaseUrls: { [BUCKET]: `${fixture.mediaURL}/live` },
				},
				secret: {
					accessKeyId: "installedlive",
					secretAccessKey: "fixture-only",
				},
			},
		});
		expect(add.status()).toBe(201);
		const { id: credentialId } = await add.json();
		const plan = installedLivePlan(accountId, credentialId);
		await page.goto("/live/new");
		await page.getByRole("button", { name: /Import plan JSON/ }).click();
		await page
			.getByRole("textbox", { name: "Live channel plan JSON", exact: true })
			.fill(JSON.stringify(plan));
		await page.getByRole("button", { name: "Load plan", exact: true }).click();
		await expect(page.locator("#lw-name")).toHaveValue(TITLE);
		await page.getByRole("button", { name: "8. Review", exact: true }).click();
		const submission = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/live-channels" &&
				response.request().method() === "POST",
		);
		await page
			.getByRole("button", { name: "Create live channel", exact: true })
			.click();
		const created = await submission;
		expect(created.status()).toBe(201);
		const { id } = await created.json();
		expect(id).toMatch(/^[a-f0-9-]{36}$/);
		const detail = `/live/${id}`;
		await expect(page).toHaveURL(`${fixture.baseURL}${detail}`);
		const readback = async () => {
			const response = await context.request.get(`/api/live-channels/${id}`, {
				maxRedirects: 0,
			});
			return response.ok()
				? response.json()
				: { httpStatus: response.status() };
		};
		const preview = page.getByRole("region", {
			name: en.playback.previewTitle,
			exact: true,
		});
		const video = preview.locator("video");
		await expect.poll(readback, { timeout: 42_000 }).toMatchObject({
			status: "RUNNING",
			currentRun: {
				status: "RUNNING",
				providerStatus: "RUNNING",
				lastHeartbeat: {
					raw: { ingest: { status: "WAITING_FOR_FIRST_CONNECT" } },
				},
			},
		});
		const waiting = journeyControl<ProviderState>(fixture, "live", "state");
		expect(waiting).toMatchObject({
			starts: 1,
			stops: 0,
			outputReady: false,
			rejectedCalls: [],
		});
		expect(waiting.heartbeats).toBeGreaterThan(0);
		const url = new URL(waiting.manifestPath, fixture.mediaURL);
		expect(url.origin).toBe(fixture.mediaURL);
		const running = await readback();
		const runId: string = running.currentRun.id;
		expect(runId).toMatch(/^[a-f0-9-]{36}$/);
		expect(running).toMatchObject({
			currentRun: { bitmovinEncodingId: waiting.encodingId },
			playbackLinks: [{ kind: "HLS", url: url.href }],
		});
		expect(running.playbackLinks[0].reason).toBeUndefined();
		const unavailable = await context.request.get(url.href, {
			maxRedirects: 0,
		});
		expect(unavailable.status()).toBe(404);
		await expect(
			preview.getByText(en.playback.previewWaitingForOutput),
		).toBeVisible();
		await expect(video).toHaveCount(0);

		const published = journeyControl<ProviderState>(fixture, "live", "publish");
		expect(published).toMatchObject({
			encodingId: waiting.encodingId,
			starts: 1,
			outputReady: true,
		});
		await expect.poll(readback, { timeout: 38_000 }).toMatchObject({
			status: "RUNNING",
			currentRun: {
				id: runId,
				lastHeartbeat: { raw: { ingest: { status: "CONNECTED" } } },
			},
		});
		await page.reload();
		await expect(
			page.getByRole("heading", { level: 1, name: TITLE, exact: true }),
		).toBeVisible();
		await expect(video).toBeVisible();
		const frame = () =>
			video.evaluate((element) => {
				const media = element as HTMLVideoElement;
				return {
					time: media.currentTime,
					frames: media.getVideoPlaybackQuality().totalVideoFrames,
					width: media.videoWidth,
					height: media.videoHeight,
					paused: media.paused,
					readyState: media.readyState,
					bufferStart: media.buffered.length ? media.buffered.start(0) : null,
					bufferEnd: media.buffered.length
						? media.buffered.end(media.buffered.length - 1)
						: null,
				};
			});
		await expect.poll(frame).toMatchObject({ width: 160, height: 90 });
		const sourceMarker = () =>
			video.evaluate((element) => {
				const canvas = document.createElement("canvas");
				canvas.width = 160;
				canvas.height = 90;
				const pixels = canvas.getContext("2d");
				if (!pixels) throw new Error("Cannot sample the decoded RTMP frame");
				pixels.drawImage(element as HTMLVideoElement, 0, 0);
				// The alternate sample has a bright rendition block at this position.
				return pixels.getImageData(13, 62, 1, 1).data[0];
			});
		await expect.poll(sourceMarker).toBeLessThan(100);
		// Autoplay can start between reading paused and sending a toggle.
		await video.evaluate((element) => (element as HTMLVideoElement).play());
		const first = await frame();
		try {
			await expect
				.poll(async () => {
					const current = await frame();
					return {
						paused: current.paused,
						advancing: current.time >= first.time + 0.5,
						decoding: current.frames >= first.frames + 8,
					};
				})
				.toEqual({ paused: false, advancing: true, decoding: true });
		} catch (error) {
			throw new Error(
				`Live playback first ${JSON.stringify(first)}, last ${JSON.stringify(await frame())}`,
				{ cause: error },
			);
		}

		await page.getByRole("button", { name: en.live.stop, exact: true }).click();
		const stop = page.getByRole("dialog", {
			name: en.live.stopChannelTitle,
			exact: true,
		});
		await stop
			.getByRole("button", { name: en.live.stopChannel, exact: true })
			.click();
		const stopped = {
			id,
			status: "STOPPED",
			error: null,
			currentRun: {
				id: runId,
				status: "STOPPED",
				bitmovinEncodingId: waiting.encodingId,
				providerStatus: "FINISHED",
			},
		};
		await expect.poll(readback, { timeout: 25_000 }).toMatchObject(stopped);
		const ended = journeyControl<ProviderState>(fixture, "live", "state");
		expect(ended).toMatchObject({
			encodingId: waiting.encodingId,
			status: "FINISHED",
			starts: 1,
			stops: 1,
			outputReady: false,
			rejectedCalls: [],
		});
		expect(ended.terminalReads).toBeGreaterThan(0);
		await page.reload();
		await expect(
			page.getByRole("button", { name: en.live.startNewRun, exact: true }),
		).toBeVisible();
		expect(await readback()).toMatchObject(stopped);
		await expect(preview).toHaveCount(0);
		expect(outside).toEqual([]);
	} finally {
		await context.close();
	}
}
