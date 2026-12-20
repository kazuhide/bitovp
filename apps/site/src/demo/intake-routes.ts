import {
	compilePlan,
	type EncodingPlan,
	planLocalGpuDisabledIssue,
	templateSourceSites,
	validatePlan,
} from "@bitovp/core";
import {
	bindWorkOrderAccess,
	estimateWorkOrder,
	estimateWorkOrderScenarios,
	importWorkOrders,
	instantiateWorkOrder,
	observeWorkOrderPolicy,
	proposeWorkOrderBundles,
	selectWorkOrderAisa,
	type WorkOrder,
	WorkOrderImportError,
	workOrderMappingSchema,
	workOrderPolicyProblems,
} from "@bitovp/core/work-order";
import { z } from "zod";
import {
	WORK_ORDER_ENDPOINT,
	WORK_ORDER_PREVIEW_CHANGED,
	WORK_ORDER_RECEIPT_PENDING,
	type WorkOrderPreview,
	type WorkOrderPreviewRow,
} from "@/app/vod/intake/contract";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_REQUEST_NOT_FOUND,
} from "@/lib/creation-submission-contract";
import { creationIntentDigest } from "@/lib/creation-submission-digest";
import { DEMO_ACCOUNT_ID, type DemoRecord } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";
import { vodRequestsQc } from "./vmaf-routes";
import {
	demoPlanStorageAvailable,
	demoSample,
	isDemoStorage,
} from "./vod-input-samples";

type Options = DemoRouteOptions & {
	templates: DemoRecord[];
	createVod: (plan: EncodingPlan, key: string) => string;
	vodStatus: (id: string) => string | undefined;
	containsSecret: (data: unknown) => boolean;
};

const base = z.strictObject({
	format: z.enum(["JSON", "XML"]),
	document: z.string().min(1),
	defaultTemplateId: z.uuid().optional(),
	mapping: workOrderMappingSchema.optional(),
	aisaSelection: z.enum(["OFF", "FLAGGED", "ALL"]),
	testBatch: z.literal(true).optional(),
});
const seed = z.string().regex(/^[a-f0-9]{32}$/);
const operation = base.extend({ seed, operation: z.literal("OPEN_BATCH") });
const preview = base.extend({
	seed,
	managedBatch: z.literal(true).optional(),
	confirmedEnqueues: z.array(z.uuid()).max(5).optional(),
	submit: z
		.strictObject({
			id: z.string().min(1).max(80),
			digest: z.string().regex(/^[a-f0-9]{64}$/),
		})
		.optional(),
	pricing: z.strictObject({
		monthlyRepeats: z.number().int().min(1).max(1_000_000),
		aisaBilling: z.enum(["CONTRACT", "PAYG"]),
		paygAisaAllowanceMinutes: z.number().min(0).max(600),
		contractUsdPerBillableMinute: z.number().min(0).max(100).optional(),
	}),
});
type RequestData = z.infer<typeof preview>;
type Receipt = { requestSha256: string; resourceId: string };
type Batch = { scope: string; seed: string; rows: Record<string, Receipt> };

function samplePlan(plan: EncodingPlan) {
	return (
		plan.outputs.every(
			(output) => "bucket" in output && isDemoStorage(output),
		) &&
		templateSourceSites(plan).every((site) => {
			const input = plan.inputs.find((item) => item.key === site.inputKey);
			return (
				input &&
				"bucket" in input &&
				demoSample({ ...input, objectKey: site.currentPath })?.kind === "VIDEO"
			);
		})
	);
}

// Use the same import, template binding, policy checks, compilation and pricing
// as intake, with the fixed catalog in place of account and storage lookups.
async function prepare(
	order: WorkOrder,
	input: RequestData,
	{ templates, runtime, containsSecret }: Options,
) {
	const template = templates.find(
		(t) => t.id === order.templateId && t.kind === "FULL_PLAN",
	);
	const row: WorkOrderPreviewRow = {
		id: order.id,
		name: order.name,
		template: String(template?.name ?? order.templateId),
		priority: order.priority ?? null,
		aisa: selectWorkOrderAisa(input.aisaSelection, order.aisa),
		regions: [],
		errors: [],
		warnings: [],
		durationSeconds:
			order.durationMs === undefined ? undefined : order.durationMs / 1000,
		inputCodec: order.inputCodec,
		inputBitrateMbps: order.inputBitrateMbps,
	};
	function exclude(...reasons: string[]) {
		row.errors.push(...reasons);
		return { row, candidate: undefined };
	}
	if (!template) return exclude("TEMPLATE_NOT_FOUND");
	const revision = Number(template.revision);
	const built = instantiateWorkOrder(
		order,
		{ id: order.templateId, revision, name: row.template, body: template.body },
		input.seed,
		input.aisaSelection,
	);
	if (!built.ok) return exclude(...built.reasons);
	const { plan, access } = bindWorkOrderAccess(built.plan);
	if (plan.bitmovin.accountId !== DEMO_ACCOUNT_ID)
		return exclude("ACCOUNT_MISSING");
	if (
		!demoPlanStorageAvailable(runtime, plan) ||
		!samplePlan(plan) ||
		containsSecret(plan)
	)
		return exclude("DEMO_SAMPLE_REQUIRED");
	if (input.testBatch)
		plan.bitmovin.labels = [
			...new Set([...(plan.bitmovin.labels ?? []), "test"]),
		];
	const policy = observeWorkOrderPolicy(plan);
	const estimate = estimateWorkOrder(order, plan);
	row.outputAccess = access;
	row.testLabel = plan.bitmovin.labels?.includes("test");
	row.regions = policy.regions;
	row.priority = plan.bitmovin.schedulingPriority ?? 50;
	row.destinations = plan.outputs.map((item) => item.kind);
	row.outputPrefix = built.outputPrefix;
	row.estimate = estimate;
	row.errors.push(...workOrderPolicyProblems(policy, new Set()));
	if (planLocalGpuDisabledIssue(plan, runtime.gpu()))
		row.errors.push("LOCAL_GPU_DISABLED");
	if (!runtime.qcVmaf() && vodRequestsQc(plan)) row.errors.push("QC_DISABLED");
	for (const issue of validatePlan(plan)) {
		(issue.level === "error" ? row.errors : row.warnings).push(issue.code);
	}
	if (row.errors.length) return { row, candidate: undefined };
	row.operationCount = compilePlan(plan).length;
	row.launchDigest = await creationIntentDigest({
		plan,
		presetId: order.templateId,
		presetRevision: revision,
	});
	return {
		row,
		candidate: {
			order,
			plan,
			outputPrefix: built.outputPrefix,
			estimate,
			revision,
		},
	};
}

export function createDemoIntakeRoutes(options: Options) {
	const { runtime, json, readBody, vodStatus, createVod } = options;
	const fail = (code: string, status = 400, details: object = {}) =>
		json({ error: code, details: { ...details, code } }, status);
	const batches = () => runtime.read<Batch[]>("workOrderReceipts", []);
	function replay(receipt: Receipt, digest: string | null) {
		if (receipt.requestSha256 !== digest)
			return fail(WORK_ORDER_PREVIEW_CHANGED, 409);
		const status = vodStatus(receipt.resourceId);
		return status
			? json({ id: receipt.resourceId, status, replayed: true })
			: fail("CREATE_REQUEST_GONE", 410);
	}
	return {
		reset() {
			/* The transport resets the tab's runtime. */
		},
		async route(request: Request, url: URL) {
			const key = request.headers.get("Idempotency-Key");
			const digest = request.headers.get(CREATE_REQUEST_DIGEST_HEADER);
			if (
				url.pathname === "/api/encoding-jobs" &&
				request.method === "GET" &&
				key &&
				digest &&
				/^[a-f0-9]{64}$/.test(key)
			) {
				const receipt = batches().find((item) => item.rows[key])?.rows[key];
				return receipt
					? replay(receipt, digest)
					: fail(CREATE_REQUEST_NOT_FOUND, 404);
			}
			if (url.pathname !== WORK_ORDER_ENDPOINT || request.method !== "POST")
				return;
			const payload = z
				.union([operation, preview])
				.safeParse(await readBody(request));
			if (!payload.success) return fail("INVALID_FIELD");
			const input = payload.data;
			let orders: WorkOrder[];
			try {
				orders = importWorkOrders(input);
			} catch (cause) {
				if (cause instanceof WorkOrderImportError)
					return fail(cause.code, 400, cause);
				throw cause;
			}
			if (orders.length > 5)
				return fail("ORDER_COUNT", 400, { orderCount: orders.length });
			const scope = await creationIntentDigest(base.strip().parse(input));
			if ("operation" in input) {
				const all = batches();
				let batch = all.find((b) => b.scope === scope);
				if (!batch) {
					if (all.some((b) => b.seed === input.seed))
						return fail(WORK_ORDER_RECEIPT_PENDING, 409);
					batch = { scope, seed: input.seed, rows: {} };
					// Evict only empty previews. A previously queued row must never
					// silently become a new submission after opening another batch.
					const empty = all
						.filter((b) => !Object.keys(b.rows).length)
						.slice(0, 19);
					runtime.write("workOrderReceipts", [
						batch,
						...all.filter((b) => Object.keys(b.rows).length),
						...empty,
					]);
				}
				return json({ seed: batch.seed, rows: batch.rows });
			}
			const submit = input.submit;
			if (!submit) {
				const prepared = await Promise.all(
					orders.map((order) => prepare(order, input, options)),
				);
				const candidates = prepared.flatMap((item) =>
					item.candidate ? [item.candidate] : [],
				);
				return json({
					rows: prepared.map((item) => item.row),
					regionAllowlistActive: false,
					bundles: proposeWorkOrderBundles(candidates)
						.filter(
							({ proposedPlan }) =>
								!validatePlan(proposedPlan).some(
									(issue) => issue.level === "error",
								),
						)
						.map(({ orderIds, savedBaseMilliMinutes }) => ({
							orderIds,
							savedBaseMilliMinutes,
						})),
					monthlyAisa: estimateWorkOrderScenarios(orders, input.pricing),
				} satisfies WorkOrderPreview);
			}
			const order = orders.find((item) => item.id === submit.id);
			if (
				!order ||
				!input.managedBatch ||
				key !==
					(await creationIntentDigest({ seed: input.seed, id: submit.id }))
			)
				return fail("INVALID_FIELD");
			const { row, candidate } = await prepare(order, input, options);
			// Re-read after the asynchronous digest, then create and bind the row
			// synchronously. Only opaque receipts, never documents, go in this log.
			const all = batches();
			const batch = all.find((b) => b.scope === scope && b.seed === input.seed);
			if (!batch) return fail(WORK_ORDER_RECEIPT_PENDING, 409);
			const prior = batch.rows[key];
			if (prior) return replay(prior, submit.digest);
			if (
				!candidate ||
				row.launchDigest !== submit.digest ||
				!options.templates.some(
					(t) =>
						t.id === order.templateId &&
						t.kind === "FULL_PLAN" &&
						t.revision === candidate.revision,
				)
			)
				return fail(WORK_ORDER_PREVIEW_CHANGED, 409);
			// After a reload, an old QUEUED status alone cannot confirm that an
			// enqueue succeeded. Match the installed client's sibling hold.
			for (const { resourceId } of Object.values(batch.rows)) {
				const status = vodStatus(resourceId);
				if (
					status === "QUEUED" &&
					input.confirmedEnqueues?.includes(resourceId)
				)
					continue;
				if (
					status !== "RUNNING" &&
					status !== "AWAITING_QC" &&
					status !== "FINISHED"
				)
					return fail(WORK_ORDER_RECEIPT_PENDING, 409);
			}
			const id = createVod(candidate.plan, key);
			batch.rows[key] = { requestSha256: submit.digest, resourceId: id };
			runtime.write("workOrderReceipts", all);
			return json({ id, status: vodStatus(id), enqueueConfirmed: true }, 201);
		},
	};
}
