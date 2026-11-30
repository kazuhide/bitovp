import { expect, it } from "vitest";
import { parse } from "yaml";
import { buildPlan } from "../wizard/build-plan";
import { tryImportPresetIntoWizard } from "../wizard/plan-to-wizard";
import { compilePlan } from "./compiler";
import { encodingPlanSchema, tsMuxingSchema } from "./schema";
import { planToEncodingTemplateYaml } from "./template";
import { loadPlan } from "./test-support";
import { broadcastTsMuxingConfigurationSchema } from "./transport-stream";

const transport = {
	programNumber: 7,
	pmtPid: 100,
	pcrPid: 256,
	pcrInterval: 42,
	streamPids: { v540: 256, a64: 257 },
};

it("preserves authored TS program and PID settings through a wizard copy and compilation", () => {
	const example = loadPlan("fixed-bitrate-hls-on-aws");
	const original = encodingPlanSchema.parse({
		...example,
		inputs: example.inputs.map((input) =>
			"credentialId" in input
				? { ...input, credentialId: "11111111-1111-4111-8111-111111111111" }
				: input,
		),
		outputs: example.outputs.map((output) => ({
			...output,
			credentialId: "22222222-2222-4222-8222-222222222222",
		})),
		muxings: example.muxings.map((muxing) =>
			muxing.streamKey === "v540"
				? {
						kind: "TS",
						key: muxing.key,
						streamKey: "v540",
						destination: muxing.destination,
						additionalStreamKeys: ["a64"],
						configuration: transport,
					}
				: muxing,
		),
	});
	const imported = tryImportPresetIntoWizard(original);
	if (!imported.ok) throw new Error(imported.reasonKey);
	expect(encodingPlanSchema.parse(buildPlan(imported.state))).toEqual(original);
	const operation = compilePlan(original).find(
		({ kind }) => kind === "CREATE_MUXING_TS",
	);
	expect(operation?.payload).toMatchObject({
		transportStream: {
			settings: transport,
			streamKeys: ["v540", "a64"],
			primaryVideo: true,
		},
	});
	const template = parse(planToEncodingTemplateYaml(original));
	expect(template.encodings.main.muxings.ts.v540).toMatchObject({
		properties: {
			configuration: {
				programNumber: 7,
				pmt: { pid: 100 },
				pcr: { pid: 256, interval: 42 },
				videoStreams: [{ streamId: "$/encodings/main/streams/v540", pid: 256 }],
				audioStreams: [{ streamId: "$/encodings/main/streams/a64", pid: 257 }],
			},
		},
	});
});

it("rejects unknown, duplicated, reserved and PMT-conflicting PIDs", () => {
	for (const configuration of [
		{ ...transport, streamPids: { foreign: 256 } },
		{ ...transport, streamPids: { v540: 256, a64: 256 } },
		{ ...transport, streamPids: { v540: 8191 } },
		{ ...transport, pcrPid: transport.pmtPid },
		{ ...transport, pmtPid: 256 },
	]) {
		expect(
			tsMuxingSchema.safeParse({
				kind: "TS",
				key: "ts",
				streamKey: "v540",
				additionalStreamKeys: ["a64"],
				configuration,
			}).success,
		).toBe(false);
	}
});

it("uses the published Broadcast TS clock bounds independently", () => {
	for (const value of [
		{ initialProgramClockReference: 9_000_000_000 },
		{ initialProgramClockReference: 2_576_980_377_600 },
		{ initialPresentationTimeStamp: 5_400_000 },
		{ initialPresentationTimeStamp: 0 },
	])
		expect(broadcastTsMuxingConfigurationSchema.parse(value)).toEqual(value);
	for (const value of [
		{ initialProgramClockReference: 2_576_980_377_601 },
		{ initialPresentationTimeStamp: 5_400_001 },
		{ initialProgramClockReference: -1 },
	])
		expect(broadcastTsMuxingConfigurationSchema.safeParse(value).success).toBe(
			false,
		);
});
