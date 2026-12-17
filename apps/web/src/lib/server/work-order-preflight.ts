import "server-only";
import { createHash } from "node:crypto";
import {
	applyAccountDefaultsToPlan,
	type EncodingPlan,
	isLocalGpuEnabled,
	planHasErrors,
	submitEncodingJob,
	validatePlan,
} from "@bitovp/core";
import {
	type AisaSelection,
	bindWorkOrderAccess,
	compiledWorkOrderAccess,
	estimateWorkOrder,
	estimateWorkOrderScenarios,
	instantiateWorkOrder,
	observeWorkOrderPolicy,
	proposeWorkOrderBundles,
	selectWorkOrderAisa,
	type WorkOrder,
	type WorkOrderEstimate,
	type WorkOrderPricing,
	type WorkOrderTemplate,
	workOrderPolicyProblems,
} from "@bitovp/core/work-order";
import {
	findOrganizationDeliveryPreset,
	listVmafCloudProfiles,
	watchAzureOutputAccounts,
} from "@bitovp/db";
import type {
	WorkOrderPreview,
	WorkOrderPreviewRow,
} from "@/app/vod/intake/contract";
import { canonicalCreateRequestJson } from "@/lib/creation-submission-contract";
import {
	bindAzureOutputAccounts,
	needsAzureAccountCheck,
} from "@/lib/vod-azure-outputs";
import type { ServerContext } from "./context";
import { readFeatureFlags } from "./feature-flags";
import { submitterValidationOptions } from "./plan-validation";

type LaunchBody = {
	plan: EncodingPlan;
	presetId: string;
	presetRevision: number;
};
type PreparedOrder = {
	order: WorkOrder;
	row: WorkOrderPreviewRow;
	bundleInput?: {
		plan: EncodingPlan;
		outputPrefix: string;
		estimate: WorkOrderEstimate;
	};
	launchBody?: LaunchBody;
};

export function allowedWorkOrderRegions(value: string | undefined) {
	return new Set(
		value
			?.split(",")
			.map((item) => item.trim())
			.filter(Boolean),
	);
}

function observedOrder(order: WorkOrder) {
	return {
		id: order.id,
		name: order.name,
		durationSeconds:
			order.durationMs === undefined ? undefined : order.durationMs / 1000,
		inputCodec: order.inputCodec,
		inputBitrateMbps: order.inputBitrateMbps,
	};
}

export function workOrderDigest(body: LaunchBody) {
	return createHash("sha256")
		.update(canonicalCreateRequestJson(body))
		.digest("hex");
}

/** The same validator, account settings, and delivery commitments used by the
 * job intake. A dry run captures its proposed job without using audit, queue,
 * or database write functions. */
export async function prepareWorkOrders(
	ctx: ServerContext,
	orders: WorkOrder[],
	seed: string,
	aisaSelection: AisaSelection,
	allowedRegions: ReadonlySet<string>,
	testBatch = false,
) {
	const ids = [...new Set(orders.map((order) => order.templateId))];
	const [templates, validationOptions, flags] = await Promise.all([
		ctx.prisma.preset.findMany({
			where: { id: { in: ids }, kind: "FULL_PLAN" },
			select: { id: true, body: true, name: true, revision: true },
		}),
		submitterValidationOptions(ctx.prisma, ctx.credentials),
		readFeatureFlags(ctx.prisma),
	]);
	const templatesById = new Map(
		templates.map((template) => [template.id, template]),
	);
	// Rows from one template share a tenant-scoped snapshot for this preview
	// only. A submit prepares its row again with a fresh credential read.
	const azureByTemplate = new Map<string, ReadonlyMap<string, string>>();
	const accounts = new Map<
		string,
		ReturnType<ServerContext["bitmovinAccounts"]["get"]>
	>();
	function accountFor(id: string) {
		const existing = accounts.get(id);
		if (existing) return existing;
		const load = ctx.bitmovinAccounts.get(id);
		accounts.set(id, load);
		return load;
	}

	async function prepare(
		order: WorkOrder,
		template: WorkOrderTemplate | undefined,
	): Promise<PreparedOrder> {
		const row: WorkOrderPreviewRow = {
			...observedOrder(order),
			template: template?.name ?? order.templateId,
			priority: order.priority ?? null,
			aisa: selectWorkOrderAisa(aisaSelection, order.aisa),
			regions: [],
			errors: [],
			warnings: [],
		};
		if (!template) {
			row.errors.push("TEMPLATE_NOT_FOUND");
			return { order, row };
		}
		const built = instantiateWorkOrder(order, template, seed, aisaSelection);
		if (!built.ok) {
			row.errors.push(...built.reasons);
			return { order, row };
		}
		let resolved = built.plan;
		if (needsAzureAccountCheck(resolved)) {
			let names = azureByTemplate.get(template.id);
			if (!names) {
				names = await watchAzureOutputAccounts(ctx.prisma, resolved);
				azureByTemplate.set(template.id, names);
			}
			const pinned = bindAzureOutputAccounts(resolved, names);
			if (!pinned) {
				row.errors.push("AZURE_OUTPUT_ACCOUNT_CHANGED");
				return { order, row };
			}
			resolved = pinned;
		}
		const accountId = resolved.bitmovin.accountId;
		const account = accountId ? await accountFor(accountId) : null;
		const configured = account
			? applyAccountDefaultsToPlan(resolved, account.defaults)
			: resolved;
		// Preserve the checked settings across delegation, including an empty
		// fallback list if another request changes the account defaults.
		const configuredPlan: EncodingPlan = {
			...configured,
			bitmovin: {
				...configured.bitmovin,
				...(testBatch
					? {
							labels: [
								...new Set([...(configured.bitmovin.labels ?? []), "test"]),
							],
						}
					: {}),
				fallbackCloudRegions: configured.bitmovin.fallbackCloudRegions ?? [],
				prewarmedEncoderPoolIds:
					configured.bitmovin.prewarmedEncoderPoolIds ?? [],
				schedulingPriority: configured.bitmovin.schedulingPriority ?? 50,
			},
		};
		const { plan, access } = bindWorkOrderAccess(configuredPlan);
		row.outputAccess = access;
		row.testLabel = plan.bitmovin.labels?.includes("test");
		const policy = observeWorkOrderPolicy(plan);
		const estimate = estimateWorkOrder(order, plan);
		row.regions = policy.regions;
		row.errors.push(...workOrderPolicyProblems(policy, allowedRegions));
		row.priority = plan.bitmovin.schedulingPriority ?? null;
		row.outputPrefix = built.outputPrefix;
		row.destinations = plan.outputs.map((output) => output.kind);
		row.estimate = estimate;
		if (row.errors.length > 0) return { order, row };

		const result = await submitEncodingJob(plan, {
			localGpuEnabled: isLocalGpuEnabled(),
			validationOptions,
			internalHevcV2AccountId: process.env.BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID,
			qcVmafEnabled: async () => flags.qcVmaf,
			cloudVmafProfileAvailable: async (profileId) =>
				(
					await listVmafCloudProfiles(
						ctx.prisma,
						process.env.VMAF_COMPUTE_PROFILES,
					)
				).some((profile) => profile.id === profileId),
			loadDeliveryPreset: (id) =>
				findOrganizationDeliveryPreset(
					ctx.prisma,
					ctx.tenant?.organizationId,
					id,
				),
			loadAccountDefaults: accountFor,
			recordEgress: async () => {},
			createJob: async ({ totalSteps, stepLog }) => {
				const compiled = compiledWorkOrderAccess(
					access,
					stepLog,
					process.env.BITOVP_WORK_ORDER_REQUIRE_PRIVATE_ACL === "1",
				);
				row.outputAccess = compiled.outputs;
				if (compiled.blocked) row.errors.push("OUTPUT_ACL_UNRESOLVED");
				row.operationCount = totalSteps;
				return { id: order.id };
			},
			enqueue: async () => {},
			markEnqueueFailed: async () => {},
		});
		if (!result.ok) {
			row.errors.push(result.code);
			row.errors.push(
				...(result.issues
					?.filter(({ level }) => level === "error")
					.map(({ code }) => code) ?? []),
			);
			return { order, row };
		}
		if (row.errors.length) return { order, row };
		row.warnings = [...new Set(result.issues.map(({ code }) => code))];
		const launchBody = {
			plan: result.plan,
			presetId: template.id,
			presetRevision: template.revision,
		};
		row.launchDigest = workOrderDigest(launchBody);
		return {
			order,
			row,
			bundleInput: {
				plan: result.plan,
				outputPrefix: built.outputPrefix,
				estimate,
			},
			launchBody,
		};
	}

	const prepared: PreparedOrder[] = [];
	for (const order of orders) {
		prepared.push(await prepare(order, templatesById.get(order.templateId)));
	}
	return { prepared, validationOptions };
}

export function workOrderPreview(
	{
		prepared,
		validationOptions,
	}: Awaited<ReturnType<typeof prepareWorkOrders>>,
	pricing: WorkOrderPricing,
	regionAllowlistActive: boolean,
): WorkOrderPreview {
	const candidates = prepared.flatMap(({ order, bundleInput }) =>
		bundleInput ? [{ order, ...bundleInput }] : [],
	);
	const bundles = proposeWorkOrderBundles(candidates)
		.filter(
			({ proposedPlan }) =>
				!planHasErrors(validatePlan(proposedPlan, validationOptions)),
		)
		.map(({ orderIds, savedBaseMilliMinutes }) => ({
			orderIds,
			savedBaseMilliMinutes,
		}));
	return {
		rows: prepared.map(({ row }) => row),
		bundles,
		regionAllowlistActive,
		monthlyAisa: estimateWorkOrderScenarios(
			prepared.map(({ order }) => order),
			pricing,
		),
	};
}
