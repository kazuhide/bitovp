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
