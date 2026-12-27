import assert from "node:assert/strict";
import { test } from "node:test";
import { captureCoverage, sourceCoverageFiles } from "./coverage";
import regressions from "./regressions.json";
import { search, TARGETS } from "./search";
import type { verifyInput } from "./targets";

test("the actual VOD and Live readers yield new coverage and guide the selection of parents", async () => {
	const profiler = await captureCoverage(sourceCoverageFiles);
	try {
		// Enable block instrumentation before tsx loads the parser modules.
		const { seedInputs, verifyInput } = await import("./targets.js");
		const seeds = seedInputs();
		await profiler.take();
		const result = await search({
			seeds,
			verify: verifyInput,
			measure: profiler.take,
			seed: 3_202_612,
			runs: 128,
			deadline: performance.now() + 10_000,
		});
		assert.equal(result.fail, undefined, JSON.stringify(result.fail));
		assert.equal(result.attemptedMutations, 128);
		for (const target of TARGETS) {
			const counts = result.targets[target];
			assert.ok(
				counts.guided > 0,
				`The campaign did not use a retained ${target} parent`,
			);
			assert.ok(counts.coveredOffsets > 0, `Did not measure ${target}`);
			assert.ok(counts.retained > 1, `Did not identify new ${target} coverage`);
		}
		assert.ok(
			result.corpus.some(({ input }) =>
				seeds.every(
					(seed) => seed.target !== input.target || seed.raw !== input.raw,
				),
			),
			"The campaign did not discover any new coverage after the seed examples",
		);
	} finally {
		profiler.close();
	}
});

test("draft fixtures cover all supported versions and reject cross-kind or future versions", async () => {
	const { seedInputs, verifyInput } = await import("./targets.js");
	const seeds = seedInputs();
	for (const target of ["live-draft", "vod-draft"] as const) {
		const seed = seeds.find((x) => x.target === target);
		assert.ok(seed);
		const fixture = JSON.parse(seed.raw);
		assert.equal(fixture.version, target === "live-draft" ? 4 : 3);
		for (const version of [0, 1, 2, 3, 4, 5]) {
			const restored = verifyInput({
				target,
				raw: JSON.stringify({ ...fixture, version }),
			});
			assert.equal(
				!!restored,
				(target === "live-draft" ? [1, 2, 3, 4] : [1, 3]).includes(version),
				`${target} v${version}`,
			);
		}
	}
});

test("the oracle detects a dangling or duplicate operation step", async () => {
	const { checkOperations } = await import("./targets.js");
	assert.throws(
		() => checkOperations([{ step: "muxing", refs: { streamId: "missing" } }]),
		/operation-ref-before-definition/,
	);
	assert.throws(
		() =>
			checkOperations([
				{ step: "muxing", refs: {} },
				{ step: "muxing", refs: {} },
			]),
		/duplicate-operation-step/,
	);
});

function assertFixedCase(
	fixture: (typeof regressions)[number],
	verify: typeof verifyInput,
	raw = fixture.input.raw,
) {
	assert.equal(fixture.schemaVersion, 1);
	const target = TARGETS.find((value) => value === fixture.input.target);
	assert.ok(target, "unrecognized corpus target");
	const restored = verify({ raw, target });
	const expected = fixture.expectedDraft;
	if (!expected) return;
	assert.ok(restored, "discarded the entire draft");
	assert.equal(
		restored.videos.length,
		expected.videos.length,
		"changed video ladder size",
	);
	assert.equal(
		restored.audios.length,
		expected.audios.length,
		"changed audio ladder size",
	);
	assert.partialDeepStrictEqual(
		restored,
		expected,
		"lost authored draft values",
	);
	for (const { muxing } of restored.videos) {
		assert.equal(
			muxing?.segmentLength,
			undefined,
			"invalid video override survived",
		);
		if (target === "vod-draft")
			assert.equal(
				muxing?.streamConditionsMode,
				undefined,
				"invalid video condition survived",
			);
	}
}

for (const fixture of regressions) {
	test(`fixed corpus replays ${fixture.name}`, async () => {
		const { verifyInput } = await import("./targets.js");
		assertFixedCase(fixture, verifyInput);
	});

	if (!fixture.expectedDraft) continue;
	test(`fixed corpus detects discarded or overwritten settings in ${fixture.name}`, async () => {
		const { verifyInput } = await import("./targets.js");
		const missing = JSON.parse(fixture.input.raw);
		missing.value.videos = [];
		assert.throws(
			() => assertFixedCase(fixture, verifyInput, JSON.stringify(missing)),
			/changed video ladder size/,
		);
		const overwritten = JSON.parse(fixture.input.raw);
		overwritten.value.videos[0].bitrate += 1;
		assert.throws(
			() => assertFixedCase(fixture, verifyInput, JSON.stringify(overwritten)),
			/lost authored draft values/,
		);
		if (fixture.input.target === "live-draft") {
			const lostDuration = JSON.parse(fixture.input.raw);
			delete lostDuration.value.segmentLength;
			assert.throws(
				() =>
					assertFixedCase(fixture, verifyInput, JSON.stringify(lostDuration)),
				/lost authored draft values/,
			);
		}
	});
}
