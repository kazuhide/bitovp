import { expect, type Locator, type Page } from "@playwright/test";
import { type Locale, messagesFor } from "../../apps/web/src/lib/i18n";
import { predictWizardToolbarRows } from "./wizard-toolbar-policy";

const WIZARDS = [
	{ screen: "vod", path: "/vod/new?flow=streaming", field: "#wz-name" },
	{ screen: "live", path: "/live/new", field: "#lw-name" },
] as const;
// Leave room for a classic scrollbar in a 1280px desktop window.
const DESKTOP_CONTENT_WIDTH = 1264;
const PLAN_COLUMN_WIDTH = 1280;
const WIDTHS = [
	320,
	DESKTOP_CONTENT_WIDTH,
	1280,
	1366,
	1440,
	1536,
	1920,
] as const;

type LayoutMeasurement = {
	screen: "vod" | "live";
	width: number;
	documentWidth: number;
	nameY: number;
	stepRows: number;
	tabsOverflow: boolean;
};

type Box = { x: number; y: number; width: number; height: number };
type CaptureLayout = (name: string) => Promise<void>;

async function visibleBox(locator: Locator): Promise<Box> {
	await expect(locator).toBeVisible();
	return locator.evaluate((element) => {
		const { x, y, width, height } = element.getBoundingClientRect();
		return { x, y: y + window.scrollY, width, height };
	});
}

async function centerInWindow(locator: Locator) {
	await expect(locator).toBeVisible();
	await locator.evaluate((element) => {
		const box = element.getBoundingClientRect();
		// Scroll the document so a clipped action cannot be rescued by scrolling
		// its own overflow-hidden ancestor.
		window.scrollTo({
			top: window.scrollY + box.top + (box.height - window.innerHeight) / 2,
			behavior: "instant",
		});
	});
}

async function visibleActionBox(locator: Locator): Promise<Box> {
	await expect(locator).toBeVisible();
	const measurement = await locator.evaluate(
		(element) =>
			new Promise<{
				box: Box;
				unclipped: boolean;
				hittable: boolean;
			}>((resolve, reject) => {
				const observer = new IntersectionObserver(([entry]) => {
					observer.disconnect();
					if (!entry) {
						reject(new Error("Missing observed control"));
						return;
					}
					const observed = entry.boundingClientRect;
					const visible = entry.intersectionRect;
					const rect = element.getBoundingClientRect();
					// Stay inside rounded corners and keep consecutive probes at
					// most 8 CSS px apart, even on a wide select.
					const xSamples: number[] = [];
					const ySamples: number[] = [];
					for (const [samples, start, length] of [
						[xSamples, rect.x, rect.width],
						[ySamples, rect.y, rect.height],
					] as const) {
						const inset = Math.min(4, length / 4);
						const span = length - 2 * inset;
						const intervals = Math.max(1, Math.ceil(span / 8));
						for (let index = 0; index <= intervals; index++) {
							samples.push(start + inset + (index / intervals) * span);
						}
					}
					resolve({
						box: {
							x: rect.x,
							y: rect.y + window.scrollY,
							width: rect.width,
							height: rect.height,
						},
						unclipped:
							entry.isIntersecting &&
							observed.width - visible.width <= 1 &&
							observed.height - visible.height <= 1,
						hittable: xSamples.every((x) =>
							ySamples.every((y) =>
								element.contains(document.elementFromPoint(x, y)),
							),
						),
					});
				});
				observer.observe(element);
			}),
	);
	expect(measurement.unclipped, `${locator} is fully visible`).toBe(true);
	expect(
		measurement.hittable,
		`${locator} is hittable at its interior sample points`,
	).toBe(true);
	return measurement.box;
}

async function captureAtHeading(
	page: Page,
	title: string,
	capture: CaptureLayout,
	name: string,
) {
	await centerInWindow(page.getByRole("heading", { name: title, exact: true }));
	await capture(name);
}

function sameRow(first: Box, second: Box) {
	return (
		first.y < second.y + second.height - 1 &&
		second.y < first.y + first.height - 1
	);
}

function expectAdjacent(first: Box, second: Box, label: string) {
	expect(sameRow(first, second), `${label} stays on one row`).toBe(true);
	const gap = second.x - (first.x + first.width);
	expect(gap, `${label} does not overlap or separate`).toBeGreaterThanOrEqual(
		-1,
	);
	expect(gap, `${label} does not overlap or separate`).toBeLessThanOrEqual(16);
}

async function formBounds(page: Page, layout: "docked" | "stacked") {
	const shell = await page.getByRole("main").evaluate((element) => {
		const box = element.getBoundingClientRect();
		const style = getComputedStyle(element);
		return {
			left: box.left + Number.parseFloat(style.paddingLeft),
			right: box.right - Number.parseFloat(style.paddingRight),
		};
	});
	const preview = page.getByTestId("wizard-plan-column");
	if (layout === "stacked") {
		await expect(preview).toBeHidden();
		return shell;
	}
	const separator = preview.getByRole("separator");
	await expect(separator).toBeVisible();
	const splitter = await separator.boundingBox();
	if (!splitter)
		throw new Error("Docked form requires a visible preview splitter");
	return { left: shell.left, right: splitter.x };
}

type FormBounds = Awaited<ReturnType<typeof formBounds>>;

function expectInsideForm(box: Box, form: FormBounds) {
	expect(box.x).toBeGreaterThanOrEqual(form.left - 1);
	expect(box.x + box.width).toBeLessThanOrEqual(form.right + 1);
}

function centerY(box: Box) {
	return box.y + box.height / 2;
}

async function measureToolbar(
	page: Page,
	title: string,
	actions: readonly Locator[],
	form: FormBounds,
	secondary?: Locator,
) {
	const titleLocator = page.getByRole("heading", { name: title, exact: true });
	const header = page
		.getByTestId("wizard-section-header")
		.filter({ has: titleLocator });
	await centerInWindow(header);
	const [frame, heading, boxes, secondaryBox, rem] = await Promise.all([
		visibleBox(header),
		visibleBox(header.getByTestId("wizard-section-title")),
		Promise.all(actions.map(visibleActionBox)),
		secondary ? visibleActionBox(secondary) : undefined,
		header.evaluate(() =>
			Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
		),
	]);
	expectInsideForm(frame, form);
	for (const box of [
		heading,
		...boxes,
		...(secondaryBox ? [secondaryBox] : []),
	]) {
		expectInsideForm(box, { left: frame.x, right: frame.x + frame.width });
	}
	for (const [index, box] of boxes.entries()) {
		const previous = boxes[index - 1];
		if (!previous) continue;
		expectAdjacent(previous, box, title);
		expect(Math.abs(centerY(previous) - centerY(box))).toBeLessThanOrEqual(1);
	}
	const first = boxes[0];
	const last = boxes.at(-1);
	if (!first || !last) throw new Error(`No actions for ${title}`);
	return {
		title,
		frame,
		heading,
		first,
		last,
		secondary: secondaryBox,
		headingGap: rem * 0.75,
		actionGap: rem * 0.5,
	};
}

type ToolbarLayout = Awaited<ReturnType<typeof measureToolbar>>;

function toolbarWidths(layout: ToolbarLayout) {
	return {
		heading: layout.heading.width,
		primary: layout.last.x + layout.last.width - layout.first.x,
		secondary: layout.secondary?.width,
		headingGap: layout.headingGap,
		actionGap: layout.actionGap,
	};
}

function verifyToolbarPlacement(
	layout: ToolbarLayout,
	preferred = toolbarWidths(layout),
) {
	const { title, frame, heading, first, last, secondary } = layout;
	const policy = predictWizardToolbarRows({
		...preferred,
		form: frame.width,
		headingGap: layout.headingGap,
		actionGap: layout.actionGap,
	});
	const leading = secondary ?? first;
	expect(
		sameRow(heading, leading),
		`${title} heading row at ${frame.width}px`,
	).toBe(policy.headingInline);
	if (policy.headingInline) {
		expect(leading.x).toBeGreaterThanOrEqual(
			heading.x + heading.width + layout.headingGap - 1,
		);
		expect(Math.abs(centerY(heading) - centerY(leading))).toBeLessThanOrEqual(
			1,
		);
	} else {
		expect(leading.y).toBeGreaterThanOrEqual(heading.y + heading.height - 1);
	}
	expect(
		Math.abs(frame.x + frame.width - (last.x + last.width)),
	).toBeLessThanOrEqual(1);
	if (secondary) {
		expect(
			sameRow(secondary, first),
			`${title} action row at ${frame.width}px`,
		).toBe(policy.actionsInline);
		if (policy.actionsInline) {
			expectAdjacent(secondary, first, title);
			expect(Math.abs(centerY(secondary) - centerY(last))).toBeLessThanOrEqual(
				1,
			);
		} else {
			expect(first.y).toBeGreaterThanOrEqual(
				secondary.y + secondary.height - 1,
			);
			expect(
				Math.abs(frame.x + frame.width - (secondary.x + secondary.width)),
			).toBeLessThanOrEqual(1);
		}
	}
	return policy;
}

async function verifyNoDocumentOverflow(page: Page) {
	expect(
		await page.evaluate(() => {
			const documentBox = document.documentElement;
			return documentBox.scrollWidth - documentBox.clientWidth;
		}),
	).toBeLessThanOrEqual(1);
}

export async function verifyLadderLayout(
	page: Page,
	locale: Locale,
	screen: "vod" | "live",
	capture?: CaptureLayout,
) {
	const messages = messagesFor(locale);
	const { wizard, ladder, shell } = messages;
	await page.setViewportSize({ width: 1490, height: 900 });
	const steps = page.getByTestId("wizard-step-bar").getByRole("navigation");
	await steps.getByRole("button").nth(2).click();
	const preview = page.getByTestId("wizard-plan-column");
	const previewSplitter = preview.getByRole("separator");
	const navigation = page.getByRole("separator", {
		name: shell.resizeNavigation,
		exact: true,
	});
	await expect(preview).toBeVisible();
	await navigation.press("End");
	await expect(navigation).toHaveAttribute("aria-valuenow", "240");
	await previewSplitter.scrollIntoViewIfNeeded();
	const scenario = `${locale} ${screen} ladder with sidebar and docked preview`;
	await expect
		.poll(
			async () => {
				const box = await preview.boundingBox();
				const width = Number(
					await previewSplitter.getAttribute("aria-valuenow"),
				);
				return !!box && width > 0 && Math.abs(box.width - width) <= 1;
			},
			{ message: `${scenario} preview splitter is ready` },
		)
		.toBe(true);
	const paneWidth = async () => {
		const { left, right } = await formBounds(page, "docked");
		return right - left;
	};
	const resizeForm = async (width: number) => {
		await dragPreview(page, previewSplitter, width - (await paneWidth()));
		await expect
			.poll(async () => Math.abs((await paneWidth()) - width), {
				message: `${scenario} reaches a ${width}px form width`,
			})
			.toBeLessThanOrEqual(2);
		return formBounds(page, "docked");
	};
	const initial = await resizeForm(668);
	const renditionToolbar = async (
		kind: "video" | "audio",
		form: FormBounds,
		secondary?: Locator,
	) => {
		const [title, source, add] =
			kind === "video"
				? [wizard.videoRenditions, ladder.videoCopySource, wizard.addVideo]
				: [wizard.audioRenditions, ladder.audioCopySource, wizard.addAudio];
		const hint = messages.uiX.moreInformationFor.replace("{label}", source);
		const toolbar = await measureToolbar(
			page,
			title,
			[
				page.getByRole("combobox", { name: source, exact: true }),
				page.getByRole("button", { name: hint, exact: true }),
				page.getByRole("button", { name: add, exact: true }),
			],
			form,
			secondary,
		);
		expect(
			toolbar.first.width,
			`${source} remains readable`,
		).toBeGreaterThanOrEqual(96);
		return toolbar;
	};
	const checkRenditions = async (form: FormBounds, secondary?: Locator) => {
		const video = await renditionToolbar("video", form, secondary);
		verifyToolbarPlacement(await renditionToolbar("audio", form));
		if (screen === "vod") {
			verifyToolbarPlacement(
				await measureToolbar(
					page,
					locale === "ja" ? "字幕トラック" : "Subtitle tracks",
					[page.getByRole("button", { name: wizard.addSubtitle, exact: true })],
					form,
				),
			);
		}
		await verifyNoDocumentOverflow(page);
		return video;
	};
	const standard = page.getByRole("radio", {
		name: wizard.modeStandard,
		exact: true,
	});
	const perTitle = page.getByRole("radio", {
		name: wizard.modePerTitle,
		exact: true,
	});
	const simulator = page.getByRole("button", {
		name: locale === "ja" ? "シミュレーターを開く" : "Open simulator",
		exact: true,
	});
	const strategy = page.getByRole("group", {
		name: wizard.streamModeAll,
		exact: true,
	});

	const verifyStrategy = async (form: FormBounds, video: ToolbarLayout) => {
		await centerInWindow(strategy);
		const mode = await visibleBox(strategy);
		await visibleActionBox(perTitle);
		await visibleActionBox(standard);
		expectInsideForm(mode, form);
		expect(
			mode.y,
			"ladder strategy follows the rendition toolbar",
		).toBeGreaterThanOrEqual(video.frame.y + video.frame.height - 1);
		expect(Math.abs(mode.x - video.heading.x)).toBeLessThanOrEqual(1);
	};
	let preferredVideo: ReturnType<typeof toolbarWidths> | undefined;
	const verifyModeSwitch = async (
		form: FormBounds,
		captureReported = false,
	) => {
		await standard.check();
		await expect(simulator).toBeHidden();
		const before = await checkRenditions(form);
		const beforePolicy = verifyToolbarPlacement(
			before,
			preferredVideo && { ...preferredVideo, secondary: undefined },
		);
		if (captureReported && capture && locale === "ja") {
			await captureAtHeading(
				page,
				wizard.videoRenditions,
				capture,
				"wizard-vod-ja-standard-1490.png",
			);
		}
		await perTitle.check();
		await expect(simulator).toBeVisible();
		const after = await checkRenditions(form, simulator);
		preferredVideo ??= toolbarWidths(after);
		const afterPolicy = verifyToolbarPlacement(after, preferredVideo);
		if (captureReported) {
			expect(
				afterPolicy,
				"the reported form fits all controls on one row",
			).toEqual({
				headingInline: true,
				actionsInline: true,
			});
		}
		if (
			afterPolicy.actionsInline &&
			beforePolicy.headingInline === afterPolicy.headingInline
		) {
			expect(
				Math.abs(
					after.last.y - after.heading.y - (before.last.y - before.heading.y),
				),
				"switching modes preserves Add position when the toolbar fits the same rows",
			).toBeLessThanOrEqual(1);
		}
		await verifyStrategy(form, after);
		if (captureReported && capture && locale === "ja") {
			await captureAtHeading(
				page,
				wizard.videoRenditions,
				capture,
				"wizard-vod-ja-per-title-1490.png",
			);
		}
	};

	if (screen === "vod") {
		await verifyModeSwitch(initial, true);
		const dialog = page.getByRole("dialog");
		await simulator.press("Enter");
		await expect(dialog).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();

		const widths = preferredVideo;
		if (widths?.secondary === undefined)
			throw new Error("Missing Per-Title toolbar widths");
		const actionFit = Math.ceil(
			widths.secondary + widths.actionGap + widths.primary,
		);
		const headingFit = Math.ceil(
			widths.heading + widths.headingGap + actionFit,
		);
		for (const threshold of [headingFit, actionFit]) {
			for (const width of [threshold + 6, threshold - 6]) {
				const form = await resizeForm(width);
				const toolbar = await renditionToolbar("video", form, simulator);
				verifyToolbarPlacement(toolbar, widths);
			}
		}
	} else {
		verifyToolbarPlacement(await checkRenditions(initial));
	}

	await previewSplitter.press("End");
	const widerPreview = await previewSplitter.getAttribute("aria-valuemax");
	await expect(previewSplitter).toHaveAttribute(
		"aria-valuenow",
		widerPreview ?? "",
	);
	const constrained = await formBounds(page, "docked");
	expect(constrained.right - constrained.left).toBeLessThan(
		initial.right - initial.left,
	);
	if (screen === "vod") await verifyModeSwitch(constrained);
	else verifyToolbarPlacement(await checkRenditions(constrained));

	await navigation.press("Home");
	await expect(navigation).toHaveAttribute("aria-valuenow", "0");
	const expanded = await formBounds(page, "docked");
	expect(expanded.right - expanded.left).toBeGreaterThan(
		constrained.right - constrained.left,
	);
	const wide = await checkRenditions(
		expanded,
		screen === "vod" ? simulator : undefined,
	);
	verifyToolbarPlacement(wide, preferredVideo);
	if (screen === "vod") await verifyStrategy(expanded, wide);
	await navigation.press("End");
	await previewSplitter.dblclick();

	await page.setViewportSize({ width: 320, height: 900 });
	await expect(preview).toBeHidden();
	await expect(steps).toHaveCSS("flex-wrap", "nowrap");
	const mobile = await formBounds(page, "stacked");
	if (screen === "vod") {
		await verifyModeSwitch(mobile);
		await standard.check();
		await expect(simulator).toBeHidden();
	} else verifyToolbarPlacement(await checkRenditions(mobile));
}

export async function verifyFileToolbar(
	page: Page,
	locale: Locale,
	capture?: CaptureLayout,
) {
	const { vodFlow, wizard } = messagesFor(locale);
	const steps = page.getByTestId("wizard-step-bar").getByRole("navigation");
	await steps.getByRole("button").nth(2).click();
	const add = page.getByRole("button", { name: vodFlow.addFile, exact: true });
	const audio = page.getByRole("button", {
		name: vodFlow.exportAudio,
		exact: true,
	});
	for (const width of [320, 1490]) {
		await page.setViewportSize({ width, height: 900 });
		const layout = width >= PLAN_COLUMN_WIDTH ? "docked" : "stacked";
		if (layout === "stacked")
			await expect(steps).toHaveCSS("flex-wrap", "nowrap");
		verifyToolbarPlacement(
			await measureToolbar(
				page,
				vodFlow.files,
				[add],
				await formBounds(page, layout),
				audio,
			),
		);
		await verifyNoDocumentOverflow(page);
		if (width === 320 && capture && locale === "ja") {
			await captureAtHeading(
				page,
				vodFlow.files,
				capture,
				"wizard-file-ja-320.png",
			);
		}
	}

	await page.setViewportSize({ width: 320, height: 900 });
	await expect(steps).toHaveCSS("flex-wrap", "nowrap");
	const root = page.locator("html");
	const originalFontSize = await root.evaluate((element) => {
		const fontSize = element.style.fontSize;
		element.style.fontSize = "150%";
		return fontSize;
	});
	try {
		const toolbar = await measureToolbar(
			page,
			vodFlow.files,
			[add],
			await formBounds(page, "stacked"),
			audio,
		);
		const policy = verifyToolbarPlacement(toolbar);
		if (locale === "ja")
			expect(
				policy.actionsInline,
				"large Japanese labels require two rows",
			).toBe(false);
		const showAll = page.getByRole("button", {
			name: vodFlow.showAll,
			exact: true,
		});
		await centerInWindow(showAll);
		const [settings, back] = await Promise.all([
			visibleActionBox(showAll),
			visibleActionBox(
				page.getByRole("button", { name: wizard.back, exact: true }),
			),
		]);
		if (sameRow(settings, back)) {
			expect(back.x).toBeGreaterThanOrEqual(settings.x + settings.width - 1);
		} else {
			expect(back.y).toBeGreaterThanOrEqual(settings.y + settings.height - 1);
		}
		await verifyNoDocumentOverflow(page);
	} finally {
		await root.evaluate((element, fontSize) => {
			element.style.fontSize = fontSize;
		}, originalFontSize);
	}
}

async function verifyCollectionToolbars(
	page: Page,
	locale: Locale,
	screen: "vod" | "live",
) {
	const { wizard, wizardX, vodTimeline, liveDvb, ui } = messagesFor(locale);
	const steps = page.getByTestId("wizard-step-bar").getByRole("navigation");
	const step = steps.getByRole("button");
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	for (const width of [1490, 320]) {
		await page.setViewportSize({ width, height: 900 });
		const docked = width >= PLAN_COLUMN_WIDTH;
		if (!docked) await expect(steps).toHaveCSS("flex-wrap", "nowrap");
		const check = async (
			title: string,
			actions: string[],
			secondary?: string,
			layout: "docked" | "stacked" = docked ? "docked" : "stacked",
		) =>
			verifyToolbarPlacement(
				await measureToolbar(
					page,
					title,
					actions.map(button),
					await formBounds(page, layout),
					secondary ? button(secondary) : undefined,
				),
			);

		await step.nth(1).click();
		if (screen === "live") {
			await page.locator("#lw-input-kind").selectOption("SRT");
			await check(ui.backupSrtInputsFailover, [ui.addBackup]);
			await step.nth(2).click();
			await check(liveDvb.title, [liveDvb.add]);
			continue;
		}

		await check(
			wizardX.inputFilesCount.replace("{count}", "1"),
			[wizard.addInputFile],
			vodTimeline.edit,
		);
		await check(wizardX.streamsCount.replace("{count}", "0"), [
			wizard.addIngestTrack,
			wizardX.chooseStreamTypeToAdd,
		]);
		await button(vodTimeline.edit).click();
		await check(
			vodTimeline.title,
			[vodTimeline.ordinary],
			undefined,
			"stacked",
		);
		await button(vodTimeline.ordinary).click();

		await step.nth(3).click();
		await check(wizard.deliveryMirrors, [wizard.addDeliveryMirror]);
		await step.nth(4).click();
		await check(wizard.thumbnails, [wizard.addThumbnail]);
		await check(wizard.spritesTrickPlay, [wizard.addSprite]);
		await step.nth(6).click();
		await check(wizard.additionalManifests, [wizardX.addManifest]);
	}
}

export async function verifyWizardToolbars(
	page: Page,
	locale: Locale,
	capture?: CaptureLayout,
) {
	for (const { path, screen } of WIZARDS) {
		await page.goto(path);
		await expect(page.locator("html")).toHaveAttribute("lang", locale);
		await verifyLadderLayout(page, locale, screen, capture);
		await verifyCollectionToolbars(page, locale, screen);
	}
	await page.goto("/vod/new?flow=file");
	await verifyFileToolbar(page, locale, capture);
}

async function verifyVodRenditionWidths(page: Page): Promise<void> {
	const videoCodec = page.locator("#wz-v-0-codec");
	const advanced = page.locator('button[aria-controls="wz-v-0-details"]');
	await advanced.click();
	const pairs = [
		{
			codec: "H264",
			fields: ["h264-presetConfiguration", "h264-profile"],
			group: /Basic settings|基本設定/,
		},
		{
			codec: "H264",
			fields: ["h264-minGop", "h264-maxGop"],
			group: /GOP and keyframes|GOP とキーフレーム/,
		},
		{
			codec: "H264",
			fields: ["h264-deblockAlpha", "h264-deblockBeta"],
			group: /Motion search and analysis|動き探索と解析/,
		},
		{
			codec: "H265",
			fields: ["h265-minGop", "h265-maxGop"],
			group: /GOP and keyframes|GOP とキーフレーム/,
		},
		{
			codec: "AV1",
			fields: ["av1-dar-numerator", "av1-dar-denominator"],
			group: /Pixels and aspect ratio|画素とアスペクト比/,
		},
		{
			codec: "VP9",
			fields: ["vp9-quality", "vp9-cpuUsed"],
			group: /Basic settings|基本設定/,
		},
	] as const;
	for (const { codec, fields, group } of pairs) {
		await videoCodec.selectOption(codec);
		const section = page
			.locator("#wz-v-0-details")
			.getByRole("heading", { name: group })
			.locator("..");
		const [first, second] = await Promise.all(
			fields.map(async (field) => {
				const input = section.locator(`#wz-v-0-${field}`);
				await expect(input).toBeVisible();
				const box = await input.boundingBox();
				if (!box) throw new Error(`Missing codec setting ${field}`);
				return box;
			}),
		);
		if (!first || !second) throw new Error(`Missing ${codec} settings`);
		expect(first.width).toBeGreaterThan(220);
		expect(first.width).toBeCloseTo(second.width, 0);
		expect(Math.abs(second.x - first.x) - first.width).toBeCloseTo(12, 0);
	}
	await videoCodec.selectOption("H264");
	const [height, bitrate] = await Promise.all(
		["height", "bitrate"].map((field) =>
			page.locator(`#wz-v-0-${field}`).boundingBox(),
		),
	);
	const remove = await videoCodec
		.locator("xpath=ancestor::fieldset[1]")
		.getByRole("button", { name: /Remove video 1|映像\s*1\s*を削除/i })
		.boundingBox();
	expect(height?.width ?? 0).toBeGreaterThanOrEqual(64);
	expect(bitrate?.width ?? 0).toBeGreaterThanOrEqual(88);
	expect(remove?.x ?? 0).toBeGreaterThan(bitrate?.x ?? 0);
	await expect(
		page.locator('button[aria-controls="wz-a-0-details"]'),
	).toHaveAccessibleName(
		/Advanced, Audio 1 settings|詳細設定, 音声 1 の詳細設定/,
	);
	const [codec, audioBitrate, sampleRate, channels] = await Promise.all(
		["codec", "bitrate", "rate", "cl"].map((field) =>
			page.locator(`#wz-a-0-${field}`).boundingBox(),
		),
	);
	expect(codec?.width).toBeCloseTo(144, 0);
	expect(audioBitrate?.width).toBeCloseTo(sampleRate?.width ?? 0, 0);
	expect(audioBitrate?.y).toBe(sampleRate?.y);
	expect(channels?.width ?? 0).toBeGreaterThan(
		(codec?.width ?? 0) + (audioBitrate?.width ?? 0) + (sampleRate?.width ?? 0),
	);
	expect(channels?.y ?? 0).toBeGreaterThan(sampleRate?.y ?? 0);
}

async function verifyEncodingDisclosures(page: Page, locale: string) {
	const japanese = locale === "ja";
	const summary = (label: string) =>
		page.getByText(label, { exact: true }).and(page.locator("summary"));
	const sibling = summary(
		japanese ? "ラベルとインフラ" : "Labels & infrastructure",
	);
	const triggers = summary(japanese ? "SCTE-35 トリガー" : "SCTE-35 triggers");
	const customData = summary(
		japanese ? "カスタムデータ（0件）" : "Custom data (0)",
	);
	const addTrigger = triggers.locator("..").getByRole("button", {
		name: japanese ? "SCTE-35 トリガーを追加" : "Add SCTE-35 trigger",
	});
	const customEditor = customData.locator("..");
	const addField = customEditor.getByRole("button", {
		name: japanese ? "項目を追加" : "Add field",
	});

	const siblingBox = await sibling.boundingBox();
	if (!siblingBox) throw new Error("Missing encoding section");
	for (const row of [triggers, customData]) {
		const box = await row.boundingBox();
		if (!box) throw new Error("Missing disclosure row");
		expect(box.x).toBeCloseTo(siblingBox.x, 0);
		expect(box.width).toBeCloseTo(siblingBox.width, 0);
	}
	await expect(addTrigger).toBeHidden();
	await expect(addField).toBeHidden();
	await triggers.click();
	await expect(addTrigger).toBeVisible();
	await triggers.click();
	await customData.click();
	await addField.click();

	const key = customEditor.getByLabel(japanese ? "キー" : "Key", {
		exact: true,
	});
	const type = customEditor.getByLabel(japanese ? "値の種類" : "Value type", {
		exact: true,
	});
	const value = customEditor.getByLabel(japanese ? "値" : "Value", {
		exact: true,
	});
	const bounds = async () => {
		const [keyBox, typeBox, valueBox] = await Promise.all([
			key.boundingBox(),
			type.boundingBox(),
			value.boundingBox(),
		]);
		if (!keyBox || !typeBox || !valueBox)
			throw new Error("Missing custom data controls");
		return { keyBox, typeBox, valueBox };
	};
	const { keyBox, typeBox, valueBox } = await bounds();
	expect(typeBox.y).toBeCloseTo(keyBox.y, 0);
	expect(valueBox.width).toBeGreaterThan(keyBox.width + typeBox.width);
	expect(valueBox.y).toBeGreaterThan(keyBox.y);

	const splitter = page
		.getByTestId("wizard-plan-column")
		.getByRole("separator");
	await splitter.press("End");
	await expect
		.poll(async () => {
			const { keyBox, typeBox } = await bounds();
			return typeBox.y - keyBox.y;
		})
		.toBeGreaterThan(0);
	expect(
		await page.evaluate(() => document.documentElement.scrollWidth),
	).toBeLessThanOrEqual(1440);
	await splitter.dblclick();
	await customEditor
		.getByRole("button", {
			name: japanese ? "キャンセル" : "Cancel",
			exact: true,
		})
		.click();
}

export async function verifyWizardLayout(
	page: Page,
	locale: Locale,
	record?: (measurement: LayoutMeasurement) => Promise<void>,
): Promise<void> {
	for (const { screen, path, field } of WIZARDS) {
		await page.goto(path);
		await expect(page.locator("html")).toHaveAttribute("lang", locale);
		const name = page.locator(field);
		const stepBar = page.getByTestId("wizard-step-bar");
		const steps = stepBar.getByRole("navigation");
		const buttons = steps.getByRole("button");
		const planColumn = page.getByTestId("wizard-plan-column");
		const documentId = screen === "vod" ? "plan-yaml" : "live-plan-json";
		const tabLabel =
			screen === "vod"
				? locale === "ja"
					? "プラン JSON"
					: "Plan JSON"
				: locale === "ja"
					? "操作"
					: "Operations";
		const selectedId = screen === "vod" ? "plan-json" : "live-plan-ops";
		await expect(name).toBeVisible();
		await expect(buttons).toHaveCount(8);

		for (const width of WIDTHS) {
			await page.setViewportSize({ width, height: 1000 });
			const besidePlan = width >= PLAN_COLUMN_WIDTH;
			if (besidePlan) {
				await expect(planColumn).toBeVisible();
			} else {
				await expect(planColumn).toBeHidden();
				// CSS can hide the plan before React handles the media-query change.
				await expect(steps).toHaveCSS("flex-wrap", "nowrap");
			}
			const nameBox = await name.boundingBox();
			const nav = await steps.evaluate((element) => ({
				rows: new Set(
					Array.from(element.querySelectorAll("button"), (button) =>
						Math.round(button.getBoundingClientRect().top),
					),
				).size,
				overflow: element.scrollWidth > element.clientWidth + 1,
			}));
			if (!nameBox)
				throw new Error("Expected the job or channel name to be visible");
			const measurement = {
				screen,
				width,
				documentWidth: await page.evaluate(
					() => document.documentElement.scrollWidth,
				),
				nameY: Math.round(nameBox.y),
				stepRows: nav.rows,
				tabsOverflow: nav.overflow,
			};
			await record?.(measurement);
			expect(measurement.documentWidth).toBeLessThanOrEqual(width);
			if (!besidePlan) expect(measurement.stepRows).toBe(1);
			if (width >= DESKTOP_CONTENT_WIDTH) {
				if (!besidePlan) expect(measurement.nameY).toBeLessThanOrEqual(150);
				expect(measurement.tabsOverflow).toBe(false);
			}
			if (besidePlan) {
				const previewBox = await planColumn.boundingBox();
				expect(previewBox?.x ?? 0).toBeGreaterThan(nameBox.x + nameBox.width);
				await expect
					.poll(() =>
						planColumn.getByTestId(documentId).evaluate((preview) => {
							const shell = preview.closest("main");
							if (!shell) throw new Error("Missing wizard page shell");
							const contentRight =
								shell.getBoundingClientRect().right -
								Number.parseFloat(getComputedStyle(shell).paddingRight);
							return Math.abs(
								contentRight - preview.getBoundingClientRect().right,
							);
						}),
					)
					.toBeLessThan(1);
				const headingBox = await page
					.getByRole("heading", { level: 1 })
					.boundingBox();
				expect(previewBox?.y).toBeLessThanOrEqual((headingBox?.y ?? 0) + 2);
				if (screen === "vod" && width >= 1440) {
					const region = await page.locator("#wz-region").boundingBox();
					const version = await page.locator("#wz-version").boundingBox();
					expect(region?.y).toBe(version?.y);
				}
			}
		}
		await page.setViewportSize({ width: 320, height: 640 });
		const planButton = stepBar.getByRole("button", {
			name: locale === "ja" ? "プランを表示" : "Show plan",
			exact: true,
		});
		const drawer = page.getByRole("dialog");
		await planButton.click();
		await expect(drawer).toBeVisible();
		const preview = drawer.getByTestId(`${screen}-plan-preview`);
		await expect(preview.getByTestId(documentId)).toBeVisible();
		await expect(preview.getByRole("list")).toHaveCount(0);
		await drawer.getByRole("button", { name: tabLabel, exact: true }).click();
		await expect(drawer.getByTestId(selectedId)).toBeVisible();
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect(planColumn).toBeVisible();
		await expect(drawer).toBeHidden();
		await expect(planColumn).toBeFocused();
		await expect(planColumn.getByTestId(selectedId)).toBeVisible();
		await expect(planColumn.getByRole("list")).toHaveCount(0);
		await expect(planColumn).toHaveCSS("width", "420px");
		await planColumn
			.getByRole("button", { name: tabLabel, exact: true })
			.focus();
		await page.setViewportSize({ width: 320, height: 640 });
		await expect(planColumn).toBeHidden();
		await expect(drawer).toBeHidden();
		await expect(planButton).toBeFocused();
		await planButton.click();
		await expect(drawer.getByTestId(selectedId)).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(drawer).toBeHidden();
		await expect(planButton).toBeFocused();
		const nextLabel = locale === "ja" ? "次へ" : "Next";
		const next = page
			.getByTestId("wizard-step-bar")
			.getByRole("button", { name: nextLabel, exact: true });
		await next.focus();
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect(
			page.getByRole("button", { name: nextLabel, exact: true }),
		).toBeFocused();
		await page.setViewportSize({ width: 320, height: 640 });
		await expect(next).toBeFocused();
		await page.getByRole("heading", { level: 1 }).click();
		await expect(next).not.toBeFocused();
		await page.setViewportSize({ width: 1440, height: 900 });
		await expect(planColumn).toBeVisible();
		await expect(
			page.getByRole("button", { name: nextLabel, exact: true }),
		).not.toBeFocused();
		await page.setViewportSize({ width: 320, height: 640 });
		await next.click();
		await expect(buttons.nth(1)).toHaveAttribute("aria-current", "step");
		const navigationHeight = await page
			.getByRole("banner")
			.evaluate((header) => header.getBoundingClientRect().bottom);
		await steps.evaluate((nav) => {
			window.scrollBy(0, nav.getBoundingClientRect().top + 96);
		});
		await expect
			.poll(() =>
				buttons.nth(1).evaluate((button) => {
					const bounds = button.getBoundingClientRect();
					const target = document.elementFromPoint(
						bounds.left + bounds.width / 2,
						bounds.top + bounds.height / 2,
					);
					return button.contains(target) ? bounds.top : -1;
				}),
			)
			.toBeGreaterThanOrEqual(navigationHeight - 1);
		await buttons.nth(2).click();
		await expect(buttons.nth(2)).toHaveAttribute("aria-current", "step");
		if (screen === "vod") {
			await page.setViewportSize({ width: 1280, height: 900 });
			await expect(planColumn).toBeVisible();
			const renditionBounds = await Promise.all(
				["codec", "height", "bitrate"].map((field) =>
					page.locator(`#wz-v-0-${field}`).boundingBox(),
				),
			);
			expect(renditionBounds.every(Boolean)).toBe(true);
			const placement = page
				.getByText(locale === "ja" ? "配置と追加設定" : "Placement & extras", {
					exact: true,
				})
				.first();
			await placement.click();
			await expect(page.locator("#wz-v-0-x-width")).toBeVisible();
			await page.setViewportSize({ width: 1440, height: 900 });
			await expect(planColumn).toBeVisible();
			await verifyVodRenditionWidths(page);
			await buttons.nth(4).click();
			const length = page.locator("#wz-mx-v-0-segmentLength");
			for (const width of [320, 1440]) {
				await page.setViewportSize({ width, height: 900 });
				if (width >= PLAN_COLUMN_WIDTH) await expect(planColumn).toBeVisible();
				else await expect(planColumn).toBeHidden();
				await expect(length).toBeVisible();
				await expect(async () => {
					const [containerBox, lengthBox, pathBox] = await page.evaluate(() =>
						["kind", "segmentLength", "path"].map((field) => {
							const box = document
								.getElementById(`wz-mx-v-0-${field}`)
								?.getBoundingClientRect();
							return box && { x: box.x, y: box.y, width: box.width };
						}),
					);
					if (!containerBox || !lengthBox || !pathBox)
						throw new Error("Missing packaging controls");
					expect(lengthBox.width).toBeGreaterThan(64);
					expect(lengthBox.width).toBeLessThanOrEqual(144);
					expect(pathBox.width).toBeGreaterThan(lengthBox.width);
					expect(pathBox.x).toBeCloseTo(containerBox.x);
					expect(pathBox.y).toBeGreaterThan(lengthBox.y);
					if (width >= PLAN_COLUMN_WIDTH) {
						expect(lengthBox.y).toBeCloseTo(containerBox.y);
						expect(pathBox.width).toBeGreaterThan(containerBox.width * 2);
					}
				}).toPass({ timeout: 5000 });
			}
			await buttons.nth(5).click();
			await verifyEncodingDisclosures(page, locale);
			await page
				.getByText(
					locale === "ja" ? "ラベルとインフラ" : "Labels & infrastructure",
					{ exact: true },
				)
				.click();
			const infrastructure = await page.locator("#wz-infra-id").boundingBox();
			const region = await page.locator("#wz-infra-region").boundingBox();
			expect(infrastructure?.width).toBeCloseTo(region?.width ?? 0);
			expect(region?.x ?? 0).toBeGreaterThan(
				(infrastructure?.x ?? 0) + (infrastructure?.width ?? 0),
			);
			await buttons.nth(6).click();
			await page
				.getByText(locale === "ja" ? "HLS オプション" : "HLS options", {
					exact: true,
				})
				.click();
			const master = await page
				.locator("#wz-hlsopt-masterVersion")
				.boundingBox();
			const media = await page.locator("#wz-hlsopt-mediaVersion").boundingBox();
			const placementBox = await page.locator("#wz-hls-jit").boundingBox();
			expect(master?.y).toBe(media?.y);
			expect(master?.width).toBeCloseTo(media?.width ?? 0);
			expect(placementBox?.width ?? 0).toBeGreaterThan(
				(master?.width ?? 0) * 2,
			);
			await page.setViewportSize({ width: 320, height: 640 });
			await expect(page.locator("#wz-hls-jit")).toBeVisible();
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
			).toBeLessThanOrEqual(320);
			await page
				.getByRole("button", {
					name: locale === "ja" ? "マニフェストを追加" : "Add manifest",
					exact: true,
				})
				.click();
			await expect(page.getByRole("menuitem", { name: "HLS" })).toBeVisible();
			await expect(page.getByRole("menuitem", { name: "DASH" })).toBeVisible();
			await page.keyboard.press("Escape");
		}
	}
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto("/vod/new?flow=file");
	const fileSteps = page.getByTestId("wizard-step-bar");
	await expect(
		fileSteps.getByRole("navigation").getByRole("button"),
	).toHaveCount(6);
	await fileSteps
		.getByRole("button", {
			name: locale === "ja" ? "次へ" : "Next",
			exact: true,
		})
		.click();
	await expect(
		fileSteps.getByRole("navigation").getByRole("button").nth(1),
	).toHaveAttribute("aria-current", "step");
	await verifyWizardPreviewResize(page, locale);
	await verifyConstrainedDiagnostics(page, locale);
}

async function dragPreview(page: Page, splitter: Locator, delta: number) {
	const box = await splitter.boundingBox();
	if (!box) throw new Error("Missing the plan preview splitter");
	const x = box.x + box.width / 2;
	const y = box.y + Math.min(box.height / 2, 24);
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + delta, y, { steps: 6 });
	await page.mouse.up();
}

async function verifyWizardPreviewResize(page: Page, locale: string) {
	const preview = page.getByTestId("wizard-plan-column");
	const splitter = preview.getByRole("separator", {
		name:
			locale === "ja" ? "プランのプレビュー幅を変更" : "Resize plan preview",
	});

	await page.setViewportSize({ width: 1536, height: 900 });
	await page.goto("/vod/new?flow=streaming");
	await expect(preview).toHaveCSS("width", "420px");
	await expect(splitter).toHaveAttribute("aria-valuenow", "420");
	const job = page.locator("#wz-name");
	await job.fill("Resize preview test");
	const json = preview.getByRole("button", {
		name: locale === "ja" ? "プラン JSON" : "Plan JSON",
		exact: true,
	});
	await json.click();
	await dragPreview(page, splitter, -137);
	await expect(preview).toHaveCSS("width", "557px");
	await dragPreview(page, splitter, 73);
	await expect(preview).toHaveCSS("width", "484px");
	await expect(job).toHaveValue("Resize preview test");
	await expect(json).toHaveAttribute("aria-pressed", "true");
	await splitter.press("ArrowLeft");
	await expect(preview).toHaveCSS("width", "516px");

	await page.goto("/live/new");
	await expect(preview).toHaveCSS("width", "516px");
	await expect(preview.getByTestId("live-plan-json")).toBeVisible();
	await page.setViewportSize({ width: 1280, height: 840 });
	await expect(preview).toBeVisible();
	expect((await preview.boundingBox())?.width ?? 0).toBeLessThanOrEqual(516);
	await page.setViewportSize({ width: 320, height: 640 });
	await expect(splitter).toBeHidden();
	expect(
		await page.evaluate(() => document.documentElement.scrollWidth),
	).toBeLessThanOrEqual(320);
	await page.setViewportSize({ width: 1536, height: 900 });
	await expect(preview).toHaveCSS("width", "516px");
	await page.reload();
	await expect(preview).toHaveCSS("width", "516px");
	await dragPreview(page, splitter, -65);
	await expect(preview).toHaveCSS("width", "581px");

	for (const [key, limit] of [
		["Home", "aria-valuemin"],
		["End", "aria-valuemax"],
	] as const) {
		await splitter.press(key);
		const width = await splitter.getAttribute(limit);
		await expect(preview).toHaveCSS("width", `${width}px`);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth),
		).toBeLessThanOrEqual(1536);
	}
	await splitter.dblclick();
	await expect(preview).toHaveCSS("width", "420px");

	await page.setViewportSize({ width: 1440, height: 640 });
	await page
		.getByTestId("wizard-step-bar")
		.getByRole("navigation")
		.getByRole("button")
		.nth(5)
		.click();
	await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
	await expect
		.poll(() => page.evaluate(() => window.scrollY))
		.toBeGreaterThan(80);
	await expect(splitter).toBeInViewport();
	await expect
		.poll(() => preview.evaluate((pane) => pane.getBoundingClientRect().top))
		.toBeGreaterThanOrEqual(0);
}

async function verifyConstrainedDiagnostics(page: Page, locale: string) {
	await page.setViewportSize({ width: 1280, height: 640 });
	await page.goto("/vod/new?flow=file");
	await page
		.getByRole("button", {
			name: locale === "ja" ? "プラン JSON をインポート…" : "Import plan JSON…",
			exact: true,
		})
		.click();
	const renditions = Array.from({ length: 8 }, (_, i) => ({
		key: `v${i}`,
		codec: "H264",
		ingestKey: "video",
		height: 360 + i * 90,
		bitrate: 600000 + i * 120000,
	}));
	const plan = {
		planVersion: 1,
		name: "Preview with long diagnostics",
		bitmovin: {
			accountId: "de000000-0000-4000-8000-000000000301",
			cloudRegion: "AWS_AP_NORTHEAST_1",
			encoderVersion: "STABLE",
		},
		inputs: [
			{
				key: "main",
				kind: "S3",
				credentialId: "de000000-0000-4000-8000-000000000401",
				bucket: "synthetic-input",
			},
		],
		outputs: [
			{
				key: "origin",
				kind: "S3",
				credentialId: "de000000-0000-4000-8000-000000000401",
				bucket: "synthetic-output",
			},
		],
		ingest: [
			{
				key: "video",
				inputKey: "main",
				inputPath: "input.mp4",
				selectionMode: "VIDEO_RELATIVE",
			},
		],
		renditions,
		muxings: renditions.map(({ key }) => ({
			key,
			kind: "MP4",
			streamKey: key,
			filename: `${"W".repeat(180)}.mp4`,
			destination: { outputKey: "origin", path: "output" },
		})),
		manifests: [],
		generation: { timing: "POST_ENCODING" },
	};
	await page.locator("textarea").fill(JSON.stringify(plan));
	await page
		.getByRole("button", {
			name: locale === "ja" ? "検証して読み込む" : "Validate & load",
			exact: true,
		})
		.click();
	const preview = page.getByTestId("wizard-plan-column");
	const splitter = preview.getByRole("separator");
	await splitter.press("Home");
	await preview
		.getByRole("button", {
			name: locale === "ja" ? "プラン JSON" : "Plan JSON",
			exact: true,
		})
		.click();
	const validation = preview.getByRole("region", {
		name: locale === "ja" ? "プランの検証結果" : "Plan validation",
	});
	await expect(
		validation.getByText(/\[PLAN_OUTPUT_FILE_COLLISION\]/),
	).toHaveCount(7);
	expect(
		await validation.evaluate(
			(region) => region.scrollHeight - region.clientHeight,
		),
	).toBeGreaterThan(0);
	const json = preview.getByTestId("plan-json");
	await expect(json).toContainText(plan.name);
	await expect(json).toBeInViewport({ ratio: 0.95 });
	await expect
		.poll(() => preview.evaluate((pane) => pane.getBoundingClientRect().bottom))
		.toBeLessThanOrEqual(640);
	await splitter.dblclick();

	await page.setViewportSize({ width: 1440, height: 220 });
	await expect(preview).toBeHidden();
	await page
		.getByRole("button", {
			name: locale === "ja" ? "プランを表示" : "Show plan",
			exact: true,
		})
		.click();
	const drawer = page.getByRole("dialog");
	const drawerJson = drawer.getByTestId("plan-json");
	await expect(drawerJson).toContainText(plan.name);
	await drawerJson.scrollIntoViewIfNeeded();
	await expect(drawerJson).toBeInViewport({ ratio: 0.75 });
	await page.keyboard.press("Escape");
	await page.setViewportSize({ width: 1440, height: 640 });
	await expect(preview).toBeVisible();
	await expect(json).toContainText(plan.name);
}
