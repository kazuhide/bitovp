import { mapDestinations } from "../plan/destinations";
import { type EncodingPlan, encodingPlanSchema } from "../plan/schema";
import {
	instantiateTemplatePlan,
	type TemplateSourceParam,
	templateSourceSites,
} from "../plan/template-instantiate";
import type { WorkOrderEstimate } from "./estimate";
import { isWorkOrderOutputSegment, type WorkOrder } from "./import";
import { type AisaSelection, selectWorkOrderAisa } from "./policy";

export type WorkOrderTemplate = {
	id: string;
	name: string;
	revision: number;
	body: unknown;
};

export function instantiateWorkOrder(
	order: WorkOrder,
	template: WorkOrderTemplate,
	seed: string,
	selection: AisaSelection,
) {
	const parsed = encodingPlanSchema.safeParse(template.body);
	if (template.id !== order.templateId || !parsed.success)
		return { ok: false, reasons: ["TEMPLATE_INVALID"] } as const;
	const plan = parsed.data;
	// Template source sites cover streams. A path-bearing supplement would
	// otherwise keep reading a sidecar from the previous master.
	if (plan.supplements?.some((item) => "inputPath" in item))
		return { ok: false, reasons: ["SUPPLEMENT_SOURCE_UNSUPPORTED"] } as const;
	const mirrorSegments = plan.qc?.mirrorPath?.split("/").filter(Boolean);
	if (mirrorSegments?.some((segment) => !isWorkOrderOutputSegment(segment)))
		return { ok: false, reasons: ["QC_MIRROR_PATH_UNSUPPORTED"] } as const;
	const sites = templateSourceSites(plan);
	const explicit = new Map(Object.entries(order.sources));
	const sameMaster =
		sites.length > 0 &&
		sites.every(
			(site) =>
				site.list === "ingest" &&
				site.inputKey === sites[0]?.inputKey &&
				site.currentPath === sites[0]?.currentPath,
		);
	const sources: [string, TemplateSourceParam][] = [...explicit].map(
		([siteId, objectKey]) => [siteId, { objectKey }],
	);
	for (const site of sites) {
		if (explicit.has(site.siteId)) continue;
		if (!order.source || !sameMaster)
			return { ok: false, reasons: ["SOURCE_MAPPING_REQUIRED"] } as const;
		sources.push([site.siteId, { objectKey: order.source }]);
	}
	if (sites.length === 0)
		return { ok: false, reasons: ["SOURCE_MAPPING_REQUIRED"] } as const;
	if (!/^[a-f0-9]{32}$/u.test(seed))
		return { ok: false, reasons: ["INVALID_SEED"] } as const;
	const enabled = selectWorkOrderAisa(selection, order.aisa);
	if (enabled && !plan.aiSceneAnalysis)
		return { ok: false, reasons: ["AISA_TEMPLATE_REQUIRED"] } as const;
	const result = instantiateTemplatePlan({
		presetBody: {
			...plan,
			aiSceneAnalysis: enabled ? plan.aiSceneAnalysis : undefined,
			bitmovin: {
				...plan.bitmovin,
				schedulingPriority: order.priority ?? plan.bitmovin.schedulingPriority,
			},
		},
		sources: Object.fromEntries(sources),
		outputPrefixTemplate: [order.outputPrefix, "work-orders", seed, order.id]
			.filter(Boolean)
			.join("/"),
		name: order.name,
		templateName: template.name,
		now: new Date(0),
		uuid: seed,
	});
	if (!result.ok)
		return {
			ok: false,
			reasons: result.issues.map((issue) => issue.code),
		} as const;
	const qc = result.plan.qc;
	const instantiatedPlan =
		qc && mirrorSegments
			? {
					...result.plan,
					qc: {
						...qc,
						// The compiler appends its own qc/ directory.
						mirrorPath: [result.outputPrefix, ...mirrorSegments].join("/"),
					},
				}
			: result.plan;
	return {
		ok: true,
		plan: instantiatedPlan,
		outputPrefix: result.outputPrefix,
	} as const;
}

type WorkOrderBundleInput = {
	order: WorkOrder;
	plan: EncodingPlan;
	outputPrefix: string;
	estimate: WorkOrderEstimate;
};

export type WorkOrderBundle = {
	orderIds: string[];
	proposedPlan: EncodingPlan;
	savedBaseMilliMinutes: number | null;
};

export function compatibleWorkOrderDestinations(
	layoutEqual: boolean,
	sameStorageKind: boolean,
	differentBucket: boolean,
) {
	return layoutEqual && sameStorageKind && differentBucket;
}

function stableJson(value: unknown): string {
	return JSON.stringify(value, (_key, entry: unknown) =>
		entry && typeof entry === "object" && !Array.isArray(entry)
			? Object.fromEntries(
					Object.entries(entry).sort(([a], [b]) =>
						a < b ? -1 : a > b ? 1 : 0,
					),
				)
			: entry,
	);
}

function mirrorCandidate(item: WorkOrderBundleInput) {
	const { plan, outputPrefix, order } = item;
	const output = plan.outputs[0];
	if (
		plan.outputs.length !== 1 ||
		!output ||
		(output.kind !== "S3" && output.kind !== "S3_ROLE_BASED") ||
		plan.deliveryMirrors ||
		plan.encodings?.length ||
		plan.delivery ||
		plan.qc ||
		// Output mirrors do not copy the encoding-level watermarking report.
		plan.kantar ||
		plan.aiSceneAnalysis ||
		plan.perTitle ||
		plan.drm.length ||
		plan.internal ||
		plan.supplements?.length ||
		plan.manifests.length ||
		plan.muxings.some((muxing) => muxing.kind !== "MP4")
	)
		return null;
	const layout = mapDestinations(
		{ ...plan, name: undefined, outputs: undefined },
		(destination) => ({
			...destination,
			outputKey:
				destination.outputKey === output.key ? "output" : destination.outputKey,
			path:
				destination.path === outputPrefix
					? ""
					: destination.path.startsWith(`${outputPrefix}/`)
						? destination.path.slice(outputPrefix.length + 1)
						: destination.path,
		}),
	);
	const equivalence = stableJson([
		layout,
		order.outputPrefix,
		order.durationMs,
		order.inputCodec,
		order.inputBitrateMbps,
	]);
	return { output, equivalence, item };
}

/** Recommend S3 fan-out only for equivalent progressive deliveries with
 * different buckets. The proposal aligns all relative output paths under one
 * launch prefix and preserves distinct buckets. */
export function proposeWorkOrderBundles(
	items: WorkOrderBundleInput[],
): WorkOrderBundle[] {
	const groupByLayout = new Map<
		string,
		NonNullable<ReturnType<typeof mirrorCandidate>>[]
	>();
	for (const item of items) {
		const candidate = mirrorCandidate(item);
		if (!candidate) continue;
		const key = stableJson([candidate.output.kind, candidate.equivalence]);
		const group = groupByLayout.get(key) ?? [];
		group.push(candidate);
		groupByLayout.set(key, group);
	}
	return [...groupByLayout.values()].flatMap((group) => {
		const first = group[0];
		if (
			!first ||
			group.length < 2 ||
			new Set(group.map(({ output }) => output.bucket)).size !== group.length ||
			!group
				.slice(1)
				.every(({ output, equivalence }) =>
					compatibleWorkOrderDestinations(
						equivalence === first.equivalence,
						output.kind === first.output.kind,
						output.bucket !== first.output.bucket,
					),
				)
		)
			return [];
		const additionalOutputs = group.slice(1).map(({ output }, index) => ({
			...output,
			key:
				first.output.key === `intake-mirror-${index}`
					? `intake-output-${index}`
					: `intake-mirror-${index}`,
		}));
		const minutes = first.item.estimate.baseMilliMinutes;
		return [
			{
				orderIds: group.map(({ item }) => item.order.id),
				proposedPlan: {
					...first.item.plan,
					outputs: [first.output, ...additionalOutputs],
					deliveryMirrors: additionalOutputs.map(({ key }) => ({
						outputKey: key,
					})),
				},
				savedBaseMilliMinutes:
					minutes === null ? null : minutes * (group.length - 1),
			},
		];
	});
}
