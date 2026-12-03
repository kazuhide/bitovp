import assert from "node:assert/strict";
import { test } from "node:test";
import { captureCoverage, sourceCoverageFiles } from "./coverage";
import regressions from "./regressions.json";
import { search, TARGETS } from "./search";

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

for (const { input, name, schemaVersion, expectDraftOpen } of regressions) {
	test(`fixed corpus replays ${name}`, async () => {
		const { verifyInput } = await import("./targets.js");
		assert.equal(schemaVersion, 1);
		const target = TARGETS.find((value) => value === input.target);
		assert.ok(target, "unrecognized corpus target");
		const restored = verifyInput({ raw: input.raw, target });
		if (expectDraftOpen)
			assert.equal(restored, true, "discarded the entire draft");
	});
}
