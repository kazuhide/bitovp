import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { compileLiveChannel } from "../live/compiler";
import { liveChannelPlanSchema } from "../live/schema";
import { validateLiveChannel } from "../live/validate";
import { buildPlan } from "../wizard/build-plan";
import { planToWizardState } from "../wizard/plan-to-wizard";
import { compilePlan } from "./compiler";
import { curlForStep } from "./curl-from-step";
import { AUDIO_CODECS, encodingPlanSchema } from "./schema";
import { planToEncodingTemplateYaml } from "./template";
import { loadPlan } from "./test-support";
import { validatePlan } from "./validate";

const nielsen = {
	pcmToId3TaggingEnabled: true,
	distributorId: "station.example",
} as const;
const vod = () => loadPlan("av1-fmp4-dash-hls");
const live = () =>
	liveChannelPlanSchema.parse(
		JSON.parse(
			readFileSync(
				new URL(
					"../live/__fixtures__/live-rtmp-simple.plan.json",
					import.meta.url,
				),
				"utf8",
			),
		),
	);
const kind = "CREATE_NIELSEN_WATERMARK";

it("leaves Nielsen disabled by default in VOD and Live", () => {
	expect(compilePlan(vod()).some((op) => op.kind === kind)).toBe(false);
	expect(compileLiveChannel(live()).some((op) => op.kind === kind)).toBe(false);
	expect(planToEncodingTemplateYaml(vod())).not.toContain("nielsen");
});

it("retains Nielsen through VOD editing and emits one encoding-level request before start", () => {
	const plan = encodingPlanSchema.parse({ ...vod(), nielsen });
	expect(validatePlan(plan).filter((i) => i.level === "error")).toEqual([]);
	expect(encodingPlanSchema.parse(buildPlan(planToWizardState(plan)))).toEqual(
		plan,
	);
	const ops = compilePlan(plan);
	const requests = ops.filter((op) => op.kind === kind);
	expect(requests).toEqual([
		{
			step: "nielsen:encoding",
			kind,
			refs: { encodingId: "encoding" },
			payload: nielsen,
		},
	]);
	const operation = requests[0];
	if (!operation) throw new Error("Missing Nielsen operation");
	expect(ops.indexOf(operation)).toBeGreaterThan(
		ops.findIndex((op) => op.kind === "CREATE_ENCODING"),
	);
	expect(ops.indexOf(operation)).toBeLessThan(
		ops.findIndex((op) => op.kind === "START_ENCODING"),
	);
	const encodingId = "00000000-0000-4000-8000-000000000003";
	const curl = curlForStep({
		...operation,
		status: "DONE",
		request: { ...operation.payload, refs: { encodingId } },
	});
	expect(
		curlForStep({
			...operation,
			status: "DONE",
			request: { ...operation.payload, refs: operation.refs },
		}),
	).toMatchObject({ ok: false, code: "UNRESOLVED_PATH_PARAMS" });
	if (!curl.ok) throw new Error("Missing Nielsen cURL");
	expect(curl.command).toContain(
		`/encoding/encodings/${encodingId}/watermarking/nielsen`,
	);
	expect(
		JSON.parse(curl.command.match(/--data '([\s\S]*)'$/)?.[1] ?? "null"),
	).toEqual(nielsen);
});

it("configures only the sibling that carries audio in VOD requests and templates", () => {
	const plan = encodingPlanSchema.parse({
		...loadPlan("dolby-dv-hdr10-sdr-3ladder-profile5-single-input"),
		nielsen,
	});
	expect(
		compilePlan(plan)
			.filter((op) => op.kind === kind)
			.map((op) => op.refs.encodingId),
	).toEqual(["encoding:dv"]);
	const document = parse(planToEncodingTemplateYaml(plan));
	const validator = new Ajv2020({ strict: false, logger: false }).compile(
		JSON.parse(
			readFileSync(
				new URL(
					"./__fixtures__/bitmovin-encoding-template.schema.json",
					import.meta.url,
				),
				"utf8",
			),
		),
	);
	expect(validator(document), JSON.stringify(validator.errors)).toBe(true);
	const encodings = document.encodings;
	expect(encodings.dv.watermarking.nielsen.nielsen.properties).toEqual(nielsen);
	expect(encodings.hdr10).not.toHaveProperty("watermarking");
	expect(encodings.sdr).not.toHaveProperty("watermarking");
});

it("creates one Nielsen configuration before Live start", () => {
	const plan = liveChannelPlanSchema.parse({ ...live(), nielsen });
	expect(validateLiveChannel(plan).filter((i) => i.level === "error")).toEqual(
		[],
	);
	const ops = compileLiveChannel(plan);
	expect(ops.filter((op) => op.kind === kind)).toEqual([
		{
			step: "nielsen:encoding",
			kind,
			refs: { encodingId: "encoding" },
			payload: nielsen,
		},
	]);
	expect(ops.findIndex((op) => op.kind === kind)).toBeGreaterThan(
		ops.findIndex((op) => op.kind === "CREATE_ENCODING"),
	);
	expect(ops.findIndex((op) => op.kind === kind)).toBeLessThan(
		ops.findIndex((op) => op.kind === "START_LIVE_ENCODING"),
	);
});

it("rejects video-only Nielsen plans and never emits an inert configuration", () => {
	const plan = encodingPlanSchema.parse({ ...vod(), nielsen });
	plan.renditions = plan.renditions.filter((r) => !AUDIO_CODECS.has(r.codec));
	expect(validatePlan(plan)).toContainEqual(
		expect.objectContaining({
			level: "error",
			code: "PLAN_NIELSEN_NEEDS_AUDIO",
			path: "nielsen",
		}),
	);
	expect(compilePlan(plan).some((op) => op.kind === kind)).toBe(false);
	const channel = liveChannelPlanSchema.parse({ ...live(), nielsen });
	channel.renditions = channel.renditions.filter(
		(r) => !AUDIO_CODECS.has(r.codec),
	);
	expect(validateLiveChannel(channel)).toContainEqual(
		expect.objectContaining({
			level: "error",
			code: "PLAN_NIELSEN_NEEDS_AUDIO",
			path: "nielsen",
		}),
	);
	expect(compileLiveChannel(channel).some((op) => op.kind === kind)).toBe(
		false,
	);
});

it.each([
	{ distributorId: "station" },
	{ ...nielsen, distributorId: " " },
	{ ...nielsen, distributorId: "a".repeat(49) },
	{ ...nielsen, pcmToId3TaggingEnabled: false },
	{ ...nielsen, login: "not-required" },
])("rejects invalid Nielsen settings %j", (invalid) => {
	expect(
		encodingPlanSchema.safeParse({ ...vod(), nielsen: invalid }).success,
	).toBe(false);
	expect(
		liveChannelPlanSchema.safeParse({ ...live(), nielsen: invalid }).success,
	).toBe(false);
});

it("accepts a 48-character Nielsen distributor identifier", () => {
	const full = { ...nielsen, distributorId: "a".repeat(48) };
	expect(encodingPlanSchema.parse({ ...vod(), nielsen: full }).nielsen).toEqual(
		full,
	);
	expect(
		liveChannelPlanSchema.parse({ ...live(), nielsen: full }).nielsen,
	).toEqual(full);
});
