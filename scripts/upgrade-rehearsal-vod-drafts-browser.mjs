import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import {
	assertVodDraftSlots,
	assertVodPlanPreview,
} from "./vod-draft-browser-pbt.mjs";

const bucket = "upgrade-fixture-media";
const sourcePath = "sources/original.mp4";
const slots = {
	streaming: {
		name: "Preserved streaming VOD",
		folder: "upgrade/streaming",
		bitrate: 2_530_000,
		audioBitrate: 104_000,
		videoField: "#wz-v-0-bitrate",
		audioField: "#wz-a-0-bitrate",
		step: 2,
	},
	file: {
		name: "Preserved file VOD",
		folder: "upgrade/files",
		bitrate: 5_740_000,
		audioBitrate: 144_000,
		videoField: "#wz-file-0-bitrate",
		audioField: "#wz-file-0-audio-bitrate",
		kind: "MP4",
		filename: "original-edit.mp4",
		step: 3,
	},
};

export function assertUntouchedVodDrafts(before, after) {
	for (const flow of Object.keys(slots)) {
		assert(
			typeof before[flow] === "string" && before[flow].length > 0,
			`Missing v1.3.6 ${flow} draft`,
		);
		assert(
			after[flow] === before[flow],
			`The candidate changed the saved ${flow} draft before restore`,
		);
	}
	assert(before.streaming !== before.file, "Both flows held the same draft");
}

export async function protectBrowser(context, origin) {
	const unexpected = new Set();
	await context.route("**/*", async (route) => {
		const url = new URL(route.request().url());
		const method = route.request().method();
		if (url.origin !== origin) {
			unexpected.add("Non-fixture browser request");
			return route.abort();
		}
		const storage =
			/^\/api\/credentials\/[\da-f-]+\/storage\/(buckets|objects)$/.exec(
				url.pathname,
			);
		if (method === "GET" && storage) {
			return route.fulfill({
				json:
					storage[1] === "buckets"
						? { buckets: [] }
						: { objects: [], prefixes: [] },
			});
		}
		if (
			(method === "POST" && url.pathname === "/api/auth/login") ||
			(method === "GET" &&
				(!url.pathname.startsWith("/api/") ||
					/^\/api\/(?:auth\/session|bitmovin-accounts|credentials|storage-presets|presets|settings\/branding|vod\/input-favorites|vmaf-compute-profiles)$/.test(
						url.pathname,
					)))
		)
			return route.continue();
		unexpected.add(`${method} ${url.pathname}`);
		return route.abort();
	});
	return () =>
		assert.equal(
			unexpected.size,
			0,
			`Unexpected browser requests: ${[...unexpected].join(", ")}`,
		);
}

async function json(response, status, label) {
	assert.equal(response.status(), status, label);
	return response.json();
}

export async function logInAndCreateCredentials(page, origin, fixture) {
	const first = "/vod/new?flow=streaming";
	await page.goto(`${origin}/login?next=${encodeURIComponent(first)}`);
	await page.locator("#email").fill(fixture.email);
	await page.locator("#password").fill(fixture.password);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await page.waitForURL(origin + first);
	const request = page.context().request;
	fixture.accountId = (
		await json(
			await request.post(`${origin}/api/bitmovin-accounts`, {
				headers: { origin },
				data: {
					label: "Synthetic upgrade account",
					apiKey: "fixture-no-provider-key",
				},
				maxRedirects: 0,
			}),
			201,
			"Old account creation",
		)
	).id;
	fixture.credentialId = (
		await json(
			await request.post(`${origin}/api/credentials`, {
				headers: { origin },
				data: {
					label: "Synthetic upgrade storage",
					provider: "AWS_S3",
					config: { region: "ap-northeast-1" },
					secret: {
						accessKeyId: "fixture-key",
						secretAccessKey: "fixture-secret",
					},
				},
				maxRedirects: 0,
			}),
			201,
			"Old storage credential creation",
		)
	).id;
	assert(
		fixture.accountId && fixture.credentialId,
		"Missing fixture credentials",
	);
}

export async function readPreservedJob(context, origin, fixture) {
	const job = await json(
		await context.request.get(`${origin}/api/encoding-jobs/${fixture.jobId}`, {
			maxRedirects: 0,
		}),
		200,
		"Authenticated persisted job readback",
	);
	assert.equal(job.id, fixture.jobId, "Preserved job ID");
	assert.equal(
		job.organizationId,
		fixture.organizationId,
		"Preserved job organization",
	);
	assert.equal(job.status, "FINISHED", "Preserved job status");
	assert.equal(
		job.finishedAt,
		fixture.jobFinishedAt,
		"Preserved job finish time",
	);
	assert.equal(
		job.bitmovinAccountId,
		fixture.accountId,
		"Preserved job Bitmovin account",
	);
	return {
		id: job.id,
		status: job.status,
		name: job.name,
		plan: job.plan,
		finishedAt: job.finishedAt,
		bitmovinAccountId: job.bitmovinAccountId,
	};
}

function wizard(page, origin, fixture) {
	const steps = page.getByRole("navigation", {
		name: "Wizard steps",
		exact: true,
	});
	const step = (number) => steps.locator(`button[data-step="${number}"]`);
	const routes = {
		streaming: `${origin}/vod/new?flow=streaming`,
		file: `${origin}/vod/new?flow=file`,
	};
	const keys = Object.fromEntries(
		Object.keys(slots).map((flow) => [
			flow,
			"bitovp.wizard-draft:" +
				JSON.stringify([
					fixture.organizationId,
					fixture.userId,
					"vod",
					flow === "file" ? "new:file" : "new",
				]),
		]),
	);
	const currentStep = steps.locator('button[aria-current="step"]');
	const restore = page.getByRole("button", { name: "Restore", exact: true });
	const readSlots = () =>
		page.evaluate(
			(draftKeys) =>
				Object.fromEntries(
					Object.entries(draftKeys).map(([flow, key]) => [
						flow,
						localStorage.getItem(key),
					]),
				),
			keys,
		);

	async function open(flow) {
		assert.equal(
			(await page.goto(routes[flow]))?.status(),
			200,
			`Open ${flow} wizard`,
		);
		assert.equal(page.url(), routes[flow], `Authenticated ${flow} wizard URL`);
		await expect(currentStep).toHaveAttribute("data-step", "0");
	}

	async function setCredential(selector) {
		await page.locator(selector).selectOption(fixture.credentialId);
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Close", exact: true })
			.click();
	}

	const shared = (flow) => ({
		name: slots[flow].name,
		accountId: fixture.accountId,
		sourcePath,
	});
	const planConfig = (flow) => ({
		...slots[flow],
		folder:
			flow === "file"
				? slots.file.folder
				: `${slots.streaming.folder}/${slots.streaming.name}`,
	});
	const assertDraft = (flow, draft) => {
		assertVodDraftSlots(
			{ [flow]: draft },
			{ [flow]: planConfig(flow) },
			shared(flow),
		);
		assert.equal(draft.step, slots[flow].step, `${flow} saved wizard step`);
		assert.equal(
			draft.value.audios[0]?.bitrate,
			slots[flow].audioBitrate,
			`${flow} saved audio bitrate`,
		);
	};

	async function verifyPlan(flow) {
		await page
			.getByTestId("vod-plan-preview")
			.getByRole("button", { name: "Plan JSON", exact: true })
			.click();
		const plan = JSON.parse(await page.getByTestId("plan-json").textContent());
		assertVodPlanPreview(plan, flow, planConfig(flow), shared(flow));
		const audio = plan.renditions.filter(({ codec }) => codec === "AAC");
		assert.equal(audio.length, 1, `${flow} AAC track count`);
		assert.equal(
			audio[0].bitrate,
			slots[flow].audioBitrate,
			`${flow} AAC bitrate`,
		);
		return plan;
	}

	return {
		async author() {
			const plans = {};
			for (const [flow, config] of Object.entries(slots)) {
				await open(flow);
				await expect(restore).toHaveCount(0);
				await page.locator("#wz-name").fill(config.name);
				await page.locator("#wz-account").selectOption(fixture.accountId);
				await step(1).click();
				await setCredential("#wz-in-0-cred");
				await page.locator("#wz-in-0-bucket").fill(bucket);
				await page.locator("#wz-in-0-path").fill(sourcePath);
				await step(2).click();
				if (flow === "file") {
					await page.locator("#wz-file-0-kind").selectOption(config.kind);
					await page.locator("#wz-file-0-name").fill(config.filename);
				}
				await page.locator(config.videoField).fill(String(config.bitrate));
				await page.locator(config.audioField).fill(String(config.audioBitrate));
				await step(3).click();
				await setCredential("#wz-out-cred");
				await page.locator("#wz-out-bucket").fill(bucket);
				await page
					.getByRole("button", { name: "Show summary", exact: true })
					.click();
				await page
					.getByRole("button", { name: "Enter manually", exact: true })
					.click();
				await page.locator("#wz-out-path").fill(config.folder);
				await step(config.step).click();
				await expect(async () => {
					assertDraft(flow, JSON.parse((await readSlots())[flow]));
				}).toPass({ timeout: 5_000 });
				plans[flow] = await verifyPlan(flow);
			}
			const drafts = await readSlots();
			for (const flow of Object.keys(slots))
				assertDraft(flow, JSON.parse(drafts[flow]));
			return { drafts, plans };
		},
		async restore(old) {
			const checks = [];
			for (const [flow, config] of Object.entries(slots).reverse()) {
				await open(flow);
				await expect(restore).toBeVisible();
				if (checks.length === 0)
					assertUntouchedVodDrafts(old.drafts, await readSlots());
				await expect(page.locator("#wz-name")).toHaveValue("");
				await restore.click();
				await expect(restore).toHaveCount(0);
				await expect(currentStep).toHaveAttribute(
					"data-step",
					String(config.step),
				);
				await step(0).click();
				await expect(page.locator("#wz-name")).toHaveValue(config.name);
				await step(2).click();
				await expect(page.locator(config.videoField)).toHaveValue(
					String(config.bitrate),
				);
				await expect(page.locator(config.audioField)).toHaveValue(
					String(config.audioBitrate),
				);
				if (flow === "file") {
					await expect(page.locator("#wz-file-0-kind")).toHaveValue(
						config.kind,
					);
					await expect(page.locator("#wz-file-0-name")).toHaveValue(
						config.filename,
					);
				}
				await step(3).click();
				await expect(
					page.getByText(`${bucket} / ${config.folder}`, { exact: true }),
				).toBeVisible();
				const plan = await verifyPlan(flow);
				assert.deepEqual(
					plan,
					old.plans[flow],
					`${flow} plan changed after restore`,
				);
				await step(7).click();
				const start = page.getByRole("button", {
					name: "Start encoding",
					exact: true,
				});
				await expect(
					start,
					`${flow} restored draft can reach submission`,
				).toBeVisible();
				await expect(
					start,
					`${flow} restored draft can start encoding`,
				).toBeEnabled();
				checks.push({
					flow,
					outputFolder: config.folder,
					videoBitrate: config.bitrate,
					audioBitrate: config.audioBitrate,
					restoredStep: config.step,
					startEncodingEnabled: true,
					...(config.filename ? { filename: config.filename } : {}),
				});
			}
			return checks;
		},
	};
}

export async function authorVodDrafts(page, origin, fixture) {
	return wizard(page, origin, fixture).author();
}

export async function restoreVodDrafts(page, origin, fixture, old) {
	return wizard(page, origin, fixture).restore(old);
}
