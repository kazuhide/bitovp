import { posix } from "node:path";
import { expect, it } from "vitest";
import {
	createFilenameMatcher,
	createPerTitleKeyMatcher,
	filenameLanguagesOverlap,
	literalFilenameLanguage,
	outputFilenameLanguage,
	outputFilenamePattern,
	outputFilenamePatternsOverlap,
	qcOutputFilenameLanguage,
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

it.each([
	["audio", false],
	["80000000-0000-4000-a000-000000000006", true],
	["80000000-0000-4000-A000-000000000ABC", true],
	["80000000-0000-4000-a000-00000000000g", false],
	["8000000000004000a000000000000006", false],
] as const)("matches a Per-Title UUID directory against %s", (directory, overlaps) => {
	const tokens = { policyTokens: false, randomTokens: false };
	const video = outputFilenamePattern("secure/{uuid}", "content.key", {
		...tokens,
		perTitleDirectoryTokens: true,
	});
	const other = outputFilenamePattern(
		`secure/${directory}`,
		"content.key",
		tokens,
	);
	expect(outputFilenamePatternsOverlap(video, other, false)).toBe(overlaps);
	expect(outputFilenamePatternsOverlap(other, video, false)).toBe(overlaps);
});

it("admits the same opaque identifiers and decimal fields in QC lookup and overlap checks", () => {
	const literal = { policyTokens: false, randomTokens: false };
	const templates = [
		"{uuid}",
		"v{uuid}",
		"{bitrate}",
		"{height}/{bitrate}",
		"{height}p_{bitrate}_{uuid}",
		"{uuid}/{uuid}",
		"movie{cut}/{uuid}",
	];
	const actual = [
		"200000",
		"id",
		"v200000",
		"360/200000",
		"360p_200000_short",
		"x-1/y-2",
		"movie{cut}/id",
		"a/b/c",
		"80000000-0000-4000-a000-000000000006",
	];
	for (const template of templates) {
		const directory = `media/${template}/qc`;
		const matches = createPerTitleKeyMatcher(`${directory}/vpt.mp4`);
		const writer = qcOutputFilenameLanguage(directory, "vpt.mp4", {
			...literal,
			perTitleDirectoryTokens: true,
		});
		for (const result of actual) {
			const key = `media/${result}/qc/vpt.mp4`;
			const object = literalFilenameLanguage(key);
			expect(
				filenameLanguagesOverlap(writer, object),
				`${template} / ${result}`,
			).toBe(matches(key) === "MATCH");
			expect(
				filenameLanguagesOverlap(object, writer),
				`${result} / ${template}`,
			).toBe(matches(key) === "MATCH");
		}
	}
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
		["repeated/{uuid}_{bitrate}_{uuid}/{bitrate}/100000", "seg_%number%.ts"],
		["repeated/{uuid}_{bitrate}_{uuid}/200000/{bitrate}", "seg_%number%.ts"],
		["repeated/{uuid}_{bitrate}_{uuid}/100000/{bitrate}", "seg_1.ts"],
		["compact/{uuid}{bitrate}{uuid}01/{bitrate}/100000", "seg_%number%.ts"],
		["compact/{uuid}{bitrate}{uuid}01/100000/{bitrate}", "seg_1.ts"],
		["suffix/{height}p_{bitrate}{uuid}/{bitrate}/100000", "seg_%number%.ts"],
		["suffix/{height}p_{bitrate}{uuid}/100000/{bitrate}", "seg_1.ts"],
		["ambiguous/{height}{bitrate}/{bitrate}/100000", "seg_%number%.ts"],
		["ambiguous/{height}{bitrate}/1100000/{bitrate}", "seg_1.ts"],
		[
			"inner/{height}{uuid}{bitrate}{uuid}{width}/{bitrate}/100000",
			"seg_%number%.ts",
		],
		["inner/{height}{uuid}{bitrate}{uuid}{width}/100000/{bitrate}", "seg_1.ts"],
		["inner/{width}{uuid}{bitrate}{uuid}{height}/100000/{bitrate}", "seg_1.ts"],
		[
			"ordinal/{uuid}_anchor_80000000-0000-4000-a000-000000000006/{bitrate}/100000",
			"seg_%number%.ts",
		],
		[
			"ordinal/80000000-0000-4000-a000-000000000007_anchor_{uuid}/200000/{bitrate}",
			"seg_1.ts",
		],
	] as const;
	const patterns = files.map(([directory, name]) =>
		outputFilenamePattern(directory, name, {
			perTitleDirectoryTokens: true,
			policyTokens: true,
			randomTokens: false,
		}),
	);
	const results = (
		[
			["360", "4"],
			["360", "5"],
			["360", "44"],
			["360", "400000"],
			["720", "500000"],
			["360", "1100000"],
			["3601", "100000"],
			["360", "200000"],
		] as const
	).map(([height, bitrate], index) => ({
		height,
		width: index % 2 === 0 ? height : String(Number(height) * 2),
		bitrate,
		uuid: `80000000-0000-4000-a000-00000000000${index}`,
	}));
	const resolvedKeys = (
		[directory, name]: (typeof files)[number],
		result: (typeof results)[number],
	) => {
		const expanded = directory
			.replaceAll("{bitrate}", result.bitrate)
			.replaceAll("{height}", result.height)
			.replaceAll("{width}", result.width)
			.replaceAll("{uuid}", result.uuid);
		return new Set(
			["1", "2", "10"].map((number) =>
				posix.join(expanded, name.replaceAll("%number%", number)),
			),
		);
	};
	for (const leftResult of results) {
		const leftKeys = files.map((file) => resolvedKeys(file, leftResult));
		for (const rightResult of results) {
			const rightKeys = files.map((file) => resolvedKeys(file, rightResult));
			for (const [i, a] of patterns.entries()) {
				for (const [j, b] of patterns.entries()) {
					if (![...(leftKeys[i] ?? [])].some((key) => rightKeys[j]?.has(key)))
						continue;
					expect(outputFilenamePatternsOverlap(a, b, false)).toBe(true);
					if (leftResult === rightResult)
						expect(outputFilenamePatternsOverlap(a, b, true)).toBe(true);
					else
						expect(
							outputFilenamePatternsOverlap(
								{ ...a, perTitleTemplate: "first" },
								{ ...b, perTitleTemplate: "second" },
								false,
							),
						).toBe(true);
				}
			}
		}
	}
});

it.each([
	["{height}/{bitrate}/{height}", "360/200000/720", false],
	["{height}/{bitrate}/{height}", "360/200000/360", true],
	["{uuid}/{uuid}", "a-1/b-2", false],
	["{uuid}/{uuid}", "a-1/a-1", true],
	["movie{cut}/{width}/{width}", "movie{cut}/0640/640", false],
	["{bitrate}-{bitrate}", "200000-100000", false],
	["{height}{width}{height}", "12312", true],
	["{height}{width}{height}", "12314", false],
] as const)("binds repeated QC result fields in %s against %s", (template, value, expected) => {
	const folder = `analysis/${template}/qc`;
	const matches = createPerTitleKeyMatcher(`${folder}/pt.mp4`);
	const key = `analysis/${value}/qc/pt.mp4`;
	expect(matches(key)).toBe(expected ? "MATCH" : "NO_MATCH");
	const writer = qcOutputFilenameLanguage(folder, "pt.mp4", {
		policyTokens: false,
		randomTokens: false,
		perTitleDirectoryTokens: true,
	});
	const literal = literalFilenameLanguage(key);
	expect(filenameLanguagesOverlap(writer, literal)).toBe(expected);
	expect(filenameLanguagesOverlap(literal, writer)).toBe(expected);
});

it("keeps token-shaped literal filenames outside the directory bindings", () => {
	const writer = qcOutputFilenameLanguage("{height}/{height}", "{height}.mov", {
		policyTokens: false,
		randomTokens: false,
		perTitleDirectoryTokens: true,
	});
	expect(
		filenameLanguagesOverlap(
			writer,
			literalFilenameLanguage("360/360/{height}.mov"),
		),
	).toBe(true);
	expect(
		filenameLanguagesOverlap(
			writer,
			literalFilenameLanguage("360/720/{height}.mov"),
		),
	).toBe(false);
});

it("withholds evidence and retains collision protection on ambiguous paths that exhaust the budget", () => {
	const folder = "{height}{width}{bitrate}{height}";
	const key = `${"1".repeat(800)}2/pt.mp4`;
	expect(createPerTitleKeyMatcher(`${folder}/pt.mp4`)(key)).toBe("UNVERIFIED");
	const writer = qcOutputFilenameLanguage(folder, "pt.mp4", {
		policyTokens: false,
		randomTokens: false,
		perTitleDirectoryTokens: true,
	});
	expect(filenameLanguagesOverlap(writer, literalFilenameLanguage(key))).toBe(
		true,
	);
});

const thumbnail = {
	policyTokens: true,
	randomTokens: false,
	thumbnailPosition: true,
};

it.each([
	["%number%", "3", true],
	["%number%", "3_0", true],
	["%number%", "25_5", true],
	["%number%", "0_005", true],
	["%number%", "_5", false],
	["%number%", "5_", false],
	["%number%", "3__0", false],
	["%number%", "3_0_0", false],
	["%number%", "25.5", false],
	["%number%", "-25_5", false],
	["%number%", "1_0\n", false],
	["%number%_%number%", "3_0_3_0", true],
	["%number%_%number%", "3_0_3_1", false],
	["%number%_%number%", "3__3_", false],
	["%number%/%number%", "25_5/25_5", true],
	["%number%/%number%", "25_5/25_50", false],
	["%number%%number%", "3_03_0", true],
	["%number%%number%", "3_03_1", false],
	["%provider%/%number%/%number%", "x/25_5/25_5", true],
	["%provider%/%number%/%number%", "x/25_5/25_6", false],
] as const)("binds thumbnail positions in %s to %s for evidence and literal overlap", (pattern, filename, accepted) => {
	expect(createFilenameMatcher(pattern, thumbnail)(filename)).toBe(
		accepted ? "MATCH" : "NO_MATCH",
	);
	const literal = literalFilenameLanguage(`snap/${filename}`);
	const options = { bindRepeatedNumber: true };
	for (const language of [
		outputFilenameLanguage("snap", pattern, thumbnail),
		qcOutputFilenameLanguage("snap", pattern, thumbnail),
	]) {
		expect(filenameLanguagesOverlap(language, literal, options)).toBe(accepted);
		expect(filenameLanguagesOverlap(literal, language, options)).toBe(accepted);
	}
});

it("keeps segment, sprite, and literal directory grammar independent of thumbnail positions", () => {
	const ordinary = { policyTokens: true, randomTokens: false };
	const literal = { ...thumbnail, policyTokens: false };
	expect(
		createFilenameMatcher("still_%number%.jpg", ordinary)("still_3_0.jpg"),
	).toBe("NO_MATCH");
	expect(createFilenameMatcher("%number%", literal)("3_0")).toBe("NO_MATCH");
	expect(createFilenameMatcher("%number%", literal)("%number%")).toBe("MATCH");
	const image = outputFilenamePattern(
		"snap/%number%",
		"still_%number%.jpg",
		thumbnail,
	);
	const variable = outputFilenamePattern(
		"snap/%number%",
		"still_3_%number%.jpg",
		ordinary,
	);
	expect(outputFilenamePatternsOverlap(image, variable, false)).toBe(true);
	expect(outputFilenamePatternsOverlap(variable, image, false)).toBe(true);
	expect(
		outputFilenamePatternsOverlap(
			image,
			outputFilenamePattern("snap/3_0", "still_3_0.jpg", literal),
			false,
		),
	).toBe(false);
});

it("withholds evidence and keeps overlap protection when a thumbnail exceeds the state or membership budget", () => {
	const pattern = "%number%".repeat(700);
	const key = "3_0".repeat(700);
	expect(createFilenameMatcher(pattern, thumbnail)(key)).toBe("UNVERIFIED");
	expect(
		filenameLanguagesOverlap(
			outputFilenameLanguage("snap", pattern, thumbnail),
			literalFilenameLanguage("snap/3_0"),
		),
	).toBe(true);
	const repeated = `${"%provider%".repeat(110)}_%number%/%number%`;
	expect(
		createFilenameMatcher(repeated, thumbnail)(`${"a".repeat(740)}_3_0/3_0`),
	).toBe("UNVERIFIED");
});
