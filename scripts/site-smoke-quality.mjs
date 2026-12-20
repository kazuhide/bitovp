import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export async function smokeQuality({ page, visit, locale, setGpu }) {
	const ja = locale === "ja";
	const main = page.locator("main");
	const button = (name, scope = main) =>
		scope.getByRole("button", { name, exact: true });
	const open = button(ja ? "既存ジョブを計測…" : "Measure an existing job…");
	const execution = main.locator("#lab-measure-execution");
	const auto = execution.locator('option[value=":auto"]');
	const metric = main.locator("#lab-measure-metric");
	const model = main.locator("#lab-measure-model");
	const sample = "00000000-0000-4000-8000-000000000102";
	const submit = async () => {
		await main.locator("#lab-measure-job").selectOption(sample);
		await button(ja ? "計測" : "Measure").click();
		const link = main.locator('[role="status"] a[href^="#/demo/qc/"]');
		await link.waitFor();
		const href = await link.getAttribute("href");
		assert.match(href, /^#\/demo\/qc\/[a-f\d-]{36}$/u);
		return href;
	};
	await visit("/qc");
	await setGpu(true);
	await open.click();
	await execution.selectOption(":auto");
	await setGpu(false);
	if ((await open.getAttribute("aria-expanded")) === "false")
		await open.click();
	await auto.waitFor({ state: "detached" });
	assert.equal(await execution.inputValue(), "");
	// A CPU-only tab can submit local CAMBI, remote VMAF and local HDR.
	await metric.selectOption("BANDING");
	const banding = await submit();
	await metric.selectOption("VMAF");
	await execution.selectOption("demo-cloud");
	await main.locator("#lab-measure-budget").fill("2");
	const cloud = await submit();
	await model.selectOption("hdr_vmaf_v1.1.8_3d0h_2160");
	const hdr = await submit();
	await setGpu(true);
	if ((await open.getAttribute("aria-expanded")) === "false")
		await open.click();
	await model.selectOption("vmaf_v0.6.1");
	await execution.selectOption(":auto");
	await metric.selectOption("COMBINED");
	const generated = await submit();
	const row = (href) =>
		main.locator("tr").filter({ has: page.locator(`a[href="${href}"]`) });
	for (const href of [banding, cloud, hdr, generated])
		await row(href).getByText("FINISHED", { exact: true }).waitFor();
	const reports = [
		"#/demo/qc/00000000-0000-4000-8000-000000000701",
		"#/demo/qc/de000002-0000-4000-8000-000000000702",
		generated,
	];
	for (const href of reports) await row(href).getByRole("checkbox").check();
	await button(ja ? "選択したレポートを比較" : "Compare selected").click();
	await page.waitForURL(/#\/demo\/qc\/compare\?jobs=/);
	await main.locator("path[data-violin]").nth(8).waitFor({ state: "attached" });
	const comparisonView = main.getByTestId("synchronized-outputs");
	await comparisonView.waitFor();
	const right = comparisonView.getByTestId("output-right");
	await right.locator("select").last().selectOption("360");
	await comparisonView.getByRole("slider").press("End");
	await right.locator('img[src$="bunny-5-360.jpg"]').waitFor();
	assert.equal(await main.locator("video").count(), 0);
	await visit(generated.slice("#/demo".length));
	await page.getByRole("tab", { name: "CAMBI" }).click();
	await main.getByRole("img", { name: /CAMBI/ }).first().waitFor();
	for (const format of ["CSV", "JSON"]) {
		const downloaded = page.waitForEvent("download");
		await main.getByRole("link", { name: format, exact: true }).first().click();
		const data = await readFile(await (await downloaded).path(), "utf8");
		if (format === "CSV") {
			assert.match(data, /frame,vmaf,psnr,cambi/);
			assert(data.split("\n").length > 240);
		} else assert.equal(JSON.parse(data).illustrative, true);
	}
	assert.equal(await main.locator("video").count(), 0);

	await visit("/qc/files");
	const label = ja ? "ファイル QC を実行" : "Run File QC";
	await button(label).click();
	await button(label, page.getByRole("dialog")).click();
	const recipe = main.locator('select[id$="-recipe"]');
	const gpuRecipe = recipe.locator('option[value="PILLARBOX_SCALE_PAD"]');
	await gpuRecipe.waitFor({ state: "attached" });
	await recipe.selectOption("PILLARBOX_SCALE_PAD");
	await setGpu(false);
	await gpuRecipe.waitFor({ state: "detached" });
	await recipe.selectOption("LOUDNESS_2PASS_NORMALIZE");
	await main
		.locator("form")
		.filter({ has: page.locator('select[id$="-recipe"]') })
		.locator('button[type="submit"]')
		.click();
	const comparison = main.getByRole("table", {
		name: ja ? /最新の修正結果/ : /Latest correction/,
	});
	await comparison.waitFor();
	assert.match(await comparison.innerText(), /-19\.00\s+-24\.00/u);
	assert.match(await comparison.innerText(), /-0\.70\s+-2\.00/u);
	await main.locator('li a[href^="#/demo/qc/files/"]').first().click();
	await recipe.waitFor();
	assert.equal(await page.locator("main video,.demo-notice").count(), 0);
	await setGpu(true);
	console.log(
		`PASS (${locale}): CPU / GPU measurements, comparison, exports and File QC before and after correction.`,
	);
}
