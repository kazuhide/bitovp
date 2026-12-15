import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { editingSquarePixelDimensions } from "../src/content-editing/normalization-evidence";

type Example = {
	width: number;
	height: number;
	ratio: [number, number] | null;
	expected: [number, number] | null;
};

const model = fileURLToPath(
	new URL("../../../verification/lean/EditingAspect.lean", import.meta.url),
);
const examples: Example[] = JSON.parse(
	execFileSync("lean", ["--run", model], { encoding: "utf8" }),
);
const inputs = new Set<string>();
for (const { width, height, ratio, expected } of examples) {
	const source = {
		width,
		height,
		...(ratio ? { sampleAspectRatio: { num: ratio[0], den: ratio[1] } } : {}),
	};
	const key = JSON.stringify(source);
	inputs.add(key);
	assert.deepEqual(
		editingSquarePixelDimensions(source),
		expected ? { width: expected[0], height: expected[1] } : null,
		key,
	);
}
assert.equal(inputs.size, 12 * 17);
console.log("Editing geometry agrees with Lean on %d inputs", inputs.size);
