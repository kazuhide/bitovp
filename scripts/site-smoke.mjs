import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { assertUnbrokenWord, runGuideSmoke } from "./guide-smoke.mjs";
import { smokeAdmin } from "./site-smoke-admin.mjs";
import { smokeExperiments } from "./site-smoke-experiments.mjs";
import { smokeLive } from "./site-smoke-live.mjs";
import { smokePresets } from "./site-smoke-presets.mjs";
import { smokeQuality } from "./site-smoke-quality.mjs";
import { smokeSettings } from "./site-smoke-settings.mjs";
import { smokeStorage } from "./site-smoke-storage.mjs";
import { smokeTimeline } from "./site-smoke-timeline.mjs";
import { runVodDraftBrowserPbt } from "./vod-draft-browser-pbt.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = resolve(root, "apps/site/dist");
const capture = process.argv.includes("--capture-screenshots");
const draftPbt = process.argv.find(
	(arg) => arg === "--vod-draft-pbt" || arg.startsWith("--vod-draft-pbt="),
);
const draftPbtLocale = draftPbt?.split("=")[1];
assert(!draftPbt || !capture, "Select screenshot capture or VOD draft PBT");
assert(
	draftPbtLocale === undefined || ["en", "ja"].includes(draftPbtLocale),
	"Use --vod-draft-pbt=en or --vod-draft-pbt=ja to select one locale",
);
const images = resolve(root, "apps/site/public/screenshots");
const mime = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".svg": "image/svg+xml",
	".json": "application/json",
};

const server = createServer(async (request, response) => {
	try {
		const url = new URL(request.url, "http://localhost");
		if (!url.pathname.startsWith("/bitovp/")) throw new Error("Unknown path");
		const relative = decodeURIComponent(url.pathname.slice("/bitovp/".length));
		const file = await realpath(
			resolve(
				dist,
				relative.endsWith("/")
					? `${relative}index.html`
					: relative || "index.html",
			),
		);
		if (!file.startsWith(`${dist}${sep}`)) throw new Error("Outside site");
		const bytes = await readFile(file);
		response.writeHead(200, {
			"content-type": mime[extname(file)] ?? "application/octet-stream",
		});
		response.end(bytes);
	} catch {
		response.writeHead(404);
		response.end("Not found");
	}
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const address = server.address();
assert(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;
const base = `${origin}/bitovp/`;
const locales = {
	en: {
		path: "",
		browserLocale: "en-US",
		wizardSteps: "Wizard steps",
		sources: /^2\. Sources$/,
		ladder: /^3\. Ladder$/,
		output: /^4\. Output$/,
		packaging: /^5\. Packaging$/,
		encoding: /^6\. Encoding$/,
		review: /^8\. Review$/,
		liveReview: /^8\. Review$/,
		segmentLength: "Segment length (s)",
		scte35Triggers: "SCTE-35 triggers (optional)",
		addScte35Trigger: "Add SCTE-35 trigger",
		firstVideoSettings: "Video 1 settings",
		confirmFlowChange: "Switch",
		cancelFlowChange: "Cancel",
		planJson: "Plan JSON",
		useAsInput: "Use as input",
		exportAudioOnly: "Export audio only",
		inspectSource: "Inspect source tracks",
		close: "Close",
		summary: "Show summary",
		manual: "Enter manually",
		liveTimeline: "Broadcast timeline",
		timeline: "Edit on timeline",
		addSample: "Add big-buck-bunny-10s.mp4 to sequence",
		trimEnd: /^Trim end,/,
		feederDiagnostics: "Diagnostics",
		analysisLanguage: "Analysis language",
		bunnyScene: "Morning in the meadow",
		editClips: "Edit clips",
		clipLength: "Length (s)",
		saveDraft: "Save draft",
		draftSaved: "Draft saved",
		restoreDraft: "Restore",
		reviseProposal: "Revise this proposal",
		captionsTab: "Captions & titles",
		captionLanguage: "Caption display language",
		captionLanguageHelp: /Switch between saved original captions/,
		createVod: "Create demo job",
		createLive: "Create demo channel",
		reset: "Reset demo",
		vodName: "My demo VOD encoding",
		liveName: "My demo Live channel",
	},
	ja: {
		path: "ja/",
		browserLocale: "ja-JP",
		wizardSteps: "ウィザードのステップ",
		sources: /^2\. ソース$/,
		ladder: /^3\. ラダー$/,
		output: /^4\. 出力$/,
		packaging: /^5\. パッケージング$/,
		encoding: /^6\. エンコーディング$/,
		review: /^8\. 確認$/,
		liveReview: /^8\. 確認$/,
		segmentLength: "セグメント長 (秒)",
		scte35Triggers: "SCTE-35 トリガー（任意）",
		addScte35Trigger: "SCTE-35 トリガーを追加",
		firstVideoSettings: "映像 1 の詳細設定",
		confirmFlowChange: "切り替える",
		cancelFlowChange: "キャンセル",
		planJson: "プラン JSON",
		useAsInput: "入力に使う",
		exportAudioOnly: "音声のみ書き出す",
		inspectSource: "入力の音声トラックを検査",
		close: "閉じる",
		summary: "概要を表示",
		manual: "手入力する",
		liveTimeline: "配信タイムライン",
		timeline: "タイムラインで編集",
		addSample: "big-buck-bunny-10s.mp4をタイムラインへ追加",
		trimEnd: /^終了を調整,/,
		feederDiagnostics: "診断",
		analysisLanguage: "解析言語",
		bunnyScene: "草原の朝",
		editClips: "クリップを編集",
		clipLength: "長さ（秒）",
		saveDraft: "下書きを保存",
		draftSaved: "保存済み",
		restoreDraft: "復元",
		reviseProposal: "編集案を作り直す",
		captionsTab: "字幕・タイトル",
		captionLanguage: "字幕の表示言語",
		captionLanguageHelp: /保存済みの原語と日本語訳を切り替えます/,
		createVod: "デモジョブを作成",
		createLive: "デモチャンネルを作成",
		reset: "デモを初期状態に戻す",
		vodName: "日本語デモの VOD エンコード",
		liveName: "日本語デモの Live チャンネル",
	},
};
const unexpected = [];
const browser = await chromium.launch({ headless: true });
let page;

async function createContext(options, diagnostics = unexpected) {
	const context = await browser.newContext({
		viewport: { width: 1680, height: 1120 },
		reducedMotion: "reduce",
		...options,
	});
	await context.route("**/*", async (route) => {
		const url = new URL(route.request().url());
		if (url.origin !== origin || url.pathname.startsWith("/api/")) {
			diagnostics.push(
				`Unexpected network request: ${url.origin}${url.pathname}`,
			);
			return route.abort();
		}
		return route.continue();
	});
	return context;
}

async function dragBy(page, locator, dx) {
	await locator.scrollIntoViewIfNeeded();
	const bounds = await locator.boundingBox();
	assert(bounds, "The drag control must be visible");
	const x = bounds.x + bounds.width / 2;
	const y = bounds.y + bounds.height / 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + dx, y, { steps: 8 });
	await page.mouse.up();
}

async function tryVodTimeline(page, copy) {
	await page.getByRole("button", { name: copy.timeline, exact: true }).click();
	const add = page.getByRole("button", { name: copy.addSample, exact: true });
	await add.click();
	const clips = page.locator('[data-clip-track="video"]');
	await expect(clips).toHaveCount(1);
	const firstId = await clips.first().getAttribute("data-clip-id");
	await clips.first().press("Enter");
	const trimEnd = clips.first().locator("..").getByRole("slider", {
		name: copy.trimEnd,
	});
	const initialEnd = Number(await trimEnd.getAttribute("aria-valuenow"));
	assert.equal(initialEnd, 10_000);
	const firstBounds = await clips.first().boundingBox();
	assert(firstBounds && firstBounds.width > 30);
	await dragBy(page, trimEnd, -firstBounds.width / 4);
	await expect
		.poll(async () => Number(await trimEnd.getAttribute("aria-valuenow")))
		.toBeLessThan(initialEnd);

	await add.click();
	await expect(clips).toHaveCount(2);
	const secondId = await clips.nth(1).getAttribute("data-clip-id");
	assert(firstId && secondId && firstId !== secondId);
	await clips.first().scrollIntoViewIfNeeded();
	const from = await clips.first().boundingBox();
	const to = await clips.nth(1).boundingBox();
	assert(from && to);
	await dragBy(
		page,
		clips.first(),
		to.x + to.width * 0.85 - from.x - from.width / 2,
	);
	await expect(clips.first()).toHaveAttribute("data-clip-id", secondId);
	await expect(clips.nth(1)).toHaveAttribute("data-clip-id", firstId);
	await expect(page.locator(".demo-notice")).toHaveCount(0);
}

async function expectStill(container, file) {
	const image = container.locator(`img[src="/bitovp/demo-stills/${file}.jpg"]`);
	await expect(image).toBeVisible();
	await image.evaluate((element) => element.decode());
}

async function tryFileQc(page, localeBase) {
	// A cold deep link used to flash the landing page, then repeatedly
	// fetch a VMAF report named "files" and show its error state.
	await page.addInitScript(() => {
		if (location.hash !== "#/demo/qc/files") return;
		function checkFrame() {
			if (document.querySelector(".site-landing")?.getClientRects().length)
				window.flashedLanding = true;
			if (!document.querySelector(".demo-workspace"))
				requestAnimationFrame(checkFrame);
		}
		requestAnimationFrame(checkFrame);
	});
	await page.goto(`${localeBase}#/demo/qc/files`);
	await page.reload();
	const main = page.locator("main");
	const rows = main.locator('a[href^="#/demo/qc/files/"]');
	await expect(rows).toHaveCount(3);
	assert.equal(await page.evaluate(() => !!window.flashedLanding), false);
	await expect(main.getByRole("heading", { level: 1 })).toHaveText(
		/^(File QC|ファイル QC)$/,
	);
	await rows.first().click();
	await expectStill(main, "bunny-2-1080");
	const findings = main.locator("ul[aria-label]");
	await findings
		.getByRole("button", { name: /Frozen picture|映像の静止/ })
		.click();
	await expectStill(main, "bunny-5-1080");
	await findings.getByRole("button", { name: /Black frames|黒画面/ }).click();
	await main
		.getByRole("combobox", { name: /Review status|確認状況/ })
		.selectOption("WAIVED");
	await main
		.getByRole("textbox", { name: /Review reason|判断の理由/ })
		.fill("Intentional fade");
	await main.getByRole("button", { name: /^(Save|保存)$/ }).click();
	await expect(
		main.getByText(/Saved · Black frames|保存済み · 黒画面/),
	).toBeVisible();
	await expect(
		page.locator('.demo-notice,main [role="alert"],main video'),
	).toHaveCount(0);
	await main.locator('a[href="#/demo/qc/files"]').click();
	await expect(rows).toHaveCount(3);
	await rows.nth(1).click();
	await expectStill(main, "bunny-1-1080");
	await expect(
		main.getByRole("heading", { name: /Automatic remediation|自動前処理/ }),
	).toBeVisible();
	await expect(
		main.getByRole("combobox", { name: /Remediation recipe|処理の種類/ }),
	).toHaveCount(1);
	await main.locator('a[href="#/demo/qc/files"]').click();
	await main.locator('a[href="#/demo/qc/profiles"]').click();
	await expect(
		main.getByText(/^(Read-only|読み取り専用)$/).first(),
	).toBeVisible();
}

async function tryQualityComparison(page) {
	const vmaf = page.getByRole("tabpanel", { name: "VMAF" });
	await expect(vmaf.locator("path[data-violin]")).toHaveCount(3);
	await expectStill(vmaf, "bunny-3-1080");
	await expectStill(vmaf, "bunny-3-360");
	const slider = vmaf.getByRole("slider", {
		name: /Selected frame|選択フレーム/,
	});
	await slider.press("Home");
	await expectStill(vmaf, "bunny-1-1080");
	await slider.press("End");
	await vmaf
		.getByRole("combobox", { name: /Rendition B|レンディション B/ })
		.selectOption("720");
	await expectStill(vmaf, "bunny-5-720");
	const psnr = vmaf.getByRole("button", { name: /PSNR/ });
	await psnr.click();
	await expect(psnr).toHaveAttribute("aria-pressed", "true");
	await page.getByRole("tab", { name: "CAMBI" }).click();
	const cambi = page.getByRole("tabpanel", { name: "CAMBI" });
	await expectStill(cambi, "bunny-5-360");
	await expect(cambi.getByRole("img", { name: /CAMBI/ })).toHaveCount(3);
	await expect(
		page.locator('.demo-notice,main [role="alert"],main video'),
	).toHaveCount(0);
	await page.getByRole("tab", { name: "VMAF" }).click();
}

async function tryLibraryDemo(page, locale, copy) {
	await page.evaluate(() => {
		const url = new URL(window.location.href);
		url.searchParams.set("source", "guide");
		window.history.replaceState(window.history.state, "", url);
	});
	await page.locator('a[href="#/demo/library"]:visible').click();
	const content = page.getByRole("heading", {
		name: "Big Buck Bunny",
		exact: true,
	});
	await expect(content).toBeVisible();
	await expect(
		page.getByRole("heading", { name: "Harbor at Sunrise" }),
	).toBeVisible();
	await expect(
		page.getByRole("heading", { name: "Studio Interview" }),
	).toBeVisible();
	await page.getByRole("searchbox").fill("Big Buck Bunny");
	await expect(
		page.getByRole("heading", { name: "Harbor at Sunrise" }),
	).toHaveCount(0);
	assert.match(new URL(page.url()).hash, /^#\/demo\/library\?/);
	const hash = new URL(page.url()).hash;
	const other = locale === "en" ? "ja" : "en";
	const languageLink = (value) =>
		page.locator(`a[hreflang="${value}"]:visible`).first();
	const localeUrl = (value) =>
		`/bitovp/${locales[value].path}?source=guide${hash}`;
	await expect(languageLink(other)).toHaveAttribute("href", localeUrl(other));
	await languageLink(other).click();
	await expect(page).toHaveURL(new URL(localeUrl(other), page.url()).href);
	await expect(page.getByRole("searchbox")).toHaveValue("Big Buck Bunny");
	await languageLink(locale).click();
	await expect(page).toHaveURL(new URL(localeUrl(locale), page.url()).href);
	await content.click();
	const language = page.getByRole("combobox", { name: copy.analysisLanguage });
	await expect(language).toHaveValue(locale);
	const main = page.locator("main");
	await expectStill(main, "bunny-1-1080");
	await main.locator("figure input[type=checkbox]").check();
	await expect(main.locator("[data-subject-box]")).toBeVisible();
	await expect(main.locator('button[data-ad-opportunity="true"]')).toHaveCount(
		1,
	);
	await main.locator("button[data-ad-opportunity]").nth(1).click();
	await expectStill(main, "bunny-3-1080");
	await main
		.getByRole("button", { name: /^00:00:12\.000/ })
		.first()
		.click();
	await expectStill(main, "bunny-4-1080");
	await language.selectOption(other);
	await expectStill(main, "bunny-4-1080");
	await language.selectOption(locale);
	await main.locator("button[data-ad-opportunity]").first().click();
	await expect(
		page.getByText(copy.bunnyScene, { exact: false }).first(),
	).toBeVisible();
	await page.getByRole("link", { name: copy.editClips, exact: true }).click();
	const seeded = page.getByRole("link", {
		name: "Big Buck Bunny · Sample cut",
		exact: true,
	});
	await seeded.click();
	const length = page.getByRole("spinbutton", {
		name: copy.clipLength,
		exact: true,
	});
	await expect.poll(async () => Number(await length.inputValue())).toBe(5);
	await length.fill("4");
	await length.press("Enter");
	const save = page.getByRole("button", { name: copy.saveDraft, exact: true });
	await expect(save).toBeEnabled();
	await save.click();
	await expect(page.getByText(copy.draftSaved, { exact: true })).toBeVisible();
	await page.goBack();
	await seeded.click();
	await expect.poll(async () => Number(await length.inputValue())).toBe(4);
	await expect(
		page.getByRole("button", { name: copy.reviseProposal, exact: true }),
	).toHaveCount(0);
	await page
		.getByRole("button", { name: copy.captionsTab, exact: true })
		.click();
	await expect(
		page.locator('main input[type="file"][accept="image/png"]'),
	).toHaveCount(0);
	await page.locator('a[href="#/demo/library"]:visible').click();
	await page
		.getByRole("heading", { name: "Studio Interview", exact: true })
		.click();
	await page.getByRole("link", { name: copy.editClips, exact: true }).click();
	await page
		.getByRole("link", { name: "Studio Interview · Sample cut", exact: true })
		.click();
	await page
		.getByRole("button", { name: copy.captionsTab, exact: true })
		.click();
	await page
		.getByRole("button", { name: new RegExp(copy.captionLanguage) })
		.click();
	await expect(page.getByText(copy.captionLanguageHelp)).toBeVisible();
	await expect(
		page.getByText(copy.reviseProposal, { exact: false }),
	).toHaveCount(0);
	await expect(page.locator(".demo-notice")).toHaveCount(0);
}

async function runLocale(locale, copy) {
	const localeBase = `${base}${copy.path}`;
	const context = await createContext({ locale: copy.browserLocale });
	page = await context.newPage();
	page.setDefaultTimeout(15_000);
	page.setDefaultNavigationTimeout(15_000);
	page.on("pageerror", (error) => unexpected.push(error.message));
	page.on("console", (message) => {
		if (
			message.type() === "error" &&
			!(capture && message.text().includes("404"))
		)
			unexpected.push(message.text());
	});
	const visit = async (path) => {
		await page.goto(`${localeBase}#/demo${path === "/" ? "" : path}`);
		await page.locator("main h1").first().waitFor();
		assert.equal(await page.locator("html").getAttribute("lang"), locale);
	};
	const step = (name) =>
		page
			.getByRole("navigation", { name: copy.wizardSteps, exact: true })
			.getByRole("button", { name })
			.click();
	const waitForWizardAutosave = (kind, slot, markers) =>
		page.waitForFunction(
			({ suffix, markers }) =>
				Object.keys(sessionStorage).some((key) => {
					if (
						!key.startsWith("bitovp.pages-demo.ui:bitovp.wizard-draft:") ||
						!key.endsWith(suffix)
					)
						return false;
					const saved = sessionStorage.getItem(key);
					return saved && markers.every((marker) => saved.includes(marker));
				}),
			{ suffix: `,${JSON.stringify(kind)},${JSON.stringify(slot)}]`, markers },
		);
	const restoreWizardDraft = () =>
		page.getByRole("button", { name: copy.restoreDraft, exact: true }).click();
	const closePicker = async () => {
		const dialog = page.getByRole("dialog");
		await dialog.waitFor();
		await dialog.getByRole("button", { name: copy.close, exact: true }).click();
	};
	const switchLocales = async () => {
		const routeHash = new URL(page.url()).hash;
		for (const candidate of [locale === "en" ? "ja" : "en", locale]) {
			await page.locator(`a[hreflang="${candidate}"]`).first().click();
			await page.waitForURL(`${base}${locales[candidate].path}${routeHash}`);
			await page.locator("main h1").first().waitFor();
			assert.equal(await page.locator("html").getAttribute("lang"), candidate);
		}
	};
	const screenshot = async (name) => {
		await page.evaluate(() => document.fonts.ready);
		assert.equal(
			await page.locator(".demo-notice").count(),
			0,
			`Opening the ${locale} ${name} screen must not report an unsupported operation`,
		);
		if (!capture) return;
		await page.mouse.move(0, 0);
		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement)
				document.activeElement.blur();
		});
		await page.screenshot({
			path: resolve(images, locale, name),
			animations: "disabled",
		});
	};
	if (capture) await mkdir(resolve(images, locale), { recursive: true });

	if (!capture) {
		await page.goto(localeBase);
		await page.getByRole("heading", { level: 1 }).waitFor();
		assert.equal(await page.locator("html").getAttribute("lang"), locale);
		assert.match(await page.title(), /^bitovp\b/);
		assert.equal(
			await page.locator('link[rel="canonical"]').getAttribute("href"),
			`https://kazuhide.github.io/bitovp/${copy.path}`,
		);
		for (const [candidate, target] of Object.entries(locales)) {
			assert.equal(
				await page
					.locator(`link[rel="alternate"][hreflang="${candidate}"]`)
					.getAttribute("href"),
				`https://kazuhide.github.io/bitovp/${target.path}`,
			);
		}
		const bodyText = await page.locator(".site-landing").innerText();
		assert.deepEqual(
			bodyText.match(/\bbitovp\b/gi),
			bodyText.match(/\bbitovp\b/g),
			"Display branding is lowercase",
		);
		if (locale === "ja") {
			assert.match(bodyText, /[\u3040-\u30ff\u4e00-\u9fff]/);
			assert.match(await page.title(), /[\u3040-\u30ff\u4e00-\u9fff]/);
			assert.equal(
				bodyText.match(/掲載画面の数値・設定はデモ用の表示例です。/g)?.length,
				1,
			);
			const captions = await page
				.locator(".landing-screenshot figcaption")
				.allTextContents();
			assert.equal(captions.length, 6);
			for (const caption of captions)
				assert.doesNotMatch(caption, /サンプル|デモ用|ではありません/);
			for (const feature of [
				"ファイル QC",
				"作業指示の一括取り込み",
				"出力比較",
				"疑似ライブ",
			])
				assert(
					bodyText.includes(feature),
					`Missing Japanese feature: ${feature}`,
				);
			assert.doesNotMatch(bodyText, /擬似ライブ/);
		}
		const brokenImages = await page
			.locator(".site-landing img")
			.evaluateAll(async (nodes) => {
				for (const node of nodes) node.loading = "eager";
				await Promise.all(nodes.map((node) => node.decode().catch(() => {})));
				return nodes
					.filter((node) => !node.naturalWidth)
					.map((node) => node.getAttribute("src"));
			});
		assert.deepEqual(brokenImages, [], "All documented screenshots must load");
		assert.equal(await page.locator(".site-landing img").count(), 6);
		const imageSources = await page
			.locator(".site-landing img")
			.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("src")));
		for (const source of imageSources)
			assert(
				source.includes(`/screenshots/${locale}/`),
				`The ${locale} guide must use its own GUI screenshots`,
			);
		for (const width of [320, 390, 768, 1024, 1440]) {
			await page.setViewportSize({ width, height: 960 });
			const hero = await page
				.locator(".landing-hero-screenshot img")
				.boundingBox();
			const lead = await page.locator(".landing-lead").boundingBox();
			const note = await page.locator(".landing-intro-note").boundingBox();
			assert(lead && hero && note);
			assert(
				width >= 1024
					? hero.x >= lead.x + lead.width &&
							hero.y < lead.y + lead.height &&
							hero.y + hero.height > lead.y
					: hero.y >= note.y + note.height,
				`${locale} hero layout at ${width}px`,
			);
			if (width >= 768) {
				for (const id of ["vod", "live"]) {
					const gap = await page.locator(`#${id}`).evaluate((label, ja) => {
						const text = document.createRange();
						text.selectNodeContents(label);
						const edge = (ja ? text : label).getBoundingClientRect().right;
						return label.nextElementSibling.getBoundingClientRect().left - edge;
					}, locale === "ja");
					assert(
						gap >= 12 && gap <= (locale === "ja" ? 112 : 56),
						`${locale} ${id} gap at ${width}px: ${gap}`,
					);
				}
			}
			if (locale === "ja") {
				await assertUnbrokenWord(
					page.locator(".landing-intro h1"),
					"エンコーダー",
					width,
				);
			}
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
				`${locale} landing overflows at ${width}px`,
			);
		}
		await page.keyboard.press("Tab");
		assert(
			await page
				.locator("a[href='#landing-main']")
				.evaluate((node) => node === document.activeElement),
			"Skip navigation is keyboard reachable",
		);
		const otherLocale = locale === "en" ? "ja" : "en";
		await page
			.locator(`.site-landing a[hreflang="${otherLocale}"]`)
			.first()
			.click();
		await page.waitForURL(`${base}${locales[otherLocale].path}`);
		assert.equal(await page.locator("html").getAttribute("lang"), otherLocale);
		const noJs = await createContext({
			javaScriptEnabled: false,
			locale: copy.browserLocale,
		});
		const plainPage = await noJs.newPage();
		await plainPage.goto(localeBase);
		await plainPage.getByRole("heading", { level: 1 }).waitFor();
		assert.equal(await plainPage.locator("html").getAttribute("lang"), locale);
		assert.equal(
			await plainPage.locator(".site-landing").innerText(),
			bodyText,
			"The full guide is readable without JavaScript",
		);
		await noJs.close();
		console.log(
			`PASS (${locale}): Six localized screenshots, responsive landing, keyboard navigation, language links, and pre-rendered HTML.`,
		);
	}
	await page.setViewportSize({ width: 1680, height: 1120 });

	await tryFileQc(page, localeBase);
	console.log(
		`PASS (${locale}): File QC direct link, stills, reviews and profiles.`,
	);
	await visit("/");
	await page
		.getByText("Demo account (simulated)", { exact: true })
		.first()
		.waitFor();
	const samples = await page.evaluate(async () => {
		const get = async (path) => (await fetch(path)).json();
		return {
			jobs: await get("/api/encoding-jobs"),
			channels: await get("/api/live-channels"),
			quality: await get("/api/vmaf-jobs"),
			accounts: await get("/api/bitmovin-accounts"),
			credentials: await get("/api/credentials"),
		};
	});
	const first = (value) => (Array.isArray(value) ? value : value.items)[0];
	const jobId = first(samples.jobs).id;
	const channelId = first(samples.channels).id;
	const qualityId = first(samples.quality).id;
	const accountId = first(samples.accounts).id;
	const credentialId = first(samples.credentials).id;
	await page.locator(".recharts-surface").first().waitFor();
	await screenshot("dashboard.png");
	await page.locator("a[href='#page-content']").press("Enter");
	assert(
		page.url().endsWith("#/demo"),
		"The app skip link preserves the demo route",
	);
	assert(
		await page
			.locator("#page-content")
			.evaluate((node) => node === document.activeElement),
		"The app skip link focuses main content",
	);
	const updatedCap = await page.evaluate(async (id) => {
		const response = await fetch(`/api/live-channels/${id}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ maxRunMinutes: 30 }),
		});
		return response.status;
	}, channelId);
	assert.ok(updatedCap >= 200 && updatedCap < 300);
	await expect(page.locator(".demo-notice")).toHaveCount(0);
	if (locale === "ja") {
		await expect(page.locator(".demo-limits")).toContainText(
			"稼働時間の上限設定",
		);
		await expect(page.locator(".demo-banner")).toContainText(
			"サンプルデータによるデモです。実際のエンコードは行いません。",
		);
	}

	await visit(`/vod/jobs/${jobId}`);
	await page.getByText("FINISHED", { exact: true }).first().waitFor();
	await screenshot("vod-job.png");
	await page.reload();
	await page.locator("main h1").first().waitFor();
	assert(page.url().includes(jobId), "A detail link survives reload");
	await switchLocales();

	await visit(`/vod/new?from=${jobId}`);
	await step(copy.ladder);
	await page
		.getByText("inputs.0.credentialId: Invalid input", { exact: true })
		.waitFor({ state: "hidden" });
	await page
		.getByRole("button", { name: new RegExp(`${copy.firstVideoSettings}$`) })
		.click();
	await expect(page.locator("#wz-v-0-h264-level")).toBeVisible();
	await screenshot("vod-settings.png");
	await switchLocales();
	await step(copy.sources);
	await tryVodTimeline(page, copy);
	console.log(
		`PASS (${locale}): VOD sample clips are placed, trimmed and reordered by pointer.`,
	);

	await visit(`/live/${channelId}`);
	await page.getByText("RUNNING", { exact: true }).first().waitFor();
	await page
		.getByRole("img", { name: copy.liveTimeline, exact: true })
		.locator(".recharts-surface")
		.waitFor();
	await screenshot("live-monitoring.png");
	await page.locator('a[href="#/demo/live/feeders"]:visible').click();
	const feeder = page.locator('main a[href^="#/demo/live/feeders/"]').first();
	await feeder.click();
	await page
		.getByRole("button", { name: copy.feederDiagnostics, exact: true })
		.click();
	await expect(page.getByText(/\[demo\] RTMP input connected/)).toBeVisible();
	await expect(page.locator(".demo-notice")).toHaveCount(0);
	console.log(
		`PASS (${locale}): Opened pseudo-live diagnostic logs from the feed list.`,
	);
	await tryLibraryDemo(page, locale, copy);
	console.log(
		`PASS (${locale}): Opened sample AISA results, edited a clip and reopened its saved draft.`,
	);
	await visit("/presets?tab=samples");
	await page.locator('a[href="#/demo/live/new?preset=cmaf-abr"]').click();
	await expect(page.locator("#lw-name")).toHaveValue("CMAF ABR");
	await step(copy.ladder);
	await expect(page.locator("#lw-v-0-height")).toHaveValue("720");
	await expect(page.locator("#lw-v-1-height")).toHaveValue("360");
	await step(copy.output);
	await page
		.locator("#lw-out-cred")
		.selectOption("de000000-0000-4000-8000-000000000402");
	await visit(`/live/new?from=${channelId}`);
	await step(copy.ladder);
	await screenshot("live-settings.png");
	await visit(`/qc/${qualityId}`);
	await page.locator(".recharts-surface").first().waitFor();
	await expectStill(page, "bunny-3-360");
	await expectStill(page, "bunny-3-1080");
	await screenshot("quality.png");
	await tryQualityComparison(page);
	for (const format of ["JSON", "CSV"]) {
		const result = page.waitForEvent("download");
		await page.getByRole("link", { name: format, exact: true }).first().click();
		const download = await result;
		assert.equal(
			download.suggestedFilename(),
			`demo-report.${format.toLowerCase()}`,
		);
		assert((await readFile(await download.path())).length > 0);
	}
	await visit("/qc");
	await page
		.getByText("Illustrative quality report · Big Buck Bunny", { exact: true })
		.first()
		.waitFor();

	await visit("/vod/new");
	await page.locator("#wz-name").fill(copy.vodName);
	await page.locator("#wz-account").selectOption(accountId);
	await step(copy.sources);
	await page.locator("#wz-in-0-cred").selectOption(credentialId);
	await closePicker();
	await page.locator("#wz-in-0-bucket").fill("demo-media");
	await page.locator("#wz-in-0-path").fill("bbb-10s.mp4");
	await step(copy.ladder);
	const bitrate = page.locator("#wz-v-0-bitrate");
	await bitrate.fill("12000000");
	const ladderViewport = page.viewportSize();
	assert(ladderViewport);
	for (const width of [1440, 390]) {
		await page.setViewportSize({ ...ladderViewport, width });
		const { room, textWidth, pageWidth } = await bitrate.evaluate(
			async (input) => {
				await document.fonts.ready;
				await new Promise(requestAnimationFrame);
				const style = getComputedStyle(input);
				const context = document.createElement("canvas").getContext("2d");
				if (!context) throw new Error("Could not measure the bitrate text");
				context.font = style.font;
				return {
					room:
						input.clientWidth -
						parseFloat(style.paddingLeft) -
						parseFloat(style.paddingRight),
					textWidth: context.measureText(input.value).width,
					pageWidth: document.documentElement.scrollWidth,
				};
			},
		);
		// Chromium's native number stepper also needs space inside the input.
		assert(room >= textWidth + 16, `${locale} VOD bitrate clips at ${width}px`);
		assert(pageWidth <= width, `${locale} VOD ladder overflows at ${width}px`);
	}
	await page.setViewportSize(ladderViewport);
	await page.locator("#wz-v-0-height").fill("720");
	await bitrate.fill("1500000");
	await step(copy.output);
	await page.locator("#wz-out-cred").selectOption(credentialId);
	await closePicker();
	await page.locator("#wz-out-bucket").fill("demo-media");
	await page.getByRole("button", { name: copy.summary, exact: true }).click();
	await page.getByRole("button", { name: copy.manual, exact: true }).click();
	await page.locator("#wz-out-path").fill("my-demo-vod");
	await step(copy.encoding);
	const triggers = page
		.locator("summary")
		.and(page.getByText(copy.scte35Triggers, { exact: true }));
	const addTrigger = triggers.locator("..").getByRole("button", {
		name: copy.addScte35Trigger,
		exact: true,
	});
	await expect(addTrigger).toBeHidden();
	await triggers.press("Enter");
	await expect(addTrigger).toBeVisible();
	await triggers.press("Enter");
	await expect(addTrigger).toBeHidden();

	const analysis = page.locator("#wz-ai-enable");
	await analysis.locator("xpath=ancestor::details[1]/summary").click();
	await analysis.check();
	const advisory = page.locator("#wz-ai-tobacco");
	assert.equal(await advisory.isChecked(), false);
	await advisory.check();
	assert.equal(await advisory.isChecked(), true);
	assert.match(
		await page.locator("#wz-ai-advisories-help").innerText(),
		locale === "en" ? /enabled for your organization/ : /組織でこの機能が有効/,
	);
	await analysis.uncheck();
	assert.equal(await advisory.count(), 0);
	await step(copy.review);
	await page.getByRole("button", { name: copy.createVod, exact: true }).click();
	await page
		.getByRole("heading", { name: copy.vodName, exact: true })
		.waitFor();
	const createdVodUrl = page.url();
	assert(createdVodUrl.includes("#/demo/vod/jobs/"));
	await page.reload();
	await page
		.getByRole("heading", { name: copy.vodName, exact: true })
		.waitFor();
	console.log(
		`PASS (${locale}): VOD form creates a browser-local job; detail survives reload.`,
	);

	// The file-export flow is the same wizard on six steps. The demo opens the flow
	// the URL names and, without one, the flow last chosen in this browser.
	const stepCount = (expected) =>
		page.waitForFunction(
			([label, count]) =>
				document.querySelectorAll(`nav[aria-label="${label}"] button`)
					.length === count,
			[copy.wizardSteps, expected],
		);
	const chooseFlow = async (flow) => {
		await step(/^1\. /);
		await page.locator(`a[href="#/demo/vod/new?flow=${flow}"]`).click();
		const confirm = page.getByRole("dialog").getByRole("button", {
			name: copy.confirmFlowChange,
			exact: true,
		});
		if (await confirm.isVisible()) await confirm.click();
	};
	await visit("/vod/new?flow=file");
	await stepCount(6);
	await page.locator("#wz-name").fill(copy.vodName);
	await step(/^3\. /);
	assert.equal(await page.locator("#wz-file-0-kind").inputValue(), "MP4");
	assert.equal(
		await page.locator("#wz-file-0-name").inputValue(),
		`${copy.vodName}.mp4`,
	);
	// A name that follows the job takes the extension of the container chosen.
	await page.locator("#wz-file-0-kind").selectOption("PROGRESSIVE_TS");
	assert.equal(
		await page.locator("#wz-file-0-name").inputValue(),
		`${copy.vodName}.ts`,
	);
	// The fifth step is the wizard's Encoding step: AI Scene Analysis is there, and
	// the Per-Title configuration, which acts on the ladder, is not.
	await step(/^5\. /);
	await page.locator("#wz-ai-enable").waitFor({ state: "attached" });
	assert.equal(await page.locator("#wz-pt-h264-enable").count(), 0);
	await waitForWizardAutosave("vod", "new:file", ['"kind":"PROGRESSIVE_TS"']);
	await chooseFlow("streaming");
	await stepCount(8);
	await chooseFlow("file");
	await stepCount(6);
	await expect(page.locator("#wz-name")).toHaveValue(copy.vodName);
	const switchedUrl = new URL(page.url());
	assert.equal(switchedUrl.pathname, new URL(localeBase).pathname);
	assert.equal(switchedUrl.hash, "#/demo/vod/new?flow=file");
	const reloadedFlow = await page.reload();
	assert.equal(reloadedFlow?.status(), 200);
	await stepCount(6);
	await visit("/vod/new");
	await stepCount(6);
	// Leave this browser on the flow the rest of the run was written for. Eight
	// steps with no flow in the URL is the choice replacing the one remembered
	// before it, and not the flow a first visit opens.
	await chooseFlow("streaming");
	await stepCount(8);
	await visit("/vod/new");
	await stepCount(8);
	console.log(
		`PASS (${locale}): the file-export flow opens on six steps and the chosen flow is remembered.`,
	);

	// End the previous wizard before removing its drafts. A pending restore
	// offer would prevent the next wizard from autosaving its new edits.
	await visit("/");
	await expect(page.locator("#wz-name")).toHaveCount(0);
	await page.evaluate(async () => {
		const { organizationId, effectiveUserId } = await (
			await fetch("/api/auth/session")
		).json();
		for (const slot of ["new", "new:file"]) {
			const key = `bitovp.pages-demo.ui:bitovp.wizard-draft:${JSON.stringify([organizationId, effectiveUserId, "vod", slot])}`;
			sessionStorage.removeItem(key);
			sessionStorage.removeItem(`${key}:working`);
		}
	});
	await visit("/vod/new?flow=streaming");
	await stepCount(8);

	// A simulated inspection re-renders the demo shell, even though the
	// flow change only replaced the address of the currently mounted wizard.
	const draftBitrate = "1750000";
	await page.locator("#wz-name").fill(copy.vodName);
	await page.locator("#wz-account").selectOption(accountId);
	await step(copy.ladder);
	await bitrate.fill(draftBitrate);
	await chooseFlow("file");
	await stepCount(6);
	await step(copy.sources);
	await page.locator("#wz-in-0-cred").selectOption(credentialId);
	const picker = page.getByRole("dialog");
	await picker.locator("#picker-bucket").selectOption("demo-media");
	await picker.getByRole("button", { name: "samples/", exact: true }).click();
	await picker
		.getByRole("row", { name: /bbb-10s-1080p\.mp4/ })
		.getByRole("button", { name: copy.useAsInput, exact: true })
		.click();
	const sourcePath = "samples/bbb-10s-1080p.mp4";
	await expect(page.locator("#wz-in-0-path")).toHaveValue(sourcePath);
	await step(/^3\. /);
	await page
		.getByRole("button", { name: copy.exportAudioOnly, exact: true })
		.click();
	const audioMode = page.locator("#wz-audio-mode");
	await audioMode.selectOption("COPY");
	const fileUrl = page.url();
	await page
		.getByRole("button", { name: copy.inspectSource, exact: true })
		.click();
	await expect(page.locator('#wz-copy-track option[value="0"]')).toHaveText(
		"1 · AAC",
	);
	await expect(page.locator(".demo-notice")).toHaveCount(0);
	await expect(audioMode).toHaveValue("COPY");
	assert.equal(page.url(), fileUrl);
	await chooseFlow("streaming");
	await step(copy.ladder);
	await expect(bitrate).toHaveValue(draftBitrate);
	await chooseFlow("file");
	await step(/^3\. /);
	await expect(audioMode).toHaveValue("COPY");
	await step(copy.sources);
	await page.getByRole("button", { name: copy.manual, exact: true }).click();
	await expect(page.locator("#wz-in-0-path")).toHaveValue(sourcePath);
	await waitForWizardAutosave("vod", "new:file", [sourcePath, '"mode":"COPY"']);
	await waitForWizardAutosave("vod", "new", [`"bitrate":${draftBitrate}`]);
	await context.addCookies([
		{
			name: "bitovp-vod-flow",
			value: "streaming",
			domain: new URL(localeBase).hostname,
			path: "/",
		},
	]);
	assert.equal((await page.reload())?.status(), 200);
	await stepCount(6);
	assert.equal(page.url(), fileUrl);
	await restoreWizardDraft();
	await step(/^3\. /);
	await expect(audioMode).toHaveValue("COPY");
	await step(copy.sources);
	await page.getByRole("button", { name: copy.manual, exact: true }).click();
	await expect(page.locator("#wz-in-0-path")).toHaveValue(sourcePath);
	await chooseFlow("streaming");
	await stepCount(8);
	await restoreWizardDraft();
	await step(copy.ladder);
	await expect(bitrate).toHaveValue(draftBitrate);
	console.log(
		`PASS (${locale}): file and streaming VOD drafts restore independent settings after reload.`,
	);

	await visit("/live/new");
	await page.locator("#lw-name").fill(copy.liveName);
	await page.locator("#lw-account").selectOption(accountId);
	await step(copy.sources);
	await page.locator("#lw-input-kind").selectOption("RTMP");
	const inputList = page.locator("#lw-rtmp-choice-list");
	await expect(inputList).toHaveValue("");
	await inputList.selectOption({ label: "Studio B" });
	const selectedInput = await inputList.inputValue();
	assert(selectedInput);
	await step(copy.ladder);
	await page.locator("#lw-v-0-width").fill("1280");
	await page.locator("#lw-v-0-height").fill("720");
	await page.locator("#lw-v-0-bitrate").fill("1500000");
	await step(copy.output);
	await page.locator("#lw-out-cred").selectOption(credentialId);
	await closePicker();
	await page.locator("#lw-out-bucket").fill("demo-media");
	await page.locator("#lw-out-base").fill("my-demo-live");
	await step(copy.sources);
	await page.locator("#lw-streamkey").fill("demoStream");

	const liveViewport = page.viewportSize();
	assert(liveViewport);
	const mobileWidth = 390;
	const duration = (rendition) =>
		page
			.getByRole("region", { name: rendition, exact: true })
			.getByRole("spinbutton", { name: copy.segmentLength, exact: true });
	const videoDuration = duration("v720");
	const audioDuration = duration("a128");
	await page.setViewportSize({ ...liveViewport, width: mobileWidth });
	await step(copy.packaging);
	await videoDuration.fill("2");
	await expect(audioDuration).toHaveValue("");
	await audioDuration.fill("4");
	assert(
		(await page.evaluate(() => document.documentElement.scrollWidth)) <=
			mobileWidth,
		`${locale} Live packaging overflows at ${mobileWidth}px`,
	);
	await step(copy.encoding);
	await step(copy.liveReview);

	const livePlan = page.getByTestId("live-plan-json");
	await expect(livePlan).toBeVisible();
	assert.equal(
		JSON.parse(await livePlan.textContent()).liveInput.inputId,
		selectedInput,
	);
	assert.deepEqual(
		Object.fromEntries(
			JSON.parse(await livePlan.textContent()).muxings.map(
				({ streamKey, segmentLength }) => [streamKey, segmentLength],
			),
		),
		{ v720: 2, a128: 4 },
	);
	await step(copy.packaging);
	await expect(videoDuration).toHaveValue("2");
	await expect(audioDuration).toHaveValue("4");
	await waitForWizardAutosave("live", "new", [
		'"segmentLength":2',
		'"segmentLength":4',
	]);
	assert.equal((await page.reload())?.status(), 200);
	await restoreWizardDraft();
	await step(copy.packaging);
	await expect(videoDuration).toHaveValue("2");
	await expect(audioDuration).toHaveValue("4");
	await step(copy.sources);
	const streamKey = page.locator("#lw-streamkey");
	await expect(streamKey).toHaveValue("");
	await expect(inputList).toHaveValue(selectedInput);
	await streamKey.fill("demoStream");
	await page.setViewportSize(liveViewport);
	await step(copy.liveReview);
	await page
		.getByRole("button", { name: copy.createLive, exact: true })
		.click();
	await page
		.getByRole("heading", { name: copy.liveName, exact: true })
		.waitFor();
	assert(page.url().includes("#/demo/live/"));
	console.log(
		`PASS (${locale}): Live form restores independent muxing durations after reload and creates the channel offline.`,
	);
	await page.evaluate(async () => {
		const identity = await (await fetch("/api/auth/session")).json();
		localStorage.setItem(
			`bitovp.wizard-draft:${JSON.stringify([identity.organizationId, identity.effectiveUserId, "vod", "new"])}`,
			"{}",
		);
		localStorage.setItem("unrelated-demo-smoke-marker", "preserve");
	});
	await page.getByRole("button", { name: copy.reset, exact: true }).click();
	await page
		.getByText("Demo account (simulated)", { exact: true })
		.first()
		.waitFor();
	assert(page.url().endsWith("#/demo"));
	assert(
		await page.evaluate(
			() =>
				localStorage.getItem("unrelated-demo-smoke-marker") === "preserve" &&
				!Object.keys(localStorage).some((key) =>
					key.startsWith("bitovp.wizard-draft:"),
				),
		),
		"Reset clears only demo drafts and returns to the dashboard",
	);
	console.log(
		`PASS (${locale}): Report downloads stay local; resetting does not remove unrelated browser data.`,
	);
	if (!capture) {
		const setGpu = async (enabled) => {
			const label = page.locator(".demo-mode label").nth(enabled ? 0 : 1);
			await label.click();
			await expect(label.locator("input")).toBeChecked();
		};
		await page.evaluate(() => {
			sessionStorage.setItem("unrelated-demo-smoke-marker", "preserve");
		});
		const denyMedia = () => {
			new MutationObserver((records) => {
				for (const record of records)
					for (const el of record.addedNodes) {
						if (
							el instanceof Element &&
							(el.matches("video,audio") || el.querySelector("video,audio"))
						)
							console.error("A real media player was mounted");
					}
			}).observe(document, { subtree: true, childList: true });
			window.addEventListener("bitovp:demo-limitation", () =>
				console.error("Unexpected unsupported demo operation"),
			);
		};
		await page.addInitScript(denyMedia);
		await page.evaluate(denyMedia);
		for (const scenario of [
			smokeTimeline,
			smokeSettings,
			smokeLive,
			smokeQuality,
			smokeStorage,
			smokePresets,
			smokeExperiments,
			smokeAdmin,
		]) {
			await scenario({ page, visit, locale, setGpu });
			await setGpu(false);
			await Promise.all([
				page.waitForEvent("load"),
				page.getByRole("button", { name: copy.reset, exact: true }).click(),
			]);
			await expect(page.locator('.demo-mode [value="gpu"]')).toBeChecked();
			await expect(page.locator("main h1").first()).toBeVisible();
			const clean = await page.evaluate(async () => {
				const list = async (path) => await (await fetch(path)).json();
				const jobs = await list("/api/encoding-jobs");
				const rules = await list("/api/watch-rules");
				const templates = await list("/api/presets");
				return {
					jobs: (jobs.items ?? jobs).length,
					templates: templates.length,
					rules: rules.length,
					held: rules[0].objectCounts.ERROR,
					preserved: sessionStorage.getItem("unrelated-demo-smoke-marker"),
					stale: [
						...Object.keys(localStorage),
						...Object.keys(sessionStorage),
					].filter(
						(k) =>
							k.startsWith("bitovp.pages-demo.") ||
							k.startsWith("bitovp.wizard-draft:"),
					),
				};
			});
			assert.deepEqual(clean, {
				jobs: 3,
				templates: 1,
				rules: 1,
				held: 1,
				preserved: "preserve",
				stale: [],
			});
			console.log(
				`PASS (${locale}): ${scenario.name}, reset, no retained changes.`,
			);
		}
	}
	await context.close();
}

try {
	if (!draftPbt) {
		for (const [locale, copy] of Object.entries(locales))
			await runLocale(locale, copy);
	}
	if (!capture) {
		const draftRuns = await Promise.allSettled(
			Object.entries(locales)
				.filter(([locale]) => !draftPbtLocale || draftPbtLocale === locale)
				.map(([locale, copy]) =>
					runVodDraftBrowserPbt({
						createContext,
						base,
						locale,
						copy,
						replay: draftPbt
							? {
									seed: process.env.BITOVP_VOD_DRAFT_SEED,
									path: process.env.BITOVP_VOD_DRAFT_PATH,
								}
							: undefined,
					}),
				),
		);
		for (const draftRun of draftRuns) {
			if (draftRun.status === "rejected") throw draftRun.reason;
		}
		if (!draftPbt) await runGuideSmoke({ createContext, base, unexpected });
	}
	assert.deepEqual(
		unexpected,
		[],
		"No browser errors or real API requests are allowed",
	);
	console.log(
		capture
			? "Captured twelve localized screenshots from the reused application screens."
			: draftPbt
				? "PASS: VOD draft browser properties; no cloud API traffic."
				: "PASS: English and Japanese production site smoke; no cloud API traffic.",
	);
} catch (error) {
	console.error("Browser diagnostics:", unexpected);
	if (page)
		console.error(
			(
				await page
					.locator("body")
					.innerText()
					.catch(() => "")
			).slice(-2500),
		);
	throw error;
} finally {
	await browser.close();
	await new Promise((done) => server.close(done));
}
