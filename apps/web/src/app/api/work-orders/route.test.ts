import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodingPlanSchema } from "@bitovp/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import {
	type WorkOrderAdmission,
	workOrderRequestKey,
	workOrderScope,
} from "@/lib/server/work-order-batch";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
	getServerContext: vi.fn(),
	findTemplates: vi.fn(),
	getAccount: vi.fn(),
	submitOptions: vi.fn(async () => ({})),
	jobLookup: vi.fn(),
	jobCreate: vi.fn(),
}));
vi.mock("@/lib/server/context", () => ({
	getServerContext: mocks.getServerContext,
}));
vi.mock("@/lib/server/plan-validation", () => ({
	submitterValidationOptions: mocks.submitOptions,
}));
vi.mock("@/lib/server/feature-flags", () => ({
	readFeatureFlags: async () => ({ qcVmaf: false }),
}));
vi.mock("@bitovp/db", () => ({
	findOrganizationDeliveryPreset: async () => null,
	listVmafCloudProfiles: async () => [],
}));
vi.mock("@/app/api/encoding-jobs/route", () => ({
	GET: mocks.jobLookup,
	POST: Object.assign(mocks.jobCreate, {
		fromWorkOrder: async (req: Request, admission: WorkOrderAdmission) => {
			if (!(await context.prisma.$transaction(admission.seal)))
				return Response.json(
					{ details: { code: "WORK_ORDER_RECEIPT_PENDING" } },
					{ status: 409 },
				);
			return mocks.jobCreate(req);
		},
	}),
}));

const templateId = "00000000-0000-4000-8000-000000000101";
const accountId = "00000000-0000-4000-8000-000000000102";
const organizationId = "00000000-0000-4000-8000-000000000103";
const jobId = "00000000-0000-4000-8000-000000000104";
const fixture = encodingPlanSchema.parse(
	JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/plan/__fixtures__/mp4-muxed-av-progressive.plan.json",
			),
			"utf8",
		),
	),
);
const template = {
	id: templateId,
	name: "Progressive file",
	revision: 3,
	body: {
		...fixture,
		bitmovin: { ...fixture.bitmovin, accountId },
		muxings: fixture.muxings.map((muxing) => ({
			...muxing,
			destination: { ...muxing.destination, acl: "PRIVATE" },
		})),
	},
};
const context = {
	tenant: {
		organizationId,
		actor: "session",
		isImpersonating: false,
		role: "OPERATOR",
	},
	prisma: {
		preset: { findMany: mocks.findTemplates },
		workOrderBatch: { createMany: vi.fn(), findFirst: vi.fn() },
		createRequest: { findMany: vi.fn() },
		encodingJob: { findMany: vi.fn() },
		$executeRaw: vi.fn(),
		$transaction: vi.fn(),
		$queryRaw: vi.fn(),
	},
	bitmovinAccounts: { get: mocks.getAccount },
};
const input = {
	format: "XML",
	document:
		"<workOrder><id>wo-1</id><name>Promo</name><source>folder/promo.mov</source><priority>91</priority></workOrder>",
	defaultTemplateId: templateId,
	seed: "4".repeat(32),
	aisaSelection: "FLAGGED",
	pricing: {
		aisaBilling: "CONTRACT",
		monthlyRepeats: 1,
		paygAisaAllowanceMinutes: 0,
	},
};
function post(
	extra = {},
	withReceipt = false,
	key = workOrderRequestKey(input.seed, "wo-1"),
) {
	return POST(
		new Request("http://local.test/api/work-orders", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(withReceipt
					? {
							"Idempotency-Key": key,
							[CREATE_SESSION_HEADER]: JSON.stringify([
								organizationId,
								"main:password",
							]),
						}
					: {}),
			},
			body: JSON.stringify({ ...input, ...extra }),
		}),
	);
}

describe("work order route", () => {
	afterEach(() => vi.unstubAllEnvs());
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("BITOVP_WORK_ORDER_ALLOWED_REGIONS", "AWS_AP_NORTHEAST_1");
		mocks.getServerContext.mockResolvedValue(context);
		context.prisma.workOrderBatch.findFirst.mockResolvedValue({
			seed: input.seed,
			submitted: {},
		});
		context.prisma.createRequest.findMany.mockResolvedValue([]);
		context.prisma.encodingJob.findMany.mockResolvedValue([]);
		context.prisma.$executeRaw.mockResolvedValue(1);
		context.prisma.$transaction.mockImplementation((run) =>
			run(context.prisma),
		);
		context.prisma.$queryRaw.mockResolvedValue([{ submitted: {} }]);
		mocks.findTemplates.mockResolvedValue([template]);
		mocks.getAccount.mockResolvedValue({ defaults: {} });
		mocks.jobLookup.mockImplementation(async () =>
			Response.json(
				{ details: { code: "CREATE_REQUEST_NOT_FOUND" } },
				{ status: 404 },
			),
		);
		mocks.jobCreate.mockImplementation(async () =>
			Response.json({ id: jobId }, { status: 201 }),
		);
	});
	it("CPU-only blocks work order preview and direct submission of saved automatic local QC", async () => {
		vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
		mocks.findTemplates.mockResolvedValue([
			{
				...template,
				body: {
					...template.body,
					qc: {
						vmaf: true,
						execution: { backend: "LOCAL", localMode: "AUTO" },
					},
				},
			},
		]);
		const row = (await (await post()).json()).rows[0];
		expect(row.errors).toContain("LOCAL_GPU_DISABLED");
		expect(row.launchDigest).toBeUndefined();
		const rejected = await post(
			{ submit: { id: "wo-1", digest: "0".repeat(64) } },
			true,
		);
		expect(rejected.status).toBe(409);
		expect(await rejected.json()).toMatchObject({
			details: { code: "LOCAL_GPU_DISABLED" },
		});
		expect(mocks.jobCreate).not.toHaveBeenCalled();
	});
	it("pins omitted ACLs before preview, binds the test label and refuses stale public intent", async () => {
		const body = structuredClone(template.body);
		for (const m of body.muxings) Reflect.deleteProperty(m.destination, "acl");
		mocks.findTemplates.mockResolvedValue([{ ...template, body }]);
		const row = (await (await post({ testBatch: true })).json()).rows[0];
		expect(row.outputAccess).toEqual([
			{ key: "origin", kind: "S3", state: "DEFAULT_PRIVATE" },
		]);
		expect(row.testLabel).toBe(true);
		const submit = { id: "wo-1", digest: row.launchDigest };
		expect((await post({ submit }, true)).status).toBe(409);
		expect((await post({ submit, testBatch: true }, true)).status).toBe(201);
		const wire = await mocks.jobCreate.mock.calls[0]?.[0].json();
		expect(wire.plan.muxings[0].destination.acl).toBe("PRIVATE");
		expect(wire.plan.bitmovin.labels).toContain("test");
		expect(body.muxings[0]?.destination).not.toHaveProperty("acl");
		mocks.findTemplates.mockResolvedValue([
			{ ...template, body: { ...body, muxings: fixture.muxings } },
		]);
		expect((await post({ submit, testBatch: true }, true)).status).toBe(409);
		expect(mocks.jobCreate).toHaveBeenCalledTimes(1);
	});
	it.each([
		0, 41,
	])("reports the actual order count when a custom selector finds %i rows", async (orderCount) => {
		const response = await post({
			format: "JSON",
			mapping: { version: 1, orders: "Batch.Task", fields: { id: "ID" } },
			document: JSON.stringify({
				Batch: {
					Task: Array.from({ length: orderCount }, (_, i) => ({
						ID: String(i),
					})),
				},
			}),
		});
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			details: { code: "ORDER_COUNT", orderCount },
		});
	});
	it("returns both row numbers and the normalized order ID on duplicates", async () => {
		const response = await post({
			format: "JSON",
			document: JSON.stringify(
				[1, 2].map(() => ({ id: "duplicated", source: "clip.mov" })),
			),
		});
		expect(await response.json()).toMatchObject({
			details: {
				code: "DUPLICATE_ORDER",
				row: 2,
				duplicate: { firstRow: 1, id: "duplicated" },
			},
		});
	});
	it("verifies the bound operator on preview before resolving any template", async () => {
		const preview = (organization: string) =>
			POST(
				new Request("http://local.test/api/work-orders", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						[CREATE_SESSION_HEADER]: JSON.stringify([
							organization,
							"main:password",
						]),
					},
					body: JSON.stringify(input),
				}),
			);
		const changed = await preview(accountId);
		expect(changed.status).toBe(409);
		expect(await changed.json()).toMatchObject({
			details: { code: "CREATE_SESSION_CHANGED" },
		});
		expect(mocks.findTemplates).not.toHaveBeenCalled();
		expect((await preview(organizationId)).status).toBe(200);
		expect((await post()).status).toBe(200);
		expect(mocks.jobCreate).not.toHaveBeenCalled();
	});
	it("opens the existing batch only for the authorized session without launching or storing its document", async () => {
		const operation = { operation: "OPEN_BATCH", pricing: undefined };
		const key = workOrderRequestKey(input.seed, "wo-1");
		const requestSha256 = "a".repeat(64);
		const { workOrderBatch, createRequest } = context.prisma;
		workOrderBatch.findFirst.mockResolvedValue({
			seed: input.seed,
			submitted: { [key]: requestSha256 },
		});
		createRequest.findMany.mockResolvedValue([]);
		expect((await post(operation)).status).toBe(409);
		expect((await post({ ...operation, document: "<bad>" }, true)).status).toBe(
			422,
		);
		expect(workOrderBatch.createMany).not.toHaveBeenCalled();
		const opened = await post(operation, true);
		expect(opened.status).toBe(200);
		expect(opened.headers.get("cache-control")).toContain("no-store");
		expect(await opened.json()).toEqual({
			seed: input.seed,
			rows: { [key]: { requestSha256 } },
		});
		expect(workOrderBatch.createMany).toHaveBeenCalledWith({
			data: [
				{
					scopeHash: expect.stringMatching(/^[a-f0-9]{64}$/),
					seed: input.seed,
				},
			],
			skipDuplicates: true,
		});
		expect(mocks.findTemplates).not.toHaveBeenCalled();
		expect(mocks.jobCreate).not.toHaveBeenCalled();
	});

	it("scopes resumed batches to the actor, organization, document and launch options", () => {
		const request = {
			...input,
			format: "XML",
			aisaSelection: "FLAGGED",
		} as const;
		const scope = workOrderScope(context.tenant, request);
		for (const identity of [
			{ ...context.tenant, actor: "user:other" },
			{ ...context.tenant, organizationId: accountId },
		])
			expect(workOrderScope(identity, request)).not.toBe(scope);
		for (const change of [
			{ document: `${request.document} ` },
			{ aisaSelection: "ALL" as const },
			{ defaultTemplateId: jobId },
		])
			expect(
				workOrderScope(context.tenant, { ...request, ...change }),
			).not.toBe(scope);
		const changedProposal = {
			...request,
			seed: "e".repeat(32),
			pricing: { ...request.pricing, monthlyRepeats: 2 },
		};
		expect(workOrderScope(context.tenant, changedProposal)).toBe(scope);
	});

	it("holds a stale preview until another tab's pending launch has reliable delivery evidence", async () => {
		const order = input.document
			.replace("<workOrder>", "<order>")
			.replace("</workOrder>", "</order>");
		const document = `<workOrders>${order}${order.replace("wo-1", "wo-2")}</workOrders>`;
		const { rows } = await (await post({ document })).json();
		const priorKey = workOrderRequestKey(input.seed, "wo-2");
		const requestSha256 = rows[1].launchDigest;
		const launch = {
			document,
			managedBatch: true,
			submit: { id: "wo-1", digest: rows[0].launchDigest },
		};
		const acknowledged = { ...launch, confirmedEnqueues: [jobId] };
		const db = context.prisma;
		db.$queryRaw.mockResolvedValue([
			{ submitted: { [priorKey]: requestSha256 } },
		]);
		expect((await post(launch, true)).status).toBe(409);
		db.createRequest.findMany.mockResolvedValue([
			{ requestKey: priorKey, requestSha256, resourceId: jobId },
		]);
		db.encodingJob.findMany.mockResolvedValue([
			{ id: jobId, status: "QUEUED", queueGeneration: 0 },
		]);
		expect((await post(acknowledged, true)).status).toBe(409);
		db.$queryRaw.mockResolvedValue([
			{ submitted: { [priorKey]: { requestSha256, enqueuedJobId: jobId } } },
		]);
		expect((await post(launch, true)).status).toBe(409);
		expect(mocks.jobCreate).not.toHaveBeenCalled();
		// The same ID belongs to a different enqueue after retry or QC override.
		db.encodingJob.findMany.mockResolvedValueOnce([
			{ id: jobId, status: "QUEUED", queueGeneration: 1 },
		]);
		expect((await post(acknowledged, true)).status).toBe(409);
		expect(mocks.jobCreate).not.toHaveBeenCalled();
		expect((await post(acknowledged, true)).status).toBe(201);
		expect(mocks.jobCreate).toHaveBeenCalledTimes(1);
	});
	it("requires the expected key and a matching persisted row digest before launching", async () => {
		const preview = await (await post()).json();
		const key = workOrderRequestKey(input.seed, "wo-1");
		const submission = {
			managedBatch: true,
			submit: { id: "wo-1", digest: preview.rows[0].launchDigest },
		};
		expect((await post(submission, true, "wrong-key")).status).toBe(400);
		expect(mocks.jobLookup).not.toHaveBeenCalled();
		context.prisma.$executeRaw
			.mockResolvedValueOnce(0)
			.mockResolvedValueOnce(1);
		const rejected = await post(submission, true, key);
		expect(rejected.status).toBe(409);
		expect(await rejected.json()).toMatchObject({
			details: { code: "WORK_ORDER_RECEIPT_PENDING" },
		});
		expect(mocks.jobCreate).not.toHaveBeenCalled();
		expect((await post(submission, true, key)).status).toBe(201);
		expect(mocks.jobCreate).toHaveBeenCalledTimes(1);
	});

	it("confirms only the fresh managed launch after the VOD route completes enqueue", async () => {
		const { rows } = await (await post()).json();
		const submission = {
			managedBatch: true,
			submit: { id: "wo-1", digest: rows[0].launchDigest },
		};
		const queued = { id: jobId, status: "QUEUED" };
		mocks.jobCreate.mockResolvedValueOnce(
			Response.json(queued, { status: 201 }),
		);
		const created = await post(submission, true);
		expect(created.status).toBe(201);
		expect(await created.json()).toEqual({ ...queued, enqueueConfirmed: true });
		expect(context.prisma.$executeRaw).toHaveBeenCalledTimes(2);
		expect(context.prisma.$executeRaw.mock.calls[1]).toContain(queued.id);
		// The row can become visible between lookup and the actual create.
		mocks.jobCreate.mockResolvedValueOnce(
			Response.json({ ...queued, replayed: true }),
		);
		const raced = await post(submission, true);
		expect(raced.status).toBe(200);
		expect(await raced.json()).toEqual({ ...queued, replayed: true });
		mocks.jobLookup.mockResolvedValueOnce(
			Response.json({ ...queued, replayed: true }),
		);
		const recovered = await post(submission, true);
		expect(await recovered.json()).toEqual({ ...queued, replayed: true });
		expect(mocks.jobCreate).toHaveBeenCalledTimes(2);
		expect(context.prisma.$executeRaw).toHaveBeenCalledTimes(3);
	});
	it("keeps the job link without confirming the next paid launch if enqueue evidence could not be retained", async () => {
		const { rows } = await (await post()).json();
		const queued = { id: jobId, status: "QUEUED" };
		context.prisma.$executeRaw
			.mockResolvedValueOnce(1)
			.mockRejectedValueOnce(new Error("unavailable"));
		mocks.jobCreate.mockResolvedValueOnce(
			Response.json(queued, { status: 201 }),
		);
		const response = await post(
			{
				managedBatch: true,
				submit: { id: "wo-1", digest: rows[0].launchDigest },
			},
			true,
		);
		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({
			...queued,
			enqueueConfirmed: false,
		});
		expect(mocks.jobCreate).toHaveBeenCalledTimes(1);
	});
	it("binds a legacy tab before the first launch and refuses another seed for the same operator and input", async () => {
		const { rows } = await (await post()).json();
		const submit = { id: "wo-1", digest: rows[0].launchDigest };
		const { workOrderBatch, $executeRaw } = context.prisma;
		expect((await post({ submit }, true, "legacy-custom-key")).status).toBe(
			400,
		);
		expect(workOrderBatch.createMany).not.toHaveBeenCalled();
		expect((await post({ submit }, true)).status).toBe(201);
		expect(workOrderBatch.createMany).toHaveBeenCalledBefore($executeRaw);
		expect($executeRaw).toHaveBeenCalledBefore(mocks.jobCreate);
		const seed = "e".repeat(32);
		const reopened = await post(
			{ operation: "OPEN_BATCH", pricing: undefined, seed },
			true,
		);
		expect(await reopened.json()).toMatchObject({ seed: input.seed });
		const conflict = await post(
			{ submit, seed },
			true,
			workOrderRequestKey(seed, submit.id),
		);
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toMatchObject({
			details: { code: "WORK_ORDER_RECEIPT_PENDING" },
		});
		expect(mocks.jobCreate).toHaveBeenCalledTimes(1);
		expect($executeRaw).toHaveBeenCalledTimes(1);
	});

	it("previews without writes and submits the identical validated plan through the normal VOD handler", async () => {
		const preview = await post();
		expect(preview.status).toBe(200);
		const { rows } = await preview.json();
		expect(rows[0]).toMatchObject({
			id: "wo-1",
			priority: 91,
			aisa: false,
			errors: [],
			launchDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		expect(JSON.stringify(rows[0])).not.toContain("sample-input-bucket");
		expect(mocks.findTemplates).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { kind: "FULL_PLAN", id: { in: [templateId] } },
			}),
		);
		expect(mocks.jobCreate).not.toHaveBeenCalled();
		const submit = await post(
			{ submit: { id: "wo-1", digest: rows[0].launchDigest } },
			true,
		);
		expect(submit.status).toBe(201);
		const forwarded: Request = mocks.jobCreate.mock.calls[0]?.[0];
		expect(new URL(forwarded.url).pathname).toBe("/api/encoding-jobs");
		expect(forwarded.headers.get("Idempotency-Key")).toBe(
			workOrderRequestKey(input.seed, "wo-1"),
		);
		expect(await forwarded.json()).toMatchObject({
			presetId: templateId,
			presetRevision: 3,
			plan: {
				name: "Promo",
				bitmovin: { schedulingPriority: 91, fallbackCloudRegions: [] },
				ingest: [
					{ inputPath: "folder/promo.mov" },
					{ inputPath: "folder/promo.mov" },
				],
			},
		});
	});

	it("reports template drift before the canonical handler can create a row", async () => {
		const prior = await (await post()).json();
		mocks.findTemplates.mockResolvedValue([
			{ ...template, revision: template.revision + 1 },
		]);
		const stale = await post(
			{
				submit: { id: "wo-1", digest: prior.rows[0].launchDigest },
			},
			true,
		);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			details: { code: "WORK_ORDER_PREVIEW_CHANGED" },
		});
		expect(mocks.jobCreate).not.toHaveBeenCalled();

		const refreshed = await (await post()).json();
		expect(refreshed.rows[0].launchDigest).not.toBe(prior.rows[0].launchDigest);
		const accepted = await post(
			{
				submit: { id: "wo-1", digest: refreshed.rows[0].launchDigest },
			},
			true,
		);
		expect(accepted.status).toBe(201);
		expect(mocks.jobCreate).toHaveBeenCalledTimes(1);
	});

	it("refuses a fallback newly added after preview and exposes public ACL refusal", async () => {
		const { rows } = await (await post()).json();
		mocks.getAccount.mockResolvedValue({
			defaults: { fallbackRegions: ["AWS_US_EAST_1"] },
		});
		const result = await post(
			{ submit: { id: "wo-1", digest: rows[0].launchDigest } },
			true,
		);
		expect(result.status).toBe(409);
		expect(await result.json()).toMatchObject({
			details: { errors: ["REGION_OUTSIDE_ALLOWLIST"] },
		});
		mocks.findTemplates.mockResolvedValue([
			{ ...template, body: { ...template.body, muxings: fixture.muxings } },
		]);
		expect(await (await post()).json()).toMatchObject({
			rows: [{ errors: ["PUBLIC_READ", "REGION_OUTSIDE_ALLOWLIST"] }],
		});
		expect(mocks.jobCreate).not.toHaveBeenCalled();
	});

	it("keeps AISA only on flagged orders when a template supplies its output", async () => {
		mocks.findTemplates.mockResolvedValue([
			{
				...template,
				body: {
					...template.body,
					bitmovin: { ...template.body.bitmovin, encoderVersion: "BETA" },
					aiSceneAnalysis: {
						assetDescription: {
							filename: "asset-description",
							destination: {
								outputKey: "origin",
								path: "analysis/",
								acl: "PRIVATE",
							},
						},
					},
				},
			},
		]);
		const document = input.document.replace(
			"</workOrder>",
			"<aisa>true</aisa></workOrder>",
		);
		const { rows } = await (await post({ document })).json();
		expect(rows[0]).toMatchObject({ aisa: true, errors: [] });
		const result = await post(
			{ document, submit: { id: "wo-1", digest: rows[0].launchDigest } },
			true,
		);
		expect(result.status).toBe(201);
		const forwarded: Request = mocks.jobCreate.mock.calls[0]?.[0];
		expect(await forwarded.json()).toMatchObject({
			plan: {
				aiSceneAnalysis: {
					assetDescription: { filename: "asset-description" },
				},
			},
		});
		const off = await (await post({ document, aisaSelection: "OFF" })).json();
		expect(off.rows[0]).toMatchObject({ aisa: false, errors: [] });
		expect(off.rows[0].launchDigest).not.toBe(rows[0].launchDigest);
	});

	it("recovers a lost response before checking templates and rejects viewing or impersonation", async () => {
		mocks.jobLookup.mockResolvedValueOnce(
			Response.json({ id: jobId, replayed: true }),
		);
		mocks.findTemplates.mockResolvedValue([]);
		const response = await post(
			{ submit: { id: "wo-1", digest: "a".repeat(64) } },
			true,
		);
		expect(await response.json()).toMatchObject({ id: jobId, replayed: true });
		expect(mocks.findTemplates).not.toHaveBeenCalled();
		for (const variant of [{ role: "VIEWER" }, { isImpersonating: true }]) {
			mocks.getServerContext.mockResolvedValue({
				...context,
				tenant: { ...context.tenant, ...variant },
			});
			expect((await post()).status).toBe(403);
		}
		expect(mocks.jobCreate).not.toHaveBeenCalled();
	});
});
