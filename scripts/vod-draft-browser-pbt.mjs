import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { expect } from "@playwright/test";
import fc from "fast-check";

const flows = ["streaming", "file"];
const otherFlow = (flow) => (flow === "file" ? "streaming" : "file");

function draftValue(draft) {
	const value = draft?.value;
	return {
		kind: draft?.kind,
		name: value?.name,
		accountId: value?.accountId,
		sourcePath: value?.inputFiles?.[0]?.path,
		folder: value?.output?.basePath,
		bitrate: value?.videos?.[0]?.bitrate,
		container: value?.videos?.[0]?.muxing?.kind,
		filename: value?.videos?.[0]?.muxing?.filename,
	};
}

export function assertVodDraftSlots(actual, expected, shared) {
	for (const flow of flows) {
		const config = expected[flow];
		if (!config) continue; // The test has yet to author this flow.
		assert.deepEqual(
			draftValue(actual[flow]),
			{
				kind: "vod",
				...shared,
				folder: config.folder,
				bitrate: config.bitrate,
				container: config.kind,
				filename: config.filename,
			},
			`${flow} draft must retain its own output settings`,
		);
	}
}

export function assertVodPlanPreview(plan, flow, config, shared) {
	assert.equal(plan.name, shared.name, `${flow} plan name`);
	assert.equal(
		plan.bitmovin.accountId,
		shared.accountId,
		`${flow} plan account`,
	);
	const video = plan.renditions.filter(({ codec }) => codec === "H264");
	assert.equal(video.length, 1, `${flow} video renditions`);
	assert.equal(video[0].bitrate, config.bitrate, `${flow} video bitrate`);
	assert.equal(
		plan.ingest.find(({ key }) => key === video[0].ingestKey)?.inputPath,
		shared.sourcePath,
		`${flow} video source`,
	);
	const muxings = plan.muxings.filter(
		({ streamKey }) => streamKey === video[0].key,
	);
	assert.deepEqual(
		muxings.map(({ kind, filename }) => ({ kind, filename })),
		[{ kind: config.kind ?? "FMP4", filename: config.filename }],
		`${flow} video muxings`,
	);
	const path = muxings[0].destination?.path;
	if (flow === "file") {
		// The file goes directly in the chosen folder. One trailing separator
		// is equivalent, but additional separators or path components matter.
		assert.equal(
			path?.replace(/[/]$/, ""),
			config.folder.replace(/[/]$/, ""),
			`${flow} video output folder`,
		);
	} else {
		assert.ok(
			path?.startsWith(`${config.folder}/`),
			`${flow} video output folder`,
		);
	}
	assert.deepEqual(
		plan.manifests.map(({ kind }) => kind),
		flow === "streaming" ? ["HLS"] : [],
		`${flow} manifest kinds`,
	);
}

const edit = fc.record({
	streamingKbps: fc.integer({ min: 1_100, max: 3_900 }),
	fileKbps: fc.integer({ min: 5_100, max: 7_900 }),
	container: fc.constantFrom("MP4", "PROGRESSIVE_TS"),
	fileSuffix: fc.nat(99_999),
});
const command = fc.record({
	edit,
	saveAt: fc.constantFrom(0, 2, 7),
	otherSlotFirst: fc.boolean(),
});
const actions = ["save", "cancel-switch", "switch", "reload"];
const scenario = fc.record({
	start: fc.constantFrom(...flows),
	initial: fc.tuple(edit, edit),
	// Every run exercises all four transitions. Their order, edited values,
	// save step and the order of restores are generated independently.
	order: fc.shuffledSubarray(actions, { minLength: 4, maxLength: 4 }),
	commands: fc.array(command, { minLength: 4, maxLength: 4 }),
	finalRestoreOtherFirst: fc.boolean(),
});

async function exercise(page, base, copy, spec) {
	const shared = {
		name: "VOD draft property",
		sourcePath: "samples/big-buck-bunny-10s.mp4",
	};
	const folders = {
		streaming: "draft-property-streaming",
		file: "draft-property-file",
	};
	const expected = {};
	const trace = [];
	let flow = spec.start;
	const steps = page.getByRole("navigation", {
		name: copy.wizardSteps,
		exact: true,
	});
	const step = (number) => steps.locator(`button[data-step="${number}"]`);
	const currentStep = steps.locator('button[aria-current="step"]');
	const restore = page.getByRole("button", {
		name: copy.restoreDraft,
		exact: true,
	});
	const flowLink = (target) =>
		page.locator(`a[href="#/demo/vod/new?flow=${target}"]`);
	const expectStep = (number) =>
		expect(currentStep).toHaveAttribute("data-step", String(number));

	const readFixture = () =>
		page.evaluate(async () => {
			const get = async (path) => (await fetch(path)).json();
			const session = await get("/api/auth/session");
			const accounts = await get("/api/bitmovin-accounts");
			const credentials = await get("/api/credentials");
			const firstId = (data) => (Array.isArray(data) ? data : data.items)[0].id;
			return {
				identity: [session.organizationId, session.effectiveUserId],
				accountId: firstId(accounts),
				credentialId: firstId(credentials),
			};
		});

	async function chooseCredential(selector, credentialId) {
		await page.locator(selector).selectOption(credentialId);
		await page
			.getByRole("dialog")
			.getByRole("button", { name: copy.close, exact: true })
			.click();
	}

	async function setFolder(credentialId) {
		await step(3).click();
		await chooseCredential("#wz-out-cred", credentialId);
		await page.locator("#wz-out-bucket").fill("demo-media");
		await page.getByRole("button", { name: copy.summary, exact: true }).click();
		await page.getByRole("button", { name: copy.manual, exact: true }).click();
		await page.locator("#wz-out-path").fill(folders[flow]);
	}

	function bitrateField() {
		return page.locator(
			flow === "file" ? "#wz-file-0-bitrate" : "#wz-v-0-bitrate",
		);
	}

	async function editCurrent(value) {
		trace.push(`${flow}:edit`);
		await step(2).click();
		const picked = {
			bitrate: 1000 * (flow === "file" ? value.fileKbps : value.streamingKbps),
			// Streaming writes into a job-named subfolder. The file destination is
			// the exact folder the operator entered.
			folder:
				flow === "file" ? folders.file : `${folders.streaming}/${shared.name}`,
		};
		if (flow === "file") {
			picked.kind = value.container;
			picked.filename =
				"cut-" +
				value.fileSuffix +
				(value.container === "MP4" ? ".mp4" : ".ts");
			await page.locator("#wz-file-0-kind").selectOption(picked.kind);
			await page.locator("#wz-file-0-name").fill(picked.filename);
		}
		await bitrateField().fill(String(picked.bitrate));
		expected[flow] = picked;
	}

	async function assertScreenAndPreview() {
		const config = expected[flow];
		await step(2).click();
		await expect(bitrateField()).toHaveValue(String(config.bitrate));
		if (flow === "file") {
			await expect(page.locator("#wz-file-0-kind")).toHaveValue(config.kind);
			await expect(page.locator("#wz-file-0-name")).toHaveValue(
				config.filename,
			);
		}
		const preview = page.getByTestId("vod-plan-preview");
		await preview
			.getByRole("button", { name: copy.planJson, exact: true })
			.click();
		assertVodPlanPreview(
			JSON.parse(await preview.getByTestId("plan-json").textContent()),
			flow,
			config,
			shared,
		);
	}

	async function switchFlow({ cancel = false } = {}) {
		trace.push(flow + (cancel ? ":cancel-switch" : ":switch"));
		await step(0).click();
		const target = otherFlow(flow);
		const before = page.url();
		await flowLink(target).click();
		const dialog = page.getByRole("dialog");
		if (cancel) {
			await dialog
				.getByRole("button", { name: copy.cancelFlowChange, exact: true })
				.click();
			assert.equal(
				page.url(),
				before,
				"A cancelled switch must preserve the current URL",
			);
		} else {
			const confirm = dialog.getByRole("button", {
				name: copy.confirmFlowChange,
				exact: true,
			});
			if (await confirm.isVisible()) await confirm.click();
			flow = target;
		}
		await expect(dialog).toHaveCount(0);
		await expect(flowLink(flow)).toHaveAttribute("aria-current", "page");
		await expect(steps.getByRole("button")).toHaveCount(
			flow === "file" ? 6 : 8,
		);
	}

	try {
		await page.goto(`${base + copy.path}#/demo/vod/new?flow=${flow}`);
		await expectStep(0);
		const { identity, accountId, credentialId } = await readFixture();
		shared.accountId = accountId;
		const keys = Object.fromEntries(
			flows.map((target) => [
				target,
				"bitovp.pages-demo.ui:bitovp.wizard-draft:" +
					JSON.stringify([
						...identity,
						"vod",
						target === "file" ? "new:file" : "new",
					]),
			]),
		);
		const readSlots = () =>
			page.evaluate((slots) => {
				return Object.fromEntries(
					Object.entries(slots).map(([target, key]) => [
						target,
						JSON.parse(sessionStorage.getItem(key)),
					]),
				);
			}, keys);
		const persist = (savedStep) =>
			expect(async () => {
				const slots = await readSlots();
				assertVodDraftSlots(slots, expected, shared);
				if (savedStep !== undefined)
					assert.equal(
						slots[flow].step,
						savedStep,
						`${flow} saved wizard step`,
					);
			}).toPass({ timeout: 4000 });

		async function reloadAndRestore(saveAt, otherFirst) {
			trace.push(`${flow}:save-${saveAt}-reload`);
			await step(saveAt).click();
			await persist(saveAt);
			const reloadedFlow = flow;
			const before = page.url();
			assert.equal((await page.reload())?.status(), 200);
			assert.equal(
				page.url(),
				before,
				"Reload must preserve the selected output mode",
			);
			await expectStep(0);
			await expect(flowLink(flow)).toHaveAttribute("aria-current", "page");
			await expect(restore).toBeVisible();
			await expect(page.locator("#wz-name")).toHaveValue("");
			assertVodDraftSlots(await readSlots(), expected, shared);
			if (otherFirst) await switchFlow();
			for (let count = 0; count < flows.length; count += 1) {
				trace.push(`${flow}:restore`);
				await restore.click();
				await expect(restore).toHaveCount(0);
				if (flow === reloadedFlow) await expectStep(saveAt);
				await step(0).click();
				const title = page.locator("#wz-name");
				await expect(title).toBeVisible();
				await expect(title).toHaveValue(shared.name);
				await step(3).click();
				await expect(
					page.getByText(`demo-media / ${folders[flow]}`, { exact: true }),
				).toBeVisible();
				await assertScreenAndPreview();
				assertVodDraftSlots(await readSlots(), expected, shared);
				if (count === 0) await switchFlow();
			}
		}

		await page.locator("#wz-name").fill(shared.name);
		await page.locator("#wz-account").selectOption(accountId);
		await step(1).click();
		await chooseCredential("#wz-in-0-cred", credentialId);
		await page.locator("#wz-in-0-bucket").fill("demo-media");
		await page.locator("#wz-in-0-path").fill(shared.sourcePath);
		for (const [index, value] of spec.initial.entries()) {
			if (index === 1) await switchFlow();
			await setFolder(credentialId);
			await editCurrent(value);
			await persist(2);
			await assertScreenAndPreview();
		}
		for (const [index, action] of spec.order.entries()) {
			const { edit: next, saveAt, otherSlotFirst } = spec.commands[index];
			await editCurrent(next);
			if (action === "reload") {
				await reloadAndRestore(saveAt, otherSlotFirst);
				continue;
			}
			if (action === "switch" || action === "cancel-switch") {
				// Do not wait on the outgoing flow's 300 ms autosave before switching.
				await switchFlow({ cancel: action === "cancel-switch" });
				await persist();
			} else {
				trace.push(`${flow}:save-${saveAt}`);
				await step(saveAt).click();
				await persist(saveAt);
			}
			await assertScreenAndPreview();
		}
		await reloadAndRestore(2, spec.finalRestoreOtherFirst);
	} catch (error) {
		throw new Error(
			`Executed actions: ${trace.join(" → ")}\n${error.message}`,
			{ cause: error },
		);
	}
}

export async function checkVodDraftScenarios(run, { seed, path }) {
	const property = fc.asyncProperty(scenario, run);
	const bounds = {
		seed,
		interruptAfterTimeLimit: 90_000,
		markInterruptAsFailure: true,
	};
	if (path === undefined) return fc.check(property, { ...bounds, numRuns: 6 });

	assert(
		typeof path === "string" &&
			path.length <= 512 &&
			path.split(":").every((part) => /^(0|[1-9][0-9]{0,3})$/.test(part)),
		"Invalid VOD draft replay path",
	);
	// fast-check 3.23.2 does not limit check() to numRuns on a colon path.
	// Select one value from the same tuple that asyncProperty generates, then
	// run precisely that example, without continuing into the shrink siblings.
	const [example] = fc.sample(fc.tuple(scenario), { seed, path, numRuns: 1 });
	assert(example, "VOD draft replay path did not select a scenario");
	const result = await fc.check(property, {
		...bounds,
		examples: [example],
		numRuns: 1,
		endOnFailure: true,
	});
	return result.failed ? { ...result, counterexamplePath: path } : result;
}

export async function runVodDraftBrowserPbt({
	createContext,
	base,
	locale,
	copy,
	replay,
}) {
	const seed = Number(replay?.seed ?? (locale === "en" ? 176028 : 749041));
	const path = replay?.path;
	const runs = path === undefined ? 6 : 1;
	assert(
		Number.isInteger(seed) && seed >= -2147483648 && seed <= 2147483647,
		"Use a signed 32-bit draft PBT seed",
	);
	const started = performance.now();
	const result = await checkVodDraftScenarios(
		async (spec) => {
			const diagnostics = [];
			const context = await createContext(
				{ locale: copy.browserLocale, serviceWorkers: "block" },
				diagnostics,
			);
			try {
				const page = await context.newPage();
				page.setDefaultTimeout(6000);
				page.setDefaultNavigationTimeout(10000);
				page.on("pageerror", (error) => diagnostics.push(error.message));
				page.on("console", (message) => {
					if (message.type() === "error") diagnostics.push(message.text());
				});
				await exercise(page, base, copy, spec);
				assert.deepEqual(
					diagnostics,
					[],
					"No browser errors or real API requests",
				);
			} finally {
				await context.close();
			}
		},
		{ seed, path },
	);
	if (result.failed) {
		console.error("[VOD draft PBT]", {
			locale,
			seed: result.seed,
			path: result.counterexamplePath,
		});
		console.error(
			result.error ?? "Test budget exhausted",
			"\nScenario:",
			JSON.stringify(result.counterexample),
		);
		throw new Error(`VOD draft PBT failed (${locale})`);
	}
	assert.equal(
		result.numRuns,
		runs,
		"Every requested browser trace must execute",
	);
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(
		`PASS (${locale}): ${result.numRuns} generated VOD draft sequences, seed ${result.seed}, ${seconds}s`,
	);
}
