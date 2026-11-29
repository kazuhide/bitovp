import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { compilePlan } from "../plan/compiler";
import { dolbyDigitalMetadataSchema } from "../plan/dolby-digital-metadata";
import { encodingPlanSchema } from "../plan/schema";
import { planToEncodingTemplateYaml } from "../plan/template";
import { buildPlan, DEFAULT_WIZARD_STATE } from "./build-plan";
import { tryImportPresetIntoWizard } from "./plan-to-wizard";

const credential = "11111111-1111-4111-8111-111111111111";

it.each([
	"DD",
	"DDPLUS",
] as const)("keeps %s metadata when compiling and reopening the VOD form", (codec) => {
	const state = structuredClone(DEFAULT_WIZARD_STATE);
	state.name = "Dolby metadata";
	Object.assign(state.inputFiles[0] ?? {}, {
		credentialId: credential,
		bucket: "source",
		path: "movie.mov",
	});
	Object.assign(state.output, {
		credentialId: credential,
		bucket: "deliveries",
		basePath: "broadcast/",
		publicRead: false,
	});
	const metadata = {
		loudnessControl: { mode: "PASSTHROUGH", dialnorm: -27, peakLimit: -2.5 },
		preprocessing: {
			dynamicRangeCompression: { lineMode: "FILM_LIGHT", rfMode: "SPEECH" },
		},
		bitstreamInfo: { surroundExMode: "ENABLED" },
		downmixing: { preferredMode: "LT_RT", ltRtCenterMixLevel: "ZERO_DB" },
	} as const;
	state.audios = [
		Object.assign(
			{ codec, rate: 48000, bitrate: 384000, channelLayout: "CL_5_1" },
			{ dolbyDigitalMetadata: metadata },
		),
	];
	const plan = encodingPlanSchema.parse(buildPlan(state));
	expect(plan.renditions.find((row) => row.codec === codec)).toMatchObject(
		metadata,
	);
	const operation = compilePlan(plan).find(
		(row) => row.kind === `CREATE_CODEC_${codec}`,
	);
	expect(operation?.payload).toMatchObject(metadata);
	const family = codec === "DD" ? "dolbyDigital" : "dolbyDigitalPlus";
	const template = parse(planToEncodingTemplateYaml(plan));
	const codecResources = template.configurations.audio[family];
	expect(Object.values(codecResources)).toMatchObject([
		{ properties: metadata },
	]);
	const reopened = tryImportPresetIntoWizard(plan);
	expect(reopened.ok).toBe(true);
	if (!reopened.ok) throw new Error("Expected editable Dolby audio");
	expect(reopened.state.audios[0]).toMatchObject({
		dolbyDigitalMetadata: metadata,
	});
	expect(encodingPlanSchema.parse(buildPlan(reopened.state))).toEqual(plan);
});

it.each([
	"dolbyDigital",
	"dolbyDigitalPlus",
] as const)("uses the pinned %s peak limit bounds", (codec) => {
	const schema = JSON.parse(
		readFileSync(
			new URL(
				"../plan/__fixtures__/bitmovin-encoding-template.schema.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	const { minimum, maximum } =
		schema.properties.configurations.properties.audio.properties[codec]
			.patternProperties["^[A-Za-z0-9_-]+$"].properties.properties.properties
			.loudnessControl.properties.peakLimit;
	const valid = (peakLimit: number) =>
		dolbyDigitalMetadataSchema.safeParse({
			loudnessControl: { mode: "PASSTHROUGH", dialnorm: -24, peakLimit },
		}).success;
	expect(valid(minimum)).toBe(true);
	expect(valid(maximum)).toBe(true);
	expect(valid(minimum - 0.01)).toBe(false);
	expect(valid(maximum + 0.01)).toBe(false);
});
