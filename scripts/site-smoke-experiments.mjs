import assert from "node:assert/strict";

export async function smokeExperiments({ page, visit, locale, setGpu }) {
	const ja = locale === "ja";
	const main = page.locator("main");
	const button = (name) => main.getByRole("button", { name, exact: true });
	const field = (name) => main.getByLabel(name, { exact: true });
	const jobs = [101, 102, 103].map(
		(n) => `00000000-0000-4000-8000-000000000${n}`,
	);
	await visit("/vod/jobs");
	for (const id of jobs) {
		const row = main
			.locator("tbody tr")
			.filter({ has: page.locator(`a[href="#/demo/vod/jobs/${id}"]`) });
		await row.getByRole("checkbox").check();
	}
	await main.locator('a[href^="#/demo/vod/compare?jobs="]').click();
	await page.waitForURL(/#\/demo\/vod\/compare\?jobs=/);
	const outputs = main.getByTestId("synchronized-outputs");
	for (const [side, rate] of [
		["left", "4.50"],
		["center", "2.40"],
		["right", "0.80"],
	]) {
		const output = outputs.getByTestId(`output-${side}`);
		await output.getByText(`${rate} Mb/s`, { exact: true }).waitFor();
		await output.getByText(/^VMAF \d/).waitFor();
		await output.getByText(/^PSNR \d/).waitFor();
	}
	const left = outputs.getByTestId("output-left");
	const manifest = left.locator("select").first();
	assert.equal(await manifest.locator("option").count(), 2);
	await manifest.selectOption({ index: 1 });
	await page.waitForURL(/&left=/);
	await left.locator("select").last().selectOption("360");
	await outputs.getByRole("slider").press("End");
	await left.locator('img[src$="bunny-5-360.jpg"]').waitFor();
	await outputs
		.getByTestId("output-center")
		.locator('img[src$="bunny-5-720.jpg"]')
		.waitFor();
	await left.getByText("0.80 Mb/s", { exact: true }).waitFor();
	assert.equal(await main.locator("video,audio").count(), 0);

	await visit("/encoding-experiments");
	const create = button(ja ? "キャンペーンを作成" : "Create campaign");
	const best = button(ja ? "最良の試行を選択" : "Select best quality");
	const selected = main.getByText(
		ja ? /^選択した試行 [a-f0-9-]{36}$/ : /^Selected trial [a-f0-9-]{36}$/,
	);
	await setGpu(false);
	await main.getByText(/GPU_UNAVAILABLE/).waitFor();
	await create.waitFor({ state: "detached" });
	await main.locator("tbody tr").nth(2).waitFor();
	await best.click();
	await selected.waitFor();
	await setGpu(true);
	await field(ja ? "キャンペーン名" : "Campaign name").fill("HD · 30 fps");
	await create.click();
	await field(ja ? "登録済み素材" : "Registered source").selectOption(
		"demo-harbor",
	);
	await main.getByRole("checkbox", { name: /VMAF v1\.0\.16/ }).check();
	await main
		.locator("summary")
		.filter({ hasText: ja ? "NVENC の設定" : "NVENC settings" })
		.click();
	await field(ja ? "設定項目" : "Setting").selectOption(
		"NV_ENC_RC_PARAMS.enableAQ",
	);
	await field(ja ? "設定値" : "Value").selectOption("true");
	await button(ja ? "設定を反映" : "Apply setting").click();
	const draft = field(ja ? "試行設定（JSON）" : "Trial configuration (JSON)");
	const trial = JSON.parse(await draft.inputValue());
	assert.equal(trial.sdk.session["NV_ENC_RC_PARAMS.enableAQ"], true);
	const queue = button(ja ? "試行を投入" : "Queue trial");
	await button(ja ? "一時停止" : "Pause").click();
	await queue.click();
	await main.locator("tbody tr").first().waitFor();
	trial.codec = "H264";
	trial.config.rcParams.averageBitRate = 1500000;
	await draft.fill(JSON.stringify(trial));
	await queue.click();
	await main.locator("tbody tr").nth(1).waitFor();
	const resume = button(ja ? "再開" : "Resume");
	await setGpu(false);
	await page.waitForFunction(() =>
		Array.from(document.querySelectorAll("main button")).some(
			(button) =>
				/^(Resume|再開)$/.test(button.textContent.trim()) && button.disabled,
		),
	);
	await setGpu(true);
	await resume.click();
	await button(ja ? "投入を完了" : "Seal").click();
	await queue.waitFor({ state: "detached" });
	for (const rate of ["3.36", "1.44"])
		await main.getByText(`${rate} Mb/s`, { exact: true }).waitFor();
	await field(
		ja ? "選択に使う採点プロファイル" : "Quality scoring profile",
	).selectOption("bitovp-vmaf-cuda-1.0.16-3d0h");
	const ceiling = field(ja ? "実測レート上限（bps）" : "Bitrate ceiling (bps)");
	await ceiling.fill("1000000");
	await best.click();
	await main
		.getByText(
			ja
				? "制約を満たす試行はありません。"
				: "No measured trial satisfies the constraints.",
		)
		.waitFor();
	await ceiling.fill("1440000");
	await best.click();
	await selected.waitFor();
	await button(ja ? "キャンペーンを中止" : "Cancel campaign").click();
	await button(ja ? "中止を確定" : "Confirm cancellation").click();
	await button(ja ? "キャンペーンを中止" : "Cancel campaign").waitFor({
		state: "detached",
	});
	assert.equal(await main.locator("video,audio").count(), 0);
}
