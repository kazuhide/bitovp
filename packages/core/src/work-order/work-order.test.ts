import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compilePlan } from "../plan/compiler";
import { type EncodingPlan, encodingPlanSchema } from "../plan/schema";
import {
	bindWorkOrderAccess,
	compiledWorkOrderAccess,
	estimateWorkOrder,
	estimateWorkOrderScenarios,
	importWorkOrders,
	instantiateWorkOrder,
	observeWorkOrderPolicy,
	proposeWorkOrderBundles,
	workOrderFileTargets,
	workOrderMappingSchema,
	workOrderPolicyProblems,
} from "./index";

const templateId = "00000000-0000-4000-8000-000000000101";
const seed = "2".repeat(32);
const template = encodingPlanSchema.parse(
	JSON.parse(
		readFileSync(
			new URL(
				"../plan/__fixtures__/mp4-muxed-av-progressive.plan.json",
				import.meta.url,
			),
			"utf8",
		),
	),
);
const orderInput = {
	id: "episode-001",
	source: "incoming/ep001.mov",
	durationSeconds: 60,
	inputCodec: "ProRes",
	inputBitrateMbps: 125,
	aisa: true,
};
function order(id = orderInput.id) {
	const result = importWorkOrders({
		format: "JSON",
		document: JSON.stringify({ ...orderInput, id }),
		defaultTemplateId: templateId,
	});
	if (!result[0]) throw new Error("No fixture order");
	return result[0];
}
const withDimensions = {
	...template,
	renditions: template.renditions.map((stream) =>
		stream.codec === "H264" ? { ...stream, width: 1920 } : stream,
	),
};

describe("work order document intake", () => {
	it("binds repeating XML, attributes, label aliases, and literal JSON keys with the same profile model", () => {
		const mapping = workOrderMappingSchema.parse({
			version: 1,
			orders: "/Batch/Instruction",
			fields: {
				id: "@jobId",
				source: "Master.#text",
				priority: "Queue",
				aisa: "Labels.Feature",
			},
			priorityValues: { urgent: 90 },
			aisaValues: { spotlight: true },
		});
		const [first, second] = importWorkOrders({
			format: "XML",
			document:
				'<Batch><Instruction jobId="c1"><Master origin="archive">folder/a&amp;b.mov</Master><Queue>urgent</Queue><Labels><Feature>spotlight</Feature></Labels></Instruction><Instruction jobId="c2"><Master origin="archive"><![CDATA[folder/a+b.mov]]></Master></Instruction></Batch>',
			defaultTemplateId: templateId,
			mapping,
		});
		expect(first).toMatchObject({
			id: "c1",
			source: "folder/a&b.mov",
			priority: 90,
			aisa: true,
		});
		expect(second).toMatchObject({
			id: "c2",
			source: "folder/a+b.mov",
			aisa: false,
		});
		expect(
			importWorkOrders({
				format: "JSON",
				document: JSON.stringify({
					"batch.v2": [{ key: "a1", "input/file": "folder/file.mov" }],
				}),
				mapping: {
					version: 1,
					orders: "/batch.v2",
					fields: { id: "key", source: "/input~1file" },
				},
				defaultTemplateId: templateId,
			}),
		).toMatchObject([{ id: "a1", source: "folder/file.mov" }]);
	});

	it("refuses an ambiguous mapping, DTDs, duplicate IDs and output traversal", () => {
		expect(() =>
			importWorkOrders({
				format: "XML",
				document:
					"<workOrder><id>c1</id><source>a.mov</source><source>b.mov</source></workOrder>",
				defaultTemplateId: templateId,
			}),
		).toThrow("NON_SCALAR_FIELD");
		expect(() =>
			importWorkOrders({
				format: "XML",
				document: "<!DOCTYPE workOrder><workOrder />",
			}),
		).toThrow("XML_DTD_DISABLED");
		expect(() =>
			importWorkOrders({
				format: "JSON",
				document: JSON.stringify([orderInput, orderInput]),
				defaultTemplateId: templateId,
			}),
		).toThrow("DUPLICATE_ORDER");
		expect(() =>
			importWorkOrders({
				format: "JSON",
				document: JSON.stringify({
					...orderInput,
					outputPrefix: "root/../outside",
				}),
				defaultTemplateId: templateId,
			}),
		).toThrow("INVALID_FIELD");
	});

	it.each([
		"9007199254740992",
		"9007199254740993",
		"9007199254740991.1",
		"1e-400",
		"1.5",
	])("rejects numeric order ID %s with an unsafe or fractional value", (id) => {
		expect(() =>
			importWorkOrders({
				format: "JSON",
				document: `{"row":{"source":"incoming.mov","externalId":${id}}}`,
				mapping: {
					version: 1,
					orders: "row",
					fields: { id: "externalId", source: "source" },
				},
				defaultTemplateId: templateId,
			}),
		).toThrow(
			expect.objectContaining({ code: "INVALID_FIELD", row: 1, field: "id" }),
		);
	});

	it("keeps distinct exact ID strings and safe integers while retaining numeric estimates", () => {
		const orders = importWorkOrders({
			format: "JSON",
			document: `[
				{"id":"9007199254740992","source":"incoming.mov"},
				{"id":"9007199254740993","source":"incoming.mov"},
				{"id":9007199254740991,"source":"incoming.mov","durationSeconds":12.375},
				{"id":120e-1,"source":"incoming.mov"}
			]`,
			defaultTemplateId: templateId,
		});
		expect(orders.map(({ id }) => id)).toEqual([
			"9007199254740992",
			"9007199254740993",
			"9007199254740991",
			"12",
		]);
		expect(orders[2]?.durationMs).toBe(12_375);
	});
});

describe("work order template outputs and input supplements", () => {
	it.each([
		{ mirrorPath: "/shared/mirrors/", relativeDirectory: "shared/mirrors/qc/" },
		{ mirrorPath: "", relativeDirectory: "qc/" },
	])("scopes the template mirror folder $mirrorPath to each work order", ({
		mirrorPath,
		relativeDirectory,
	}) => {
		const preset = {
			id: templateId,
			revision: 1,
			name: "Template",
			body: { ...template, qc: { vmaf: true, mirrorPath } },
		};
		const actual = ["one", "two"].map((id) => {
			const result = instantiateWorkOrder(order(id), preset, seed, "OFF");
			if (!result.ok) throw new Error(result.reasons.join(", "));
			return compilePlan(result.plan).find(
				({ step }) => step === "qc-muxing:v1080",
			)?.payload.outputPath;
		});
		expect(actual).toEqual([
			`work-orders/${seed}/one/${relativeDirectory}`,
			`work-orders/${seed}/two/${relativeDirectory}`,
		]);
		expect(preset.body.qc.mirrorPath).toBe(mirrorPath);
	});

	it("refuses to move a mirror directory with traversal beyond the work order", () => {
		expect(
			instantiateWorkOrder(
				order(),
				{
					id: templateId,
					revision: 1,
					name: "Template",
					body: { ...template, qc: { vmaf: true, mirrorPath: "../shared" } },
				},
				seed,
				"OFF",
			),
		).toEqual({ ok: false, reasons: ["QC_MIRROR_PATH_UNSUPPORTED"] });
	});

	it("refuses SCC conversion rather than reading the template's saved subtitle source", () => {
		const preset = {
			id: templateId,
			revision: 1,
			name: "Template",
			body: {
				...template,
				supplements: [
					{
						kind: "SCC_CONVERSION",
						key: "convert-scc",
						inputKey: "main",
						inputPath: "saved/old-master.scc",
						destination: { outputKey: "origin", path: "caption" },
						filename: "caption.vtt",
					},
				],
			},
		};
		const mappings: Record<string, string>[] = [
			{},
			{ "convert-scc": "incoming/fresh.scc" },
		];
		for (const sources of mappings) {
			expect(
				instantiateWorkOrder({ ...order(), sources }, preset, seed, "OFF"),
			).toEqual({ ok: false, reasons: ["SUPPLEMENT_SOURCE_UNSUPPORTED"] });
		}
	});
});

describe("work order estimates and compatibility", () => {
	it("preserves unknown base units and calculates known 10-second and pass factors", () => {
		expect(estimateWorkOrder(order(), template).baseMilliMinutes).toBeNull();
		expect(estimateWorkOrder(order(), withDimensions)).toMatchObject({
			baseMilliMinutes: 11_625,
			weightedOutputFactor: 4.65,
			codecMultiplier: 2,
			bitrateMultiplier: 1.25,
			passMultiplier: 1,
		});
		expect(
			estimateWorkOrder(order(), {
				...withDimensions,
				generation: { ...withDimensions.generation, encodingMode: "TWO_PASS" },
			}),
		).toMatchObject({ baseMilliMinutes: null, passMultiplier: null });
		expect(
			estimateWorkOrder({ ...order(), inputBitrateMbps: 2001 }, withDimensions)
				.baseMilliMinutes,
		).toBeNull();
	});

	it("uses either the AISA contract addend or PAYG allowance, and keeps missing input distinct from zero", () => {
		const priced = estimateWorkOrderScenarios(
			[order(), { aisa: false, durationMs: 120_000 }],
			{
				aisaBilling: "PAYG",
				monthlyRepeats: 500,
				paygAisaAllowanceMinutes: 600,
			},
		);
		expect(priced).toEqual({
			all: { inputMinutes: 1500, contractAddend: null, costUsd: 81 },
			flagged: { inputMinutes: 500, contractAddend: null, costUsd: 0 },
		});
		expect(
			estimateWorkOrderScenarios([order(), { aisa: false }], {
				aisaBilling: "CONTRACT",
				monthlyRepeats: 100,
				paygAisaAllowanceMinutes: 0,
				contractUsdPerBillableMinute: 0.02,
			}),
		).toEqual({
			all: { inputMinutes: null, contractAddend: null, costUsd: null },
			flagged: { inputMinutes: 100, contractAddend: 700, costUsd: 14 },
		});
	});

	it("checks the public ACL and fallback regions including an unresolved AUTO", () => {
		const policy = observeWorkOrderPolicy({
			...template,
			bitmovin: { ...template.bitmovin, fallbackCloudRegions: ["AUTO"] },
		});
		expect(
			workOrderPolicyProblems(policy, new Set(["AWS_AP_NORTHEAST_1", "AUTO"])),
		).toEqual(["PUBLIC_READ", "REGION_OUTSIDE_ALLOWLIST"]);
	});

	it("checks each compiled region and each fallback for explicit sibling encodings", () => {
		const first = {
			key: "first",
			name: "First",
			cloudRegion: "AWS_AP_NORTHEAST_1",
		};
		const plan = {
			...template,
			bitmovin: { ...template.bitmovin, cloudRegion: "AUTO" },
			encodings: [
				first,
				{ key: "second", name: "Second", cloudRegion: "AWS_AP_NORTHEAST_1" },
			],
		};
		expect(observeWorkOrderPolicy(plan).regions).toEqual([
			"AWS_AP_NORTHEAST_1",
		]);
		expect(
			observeWorkOrderPolicy({
				...plan,
				encodings: [first, { key: "second", name: "Second" }],
				bitmovin: { ...plan.bitmovin, fallbackCloudRegions: ["AWS_US_EAST_1"] },
			}).regions,
		).toEqual(["AWS_AP_NORTHEAST_1", "AUTO", "AWS_US_EAST_1"]);
	});

	it("finds only provably compatible distinct S3 outputs and never copies a template source path", () => {
		function entry(
			id: string,
			bucket: string,
			source = "incoming/ep001.mov",
			kantar?: EncodingPlan["kantar"],
		) {
			const result = instantiateWorkOrder(
				{ ...order(id), source },
				{
					id: templateId,
					revision: 1,
					name: "Template",
					body: {
						...withDimensions,
						kantar,
						outputs: withDimensions.outputs.map((output) => ({
							...output,
							bucket,
						})),
						muxings: withDimensions.muxings.map((muxing) => ({
							...muxing,
							destination: { ...muxing.destination, acl: "PRIVATE" },
						})),
					},
				},
				seed,
				"OFF",
			);
			if (!result.ok) throw new Error(result.reasons.join(", "));
			return {
				...result,
				order: order(id),
				estimate: estimateWorkOrder(order(id), result.plan),
			};
		}
		const a = entry("a", "sample-a");
		const b = entry("b", "sample-b");
		expect(a.plan.ingest.map(({ inputPath }) => inputPath)).toEqual([
			"incoming/ep001.mov",
			"incoming/ep001.mov",
		]);
		expect(proposeWorkOrderBundles([a, b])).toMatchObject([
			{
				orderIds: ["a", "b"],
				savedBaseMilliMinutes: 11_625,
				proposedPlan: { deliveryMirrors: [{ outputKey: "intake-mirror-0" }] },
			},
		]);
		expect(proposeWorkOrderBundles([a, entry("c", "sample-a")])).toEqual([]);
		expect(
			proposeWorkOrderBundles([a, entry("d", "sample-d", "different.mov")]),
		).toEqual([]);
		const kantar: EncodingPlan["kantar"] = {
			credentialId: "00000000-0000-4000-8000-000000000102",
			licenseId: 1,
			channelName: "Example channel",
			contentReference: "example",
			serverUrl: "https://watermark.example.test",
			reportDestination: {
				outputKey: "origin",
				path: "reports",
				acl: "PRIVATE",
			},
		};
		const reportA = entry("report-a", "sample-a", undefined, kantar);
		const reportB = entry("report-b", "sample-b", undefined, kantar);
		expect(
			compilePlan(reportA.plan).some(
				(operation) => operation.refs.reportOutputId === "output:origin",
			),
		).toBe(true);
		expect(proposeWorkOrderBundles([reportA, reportB])).toEqual([]);
		expect(
			instantiateWorkOrder(
				order(),
				{ id: templateId, name: "Plain", revision: 1, body: template },
				seed,
				"FLAGGED",
			),
		).toEqual({ ok: false, reasons: ["AISA_TEMPLATE_REQUIRED"] });
	});
});

it("projects only fixed filenames of the saved launch and its mirrors", () => {
	const data = instantiateWorkOrder(
		order(),
		{ id: templateId, name: "Template", revision: 1, body: template },
		seed,
		"OFF",
	);
	if (!data.ok) throw new Error("fixture failed");
	expect(workOrderFileTargets(template)).toEqual([]);
	const first = data.plan.outputs[0];
	if (!first) throw new Error("missing fixture output");
	const targets = workOrderFileTargets({
		...data.plan,
		outputs: [first, { ...first, key: "mirror" }],
		deliveryMirrors: [{ outputKey: "mirror" }],
	});
	expect(targets).toHaveLength(2);
	expect(targets[0]?.files).toEqual([
		`work-orders/${seed}/episode-001/output/mp4-muxed-av-progressive/output.mp4`,
	]);
	expect(targets[1]?.files).toEqual(targets[0]?.files);
});
it.each([
	true,
	false,
])("includes compiler-owned QC files (only = %s) even with delivery mirrors", (only) => {
	const data = instantiateWorkOrder(
		order(),
		{
			id: templateId,
			name: "Template",
			revision: 1,
			body: { ...template, qc: { vmaf: true, only } },
		},
		seed,
		"OFF",
	);
	if (!data.ok) throw new Error("fixture failed");
	const first = data.plan.outputs[0];
	if (!first) throw new Error("missing output");
	const result = workOrderFileTargets({
		...data.plan,
		outputs: [first, { ...first, key: "mirror" }],
		deliveryMirrors: [{ outputKey: "mirror" }],
	});
	expect(result).toHaveLength(2);
	for (const entry of result) {
		expect(entry.files).toHaveLength(only ? 1 : 2);
		expect(entry.files.some((name) => /\/qc\/[^/]+\.mp4$/u.test(name))).toBe(
			true,
		);
		expect(entry.files.some((name) => name.endsWith("/output.mp4"))).toBe(
			!only,
		);
	}
});
it("checks all private grants including inherited mirrors and extra reports", () => {
	const access = [
		{ key: "origin", kind: "S3", state: "PRIVATE" },
		{ key: "mirror", kind: "S3", state: "UNRESOLVED" },
	] as const;
	const refs = {
		outputId: "output:origin",
		mirrorOutputIds: ["output:mirror"],
		reportOutputId: "output:origin",
		aiAssetDescriptionOutputId: "output:origin",
	};
	const payload = {
		acl: "PRIVATE",
		reportAcl: "PRIVATE",
		aiSceneAnalysis: { features: { assetDescription: { acl: "PRIVATE" } } },
	};
	expect(compiledWorkOrderAccess(access, [{ refs, payload }], true)).toEqual({
		blocked: false,
		outputs: [access[0], { ...access[1], state: "DEFAULT_PRIVATE" }],
	});
	for (const override of [
		{ reportAcl: undefined },
		{ acl: undefined },
		{ aiSceneAnalysis: {} },
		{ mirrorOutputAcls: ["PUBLIC_READ"] },
		{ mirrorOutputAcls: [] },
	]) {
		expect(
			compiledWorkOrderAccess(
				access,
				[
					{ refs, payload: { ...payload, ...override } },
					{ refs, payload },
				],
				false,
			).blocked,
		).toBe(true);
	}
});
it("fails closed for dropped or public compiled grants including mirrors, AISA and report writes", () => {
	const access = bindWorkOrderAccess(template).access;
	expect(access[0]?.state).toEqual("PUBLIC_READ");
	const writes: Record<string, string | string[]>[] = [
		{ outputId: "output:origin" },
		{ reportOutputId: "output:origin" },
		{ aiAssetDescriptionOutputId: "output:origin" },
		{ mirrorOutputIds: ["output:origin"] },
	];
	for (const refs of writes) {
		expect(
			compiledWorkOrderAccess(
				[{ key: "origin", kind: "S3", state: "PRIVATE" }],
				[{ refs, payload: {} }],
				false,
			).blocked,
		).toBe(true);
	}
});
