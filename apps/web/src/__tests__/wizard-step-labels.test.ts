import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { en } from "@/lib/i18n/messages/en";
import { ja } from "@/lib/i18n/messages/ja";

/* Both wizards expose their most visible step labels through typed message keys and resolve them in each supported locale. */

const APP = join(import.meta.dirname, "..", "app");

function stepKeys(file: string): string[] {
	const src = readFileSync(join(APP, file), "utf8");
	const block = /const STEPS: MessageKey\[\] = \[([^\]]*)\]/.exec(src);
	if (!block) {
		throw new Error(`no MessageKey[] STEPS array in ${file}`);
	}
	return [...(block[1] as string).matchAll(/"([\w.]+)"/g)].map(
		(m) => m[1] as string,
	);
}

function value(catalogue: typeof en | typeof ja, key: string): string {
	const [ns, leaf] = key.split(".") as [string, string];
	const section = (
		catalogue as unknown as Record<string, Record<string, string>>
	)[ns];
	const text = section?.[leaf];
	if (text === undefined) {
		throw new Error(`missing key ${key}`);
	}
	return text;
}

it("names the MediaPackage v1 output consistently in the Japanese gallery and Live wizard", () => {
	const label = ja.live.setup["mediapackage-v1"];
	expect(label).toBe("MediaPackage v1 向け（HLS / TS）");
	expect(ja.presetGallery["mediapackage-v1"].title).toBe(label);
});

describe("wizard step labels", () => {
	const WIZARDS = [
		{
			file: "vod/new/wizard.tsx",
			expected: [
				"Basics",
				"Sources",
				"Ladder",
				"Output",
				"Packaging",
				"Encoding",
				"Manifests",
				"Review",
			],
		},
		{
			file: "live/new/live-wizard.tsx",
			expected: [
				"Basics",
				"Sources",
				"Ladder",
				"Output",
				"Packaging",
				"Encoding",
				"Manifests",
				"Review",
			],
		},
	];
	it("uses the same keys for shared VOD and Live steps", () => {
		const vod = stepKeys("vod/new/wizard.tsx");
		const live = stepKeys("live/new/live-wizard.tsx");
		expect(live).toEqual(vod);
	});

	for (const { file, expected } of WIZARDS) {
		it(`${file} keeps its English step names, capitalised`, () => {
			const keys = stepKeys(file);
			expect(keys).toHaveLength(expected.length);
			expect(keys.map((key) => value(en, key))).toEqual(expected);
		});

		it(`${file} translates every step`, () => {
			for (const key of stepKeys(file)) {
				const english = value(en, key);
				const japanese = value(ja, key);
				expect(japanese, key).not.toBe(english);
				// A step label is a heading, never a path segment or an identifier.
				expect(english[0], key).toBe(english[0]?.toUpperCase());
			}
		});
	}
});

// Only cross-step instructions are in scope. Sequence numbers on the actual
// step buttons, version numbers, and technical constants are intentional.
const numberedInstruction =
	/(?:step|ステップ)\s*[0-9０-９]|[0-9０-９][.．、]\s*(?:基本|出力|ラダー|エンコーディング|Basics|Output|Ladder|Encoding)/iu;
it("references wizard sections by name, including both account reminders", () => {
	for (const messages of [ja, en]) {
		for (const key of [
			"aisaLive.configureOutput",
			"liveOutputs.destinationHelp",
			"fields.lmiEnableNielsen",
			"wizard.encodingModeFromLadderHint",
			"wizard.selectABitmovinAccountInStep1",
			"ui.selectABitmovinAccountInStep1",
		]) {
			const text = value(messages, key);
			expect(text, key).not.toMatch(numberedInstruction);
			expect(text.trim(), key).not.toBe("");
		}
		for (const key of [
			"ui.selectABitmovinAccountInStep1",
			"wizard.selectABitmovinAccountInStep1",
		]) {
			expect(value(messages, key)).toBe(
				messages === ja
					? "基本で Bitmovin アカウントを選択してください。"
					: "Select a Bitmovin account in Basics.",
			);
		}
	}
	for (const sample of [
		"ステップ１で選択",
		"4. 出力",
		"Go to Step 4",
		"6. Encoding",
	])
		expect(sample).toMatch(numberedInstruction);
	for (const sample of ["MediaPackage v2", "出力設定", "H.265", "SCTE-35"])
		expect(sample).not.toMatch(numberedInstruction);
});
