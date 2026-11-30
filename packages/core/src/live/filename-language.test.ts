import { posix } from "node:path";
import { expect, it } from "vitest";
import {
	createFilenameMatcher,
	filenameLanguagesOverlap,
	literalFilenameLanguage,
	outputFilenameLanguage,
	outputFilenamePattern,
	outputFilenamePatternsOverlap,
} from "./filename-language";

it.each([
	["seg_%number%.ts", "seg_12.ts", "MATCH"],
	["seg_%number%.ts", "seg_word.ts", "NO_MATCH"],
	["seg_%number%_%number%.ts", "seg_12_12.ts", "MATCH"],
	["seg_%number%_%number%.ts", "seg_12_21.ts", "NO_MATCH"],
	["%number%%number%.ts", "1212.ts", "MATCH"],
	["%number%%number%.ts", "1221.ts", "NO_MATCH"],
	["media/%provider%.m4s", "media/custom-value.m4s", "MATCH"],
	["media/%time%.m4s", "media/provider-value.m4s", "MATCH"],
	["media/%provider%.m4s", "media/nested/value.m4s", "NO_MATCH"],
] as const)("keeps filename-policy membership for %s against %s", (pattern, value, result) => {
	expect(
		createFilenameMatcher(pattern, { policyTokens: true, randomTokens: false })(
			value,
		),
	).toBe(result);
});

it("keeps init-template numeric tokens literal while expanding random tokens", () => {
	const match = createFilenameMatcher(
		"headers/init_{rand_chars:8}_%number%.mp4",
		{ policyTokens: false, randomTokens: true },
	);
	expect(match("headers/init_Ab12Cd34_%number%.mp4")).toBe("MATCH");
	expect(match("headers/init_Ab12Cd34_1.mp4")).toBe("NO_MATCH");
	expect(match("foreign/headers/init_Ab12Cd34_%number%.mp4")).toBe("NO_MATCH");
});

it("reports exhausted parsing and membership budgets without claiming a match", () => {
	expect(
		createFilenameMatcher("init-{rand_chars:2049}.mp4", {
			policyTokens: false,
			randomTokens: true,
		})(`init-${"A".repeat(2049)}.mp4`),
	).toBe("UNVERIFIED");
	expect(
		createFilenameMatcher(`${"%provider%".repeat(300)}.ts`, {
			policyTokens: true,
			randomTokens: false,
		})(`${"1".repeat(700)}.ts`),
	).toBe("UNVERIFIED");
});

it.each([
	["init_%number%.mp4", "init_%number%.mp4", false, false, true],
	["init_%number%.mp4", "init_1.mp4", false, false, false],
	["archive_%provider%.mp4", "archive_custom.mp4", false, false, false],
	["init_{rand_chars:8}.mp4", "init_Ab12Cd34.mp4", false, false, false],
	["init_{rand_chars:8}.mp4", "init_Ab12Cd34.mp4", false, true, true],
	[
		"init_{rand_chars:8}_%number%.mp4",
		"init_Ab12Cd34_%number%.mp4",
		false,
		true,
		true,
	],
	[
		"init_{rand_chars:8}_%number%.mp4",
		"init_Ab12Cd34_1.mp4",
		false,
		true,
		false,
	],
	["seg_%number%.m4s", "seg_12.m4s", true, false, true],
	["seg_%number%_%number%.ts", "seg_12_12.ts", true, false, true],
	["seg_%number%_%number%.ts", "seg_12_21.ts", true, false, false],
	["seg_{rand_chars:8}_%number%.m4s", "seg_Ab12Cd34_12.m4s", true, true, true],
	[
		"seg_{rand_chars:4}_%number%_%number%.ts",
		"seg_Ab12_1_1.ts",
		true,
		true,
		true,
	],
	[
		"seg_{rand_chars:4}_%number%_%number%.ts",
		"seg_Ab12_1_2.ts",
		true,
		true,
		false,
	],
	[
		"seg_{rand_chars:4}_%number%_%number%.ts",
		"seg_Ab-2_1_1.ts",
		true,
		true,
		false,
	],
	[
		"%number%/part_{segment_rand_chars:3}_%number%.m4s",
		"21/part_z99_21.m4s",
		true,
		true,
		true,
	],
	[
		"%number%/part_{segment_rand_chars:3}_%number%.m4s",
		"21/part_z99_12.m4s",
		true,
		true,
		false,
	],
	[
		"%number%{rand_chars}%number%.ts",
		`7${"a".repeat(32)}7.ts`,
		true,
		true,
		true,
	],
	[
		"%number%{rand_chars}%number%.ts",
		`7${"a".repeat(32)}8.ts`,
		true,
		true,
		false,
	],
	["seg_%provider%.m4s", "seg_custom.m4s", true, false, true],
] as const)("keeps admission and runtime token provenance aligned for %s against %s", (pattern, name, policyTokens, randomTokens, matches) => {
	const tokens = { policyTokens, randomTokens };
	const folder = "literal/%number%/{rand_chars:8}";
	expect(createFilenameMatcher(pattern, tokens)(name)).toBe(
		matches ? "MATCH" : "NO_MATCH",
	);
	expect(
		filenameLanguagesOverlap(
			outputFilenameLanguage(folder, pattern, tokens),
			literalFilenameLanguage(`${folder}/${name}`),
			{ bindRepeatedNumber: true },
		),
	).toBe(matches);
	expect(
		filenameLanguagesOverlap(
			outputFilenameLanguage(folder, pattern, tokens),
			literalFilenameLanguage(`literal/1/Ab12Cd34/${name}`),
			{ bindRepeatedNumber: true },
		),
	).toBe(false);
});

it("preserves conservative overlap between two variable filename patterns", () => {
	const tokens = { policyTokens: true, randomTokens: false };
	expect(
		filenameLanguagesOverlap(
			outputFilenameLanguage("video", "seg_%number%_%number%.ts", tokens),
			outputFilenameLanguage("video", "seg_1%number%_2%number%.ts", tokens),
			{ bindRepeatedNumber: true },
		),
	).toBe(true);
});

it("never proves disjoint keys for concrete shared result and segment assignments", () => {
	const files = [
		["media/{bitrate}/400000", "seg_%number%.ts"],
		["media/400000/{bitrate}", "seg_%number%.ts"],
		["media/500000/{bitrate}", "seg_%number%.ts"],
		["job/{bitrate}4/{bitrate}5", "seg_%number%.ts"],
		["job/4{bitrate}/5{bitrate}", "seg_%number%.ts"],
		["job/{bitrate}4", "nested/../seg_%number%_%number%.ts"],
		["job/4{bitrate}", "seg_1_1.ts"],
		["job/{bitrate}", "nested/../sub/%number%/seg_%number%.ts"],
		["job/{bitrate}/sub/1", "seg_1.ts"],
		["job/{bitrate}", "{bitrate}/seg_1.ts"],
		["job/{bitrate}/400000", "seg_1.ts"],
	] as const;
	const patterns = files.map(([directory, name]) =>
		outputFilenamePattern(directory, name, {
			perTitleDirectoryTokens: true,
			policyTokens: true,
			randomTokens: false,
		}),
	);
	const resolvedKeys = (
		[directory, name]: (typeof files)[number],
		bitrate: string,
	) =>
		new Set(
			["1", "2", "10"].map((number) =>
				posix.join(
					directory.replaceAll("{bitrate}", bitrate),
					name.replaceAll("%number%", number),
				),
			),
		);
	const bitrates = ["4", "5", "44", "400000", "500000"];
	for (const leftBitrate of bitrates) {
		const leftKeys = files.map((file) => resolvedKeys(file, leftBitrate));
		for (const rightBitrate of bitrates) {
			const rightKeys = files.map((file) => resolvedKeys(file, rightBitrate));
			for (const [i, a] of patterns.entries()) {
				for (const [j, b] of patterns.entries()) {
					if (![...(leftKeys[i] ?? [])].some((key) => rightKeys[j]?.has(key)))
						continue;
					expect(outputFilenamePatternsOverlap(a, b, false)).toBe(true);
					if (leftBitrate === rightBitrate)
						expect(outputFilenamePatternsOverlap(a, b, true)).toBe(true);
				}
			}
		}
	}
});
