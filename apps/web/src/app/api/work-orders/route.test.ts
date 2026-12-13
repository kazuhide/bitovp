import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodingPlanSchema } from "@bitovp/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import {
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
	POST: mocks.jobCreate,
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
		$executeRaw: vi.fn(),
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
		context.prisma.$executeRaw.mockResolvedValue(1);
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
