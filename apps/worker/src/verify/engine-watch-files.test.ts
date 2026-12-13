import {
	compileExpectedArtefacts,
	compilePlan,
	type EncodingPlan,
	encodingPlanSchema,
	FILE_ONLY_MUXING_KINDS,
	instantiateWatchPlan,
	validatePlan,
} from "@bitovp/core";
import { expect, it, vi } from "vitest";
import base from "../../../../packages/core/src/plan/__fixtures__/vmaf-only-h264.plan.json";
import { type EngineDeps, verifyArtefacts } from "./engine";
import { makeForeignKeyFilter } from "./job";

const now = new Date("2026-04-01T00:00:00Z");
const destination = { outputKey: "origin", path: "" };
const file = {
	key: "film",
	kind: "PROGRESSIVE_MOV",
	filename: "movie.mov",
	streamKey: "v540",
	destination,
};
function watch(basename: string, overrides: Record<string, unknown> = {}) {
	const result = instantiateWatchPlan({
		presetBody: {
			...base,
			bitmovin: {
				...base.bitmovin,
				accountId: "00000000-0000-4000-8000-000000000abc",
			},
			qc: undefined,
			muxings: [file],
			...overrides,
		},
		objectKey: `in/${basename}.mov`,
		rule: {
			name: "inbox",
			bucket: "upload",
			prefix: "in/",
			credentialId: "00000000-0000-4000-8000-000000000def",
			outputPrefixTemplate: "out/{basename}",
			labels: [],
		},
		now,
		uuid: "unique",
	});
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.plan;
}

async function verify(
	plan: EncodingPlan,
	keys: string[],
	broadListing = false,
	watchFolder = true,
) {
	const expected = compileExpectedArtefacts(plan, { watchFolder });
	const listAll = vi.fn(async (_output: string, prefix: string) =>
		keys
			.filter((key) => broadListing || key.startsWith(prefix))
			.map((key) => ({ key, size: 128 })),
	);
	const probe = vi.fn(async (_path: string) => ({
		videoCodec: "h264",
		height: 540,
		bitrateBps: 600000,
	}));
	const deps: EngineDeps = {
		listAll,
		probe,
		fetchObject: async (_output, key) => key,
		fetchConcatenated: async (_output, keys) => keys.join("+"),
		readText: vi.fn(),
		scanBoxes: vi.fn(),
		parseDash: vi.fn(),
		parseHls: vi.fn(),
	};
	const report = await verifyArtefacts(expected, deps);
	return {
		expected,
		listAll,
		probe,
		checks: report.checks,
		verdict: (id: string) => report.checks.find((c) => c.id === id)?.verdict,
	};
}

it("keeps a user-supplied watch:archive label independent of file-only provider UUIDs", async () => {
	const path = "out/files-{uuid}/";
	const plan = encodingPlanSchema.parse({
		...base,
		qc: undefined,
		bitmovin: { ...base.bitmovin, labels: ["watch:archive"] },
		muxings: [{ ...file, destination: { ...destination, path } }],
	});
	const resolved = "out/files-0f8fad5b/movie.mov";
	const literal = `${path}movie.mov`;
	const resolvedOnly = await verify(plan, [resolved], false, false);
	expect(resolvedOnly.verdict("muxing:film:file")).toBe("PASS");
	const ordinary = await verify(plan, [resolved, literal], true, false);
	expect(ordinary.verdict("muxing:film:file")).toBe("PASS");
	expect(ordinary.probe.mock.calls).toEqual([[resolved]]);
	expect(ordinary.listAll).toHaveBeenCalledWith("origin", "out/files-");
	const filter = makeForeignKeyFilter(ordinary.expected, now);
	expect(filter(resolved, {}, "origin")).toBe(false);
	expect(filter(literal, {}, "origin")).toBe(true);
	const watched = await verify(
		{ ...plan, bitmovin: { ...plan.bitmovin, labels: [] } },
		[resolved, literal],
		true,
	);
	expect(watched.probe.mock.calls).toEqual([[literal]]);
	const watchFilter = makeForeignKeyFilter(watched.expected, now);
	expect(watchFilter(resolved, {}, "origin")).toBe(true);
	expect(watchFilter(literal, {}, "origin")).toBe(false);
});

it.each([
	"{height}",
	"{width}",
	"{bitrate}",
	"{uuid}",
	"{cut}",
	"%number%",
	"{rand_chars:4}",
])("does not credit another watched MOV directory for literal %s without strict prefix", async (token) => {
	const plan = watch(`clip${token}`);
	expect(validatePlan(plan).filter((x) => x.level === "error")).toEqual([]);
	const root = `out/clip${token}/`;
	expect(
		compilePlan(plan).find((op) => op.step === "muxing:film")?.payload,
	).toMatchObject({ outputPath: root, filename: "movie.mov" });
	const foreign = "out/clipother/movie.mov";
	const correct = `${root}movie.mov`;
	const missing = await verify(plan, [foreign]);
	expect(missing.checks).toContainEqual(
		expect.objectContaining({ id: "muxing:film", verdict: "FAIL" }),
	);
	expect(missing.probe).not.toHaveBeenCalled();
	expect(missing.listAll).toHaveBeenCalledWith("origin", root);
	expect(missing.expected.muxings[0]?.dir).toEqual({
		pattern: root,
		prefix: root,
		templated: false,
	});
	const present = await verify(plan, [foreign, correct], true);
	expect(present.verdict("muxing:film:file")).toBe("PASS");
	expect(present.probe.mock.calls).toEqual([[correct]]);
});

it.each([
	...FILE_ONLY_MUXING_KINDS,
	"MP4",
] as const)("%s requires the complete literal filename inside the watched directory", async (kind) => {
	const filename =
		"movie{height}-%number%." +
		(kind === "BROADCAST_TS" ? "ts" : kind.toLowerCase());
	const plan = watch("clip{uuid}", { muxings: [{ ...file, kind, filename }] });
	const dir = "out/clip{uuid}/";
	const declared = dir + filename;
	const foreign = [
		`out/clipother/${filename}`,
		dir + filename.replace("{height}-%number%", "360-5"),
	];
	const missing = await verify(plan, foreign, true);
	expect(missing.probe).not.toHaveBeenCalled();
	expect(missing.verdict("muxing:film:file")).toBe("FAIL");
	const present = await verify(plan, [...foreign, declared], true);
	expect(present.probe.mock.calls).toEqual([[declared]]);
});

it("expands a Per-Title suffix while retaining a literal policy token in the watch prefix", async () => {
	const plan = watch("clip%number%", {
		renditions: [
			{
				...base.renditions[0],
				bitrate: null,
				mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			},
		],
		perTitle: { h264Configuration: {} },
		muxings: [
			{
				...file,
				kind: "MP4",
				filename: "movie.mp4",
				destination: { ...destination, path: "{height}p-{uuid}" },
			},
		],
	});
	expect(validatePlan(plan).filter((x) => x.level === "error")).toEqual([]);
	const declared = "out/clip%number%/540p-result/movie.mp4";
	const found = await verify(
		plan,
		["out/clip42/540p-result/movie.mp4", declared],
		true,
	);
	expect(found.probe.mock.calls).toEqual([[declared]]);
	expect(found.verdict("muxing:film:540p-result:file")).toBe("PASS");
});

it("matches watched thumbnail, sprite and index objects only under their declared paths", async () => {
	const plan = watch("clip{height}", {
		thumbnails: [
			{
				key: "thumb",
				streamKey: "v540",
				width: 120,
				interval: 5,
				pattern: "still_%number%.jpg",
				destination: { ...destination, path: "stills" },
			},
		],
		sprites: [
			{
				key: "sprite",
				streamKey: "v540",
				distance: 5,
				width: 120,
				imagesPerFile: 10,
				spriteName: "preview.jpg",
				filename: "sprite_%number%.jpg",
				vttName: "sprite.vtt",
				destination: { ...destination, path: "sprites" },
			},
		],
	});
	const root = "out/clip{height}/";
	const files = [
		"stills/still_3.jpg",
		"sprites/sprite_3.jpg",
		"sprites/sprite.vtt",
	];
	const foreign = files.map((file) => `out/clipother/${file}`);
	const checks = [
		"thumbnails:thumb",
		"sprites:sprite:images",
		"sprites:sprite:vtt",
	];
	const missing = await verify(
		plan,
		[
			...foreign,
			`${root}stills/still_other.jpg`,
			`${root}sprites/previous/sprite_1.jpg`,
			`${root}sprites/old-sprite.vtt`,
		],
		true,
	);
	for (const check of checks)
		expect(missing.verdict(check), check).toBe("FAIL");
	const present = await verify(
		plan,
		files.map((file) => root + file),
		true,
	);
	for (const check of checks)
		expect(present.verdict(check), check).toBe("PASS");
	const filter = makeForeignKeyFilter(present.expected, now);
	for (const key of foreign) expect(filter(key, {}, "origin"), key).toBe(true);
	for (const key of files)
		expect(filter(root + key, {}, "origin"), key).toBe(false);
});
