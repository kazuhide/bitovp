import { describe, expect, it } from "vitest";
import { outputStorageKeys, outputsMayShareStorage } from "./output-files";
import { samplePresetPlan } from "./sample-presets";
import { encodingPlanSchema } from "./schema";
import { validatePlan } from "./validate";

const credentialId = "11111111-1111-4111-8111-111111111111";
const aliasId = "22222222-2222-4222-8222-222222222222";
const first = {
	key: "main",
	kind: "AZURE" as const,
	name: "main",
	credentialId,
	expectedAccountName: "archive",
	container: "media",
};
const other = { ...first, key: "other", credentialId: aliasId };

function layout(
	second: Omit<typeof other, "expectedAccountName"> & {
		expectedAccountName?: string;
	},
) {
	const sample = encodingPlanSchema.parse(
		samplePresetPlan("fixed-bitrate-hls-on-aws"),
	);
	return encodingPlanSchema.parse({
		...sample,
		outputs: [first, second],
		renditions: sample.renditions.filter(({ codec }) => codec === "H264"),
		muxings: [first, second].map(({ key }, i) => ({
			key,
			kind: "MP4",
			streamKey: i ? "v360" : "v540",
			filename: "feature.mp4",
			destination: { outputKey: key, path: "delivery" },
		})),
		manifests: [],
	});
}
describe("physical Azure delivery aliases", () => {
	it.each([
		[other, true],
		[{ ...other, expectedAccountName: "different" }, false],
		[{ ...other, container: "other" }, false],
		[{ ...other, credentialId, expectedAccountName: undefined }, true],
	] as const)("identifies the actual container for %o", (second, collides) => {
		const plan = layout(second);
		expect(outputsMayShareStorage(first, second)).toBe(collides);
		expect(
			[...outputStorageKeys(plan, "main")][0] ===
				[...outputStorageKeys(plan, "other")][0],
		).toBe(collides);
		const errors = validatePlan(plan).filter(
			(issue) => issue.level === "error",
		);
		expect(errors.map(({ code }) => code)).toEqual(
			collides ? ["PLAN_OUTPUT_FILE_COLLISION"] : [],
		);
	});
});

describe("re-running older plans without aliasing Azure writers", () => {
	function errors(plan: ReturnType<typeof layout>) {
		return validatePlan(plan, { demoteFileOutputRails: true }).filter(
			(issue) =>
				issue.level === "error" && issue.code === "PLAN_OUTPUT_FILE_COLLISION",
		);
	}

	it("keeps a confirmed account alias as an error and distinct destinations independent", () => {
		expect(errors(layout(other))).toHaveLength(1);
		expect(
			errors(layout({ ...other, expectedAccountName: "different" })),
		).toEqual([]);
		const plan = layout(other);
		const dest = plan.muxings[1]?.destination;
		if (!dest) throw new Error("Expected a delivery path");
		dest.path = "./delivery";
		expect(errors(plan)).toEqual([]);
		expect(validatePlan(plan, { demoteFileOutputRails: true })).toContainEqual(
			expect.objectContaining({
				code: "PLAN_OUTPUT_FILE_COLLISION",
				level: "warning",
			}),
		);
	});

	it("checks the actual shared mirror and leaves non-Azure historical policy alone", () => {
		const plan = layout({ ...other, expectedAccountName: "separate" });
		plan.deliveryMirrors = [{ outputKey: "copy" }];
		plan.outputs.push({ ...first, key: "copy", container: "backup" });
		expect(errors(plan)).toHaveLength(1);
		plan.outputs.pop();
		plan.outputs.push({
			kind: "S3",
			key: "copy",
			credentialId,
			name: "S3",
			bucket: "archive",
		});
		expect(errors(plan)).toEqual([]);
	});

	it("rejects aliases of a primary and of another mirror even for a single writer", () => {
		const plan = layout(other);
		plan.muxings = plan.muxings.slice(0, 1);
		plan.deliveryMirrors = [{ outputKey: "other" }];
		expect(errors(plan)).toHaveLength(1);
		plan.outputs = [first, { ...other, expectedAccountName: "separate" }];
		expect(errors(plan)).toEqual([]);
		plan.outputs.push({
			...first,
			key: "third",
			expectedAccountName: "separate",
			credentialId: "33333333-3333-4333-8333-333333333333",
		});
		plan.deliveryMirrors.push({ outputKey: "third" });
		expect(errors(plan)).toHaveLength(1);
	});
});
