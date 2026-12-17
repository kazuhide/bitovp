import {
	importWorkOrders,
	MAX_WORK_ORDER_BYTES,
	WorkOrderImportError,
	workOrderMappingSchema,
} from "@bitovp/core/work-order";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
	POST as createJob,
	GET as lookupJob,
} from "@/app/api/encoding-jobs/route";
import {
	WORK_ORDER_PREVIEW_CHANGED,
	WORK_ORDER_RECEIPT_PENDING,
} from "@/app/vod/intake/contract";
import { roleAtLeast } from "@/lib/auth/roles";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_REQUEST_NOT_FOUND,
	CREATE_SESSION_HEADER,
} from "@/lib/creation-submission-contract";
import { getServerContext } from "@/lib/server/context";
import { changedCreationSession } from "@/lib/server/create-request";
import {
	jsonError,
	localGpuDisabledResponse,
	routeError,
	validationError,
} from "@/lib/server/http";
import {
	confirmWorkOrderEnqueue,
	registerWorkOrderBatch,
	workOrderRequestKey,
	workOrderScope,
	workOrderSeal,
} from "@/lib/server/work-order-batch";
import {
	allowedWorkOrderRegions,
	prepareWorkOrders,
	workOrderPreview,
} from "@/lib/server/work-order-preflight";

const inputSchema = z.strictObject({
	format: z.enum(["JSON", "XML"]),
	document: z.string().min(1).max(MAX_WORK_ORDER_BYTES),
	mapping: workOrderMappingSchema.optional(),
	defaultTemplateId: z.uuid().optional(),
	seed: z.string().regex(/^[a-f0-9]{32}$/u),
	testBatch: z.literal(true).optional(),
	aisaSelection: z.enum(["OFF", "FLAGGED", "ALL"]),
});
const previewSchema = inputSchema.extend({
	managedBatch: z.literal(true).optional(),
	confirmedEnqueues: z.array(z.uuid()).max(40).optional(),
	pricing: z.strictObject({
		contractUsdPerBillableMinute: z.number().nonnegative().max(100).optional(),
		monthlyRepeats: z.number().int().min(1).max(1_000_000),
		aisaBilling: z.enum(["CONTRACT", "PAYG"]),
		paygAisaAllowanceMinutes: z.number().nonnegative().max(600),
	}),
	submit: z
		.strictObject({
			id: z.string().min(1).max(80),
			digest: z.string().regex(/^[a-f0-9]{64}$/u),
		})
		.optional(),
});

const openSchema = inputSchema.extend({ operation: z.literal("OPEN_BATCH") });

// JSON escape sequences can occupy six wire bytes per decoded character.
const MAX_BODY_BYTES = 6 * MAX_WORK_ORDER_BYTES + 64 * 1024;

async function boundedJson(req: Request): Promise<unknown> {
	const reader = req.body?.getReader();
	if (!reader) return null;
	const parts: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			length += value.byteLength;
			if (length > MAX_BODY_BYTES) {
				await reader.cancel();
				throw new WorkOrderImportError("DOCUMENT_TOO_LARGE");
			}
			parts.push(value);
		}
		const bytes = new Uint8Array(length);
		let offset = 0;
		for (const part of parts) {
			bytes.set(part, offset);
			offset += part.byteLength;
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch (error) {
		if (error instanceof WorkOrderImportError) throw error;
		return null;
	} finally {
		reader.releaseLock();
	}
}

function jobRequest(req: Request, data?: object, digest?: string) {
	const headers = new Headers(req.headers);
	headers.delete("content-length");
	headers.delete(CREATE_REQUEST_DIGEST_HEADER);
	if (digest) headers.set(CREATE_REQUEST_DIGEST_HEADER, digest);
	headers.set("content-type", "application/json");
	return new Request(new URL("/api/encoding-jobs", req.url), {
		headers,
		method: data ? "POST" : "GET",
		body: data ? JSON.stringify(data) : undefined,
	});
}

export async function POST(req: Request) {
	try {
		const ctx = await getServerContext();
		if (
			!ctx.tenant ||
			ctx.tenant.isImpersonating ||
			!roleAtLeast(ctx.tenant.role, "OPERATOR")
		)
			return jsonError(403, "An organization operator is required");
		const requestBody = await boundedJson(req);
		if (
			requestBody &&
			typeof requestBody === "object" &&
			"operation" in requestBody
		) {
			const checked = openSchema.safeParse(requestBody);
			if (!checked.success) return validationError(checked.error);
			const changed = changedCreationSession(req, ctx.tenant);
			if (changed) return changed;
			if (!req.headers.has(CREATE_SESSION_HEADER))
				return jsonError(400, "A creation session is required");
			const input = checked.data;
			const orders = importWorkOrders(input);
			const batch = await registerWorkOrderBatch(
				ctx.prisma,
				workOrderScope(ctx.tenant, input),
				input.seed,
				orders,
			);
			return batch
				? NextResponse.json(batch, {
						headers: { "cache-control": "private, no-store" },
					})
				: jsonError(409, "Batch identity conflict", {
						code: WORK_ORDER_RECEIPT_PENDING,
					});
		}
		const payload = previewSchema.safeParse(requestBody);
		if (!payload.success) return validationError(payload.error);
		const input = payload.data;
		const { submit } = input;
		// A tab loaded before server batches existed still sends a creation
		// session and a deterministic row key. Bind it to the same ledger.
		const browserBatch = req.headers.has(CREATE_SESSION_HEADER);
		if (submit || browserBatch) {
			const changed = changedCreationSession(req, ctx.tenant);
			if (changed) return changed;
		}
		if (submit) {
			const key = req.headers.get("Idempotency-Key");
			if (!key || !/^[a-zA-Z0-9._:-]{1,200}$/u.test(key))
				return jsonError(400, "A valid Idempotency-Key is required");
			if (
				(input.managedBatch && !browserBatch) ||
				(browserBatch && key !== workOrderRequestKey(input.seed, submit.id))
			)
				return jsonError(400, "Invalid batch row key");
			if (browserBatch) {
				if (!input.managedBatch) {
					const orders = importWorkOrders(input);
					if (!orders.some(({ id }) => id === submit.id))
						return jsonError(400, "Unknown work order");
					const registered = await registerWorkOrderBatch(
						ctx.prisma,
						workOrderScope(ctx.tenant, input),
						input.seed,
						orders,
					);
					if (registered?.seed !== input.seed)
						return jsonError(409, "Refresh the registered work order batch", {
							code: WORK_ORDER_RECEIPT_PENDING,
						});
				}
				const existing = await lookupJob(
					jobRequest(req, undefined, submit.digest),
				);
				const details =
					existing.status === 404 ? await existing.clone().json() : undefined;
				if (details?.details?.code !== CREATE_REQUEST_NOT_FOUND)
					return existing;
			}
		}
		const orders = importWorkOrders(input);
		const selected = submit
			? orders.filter(({ id }) => submit.id === id)
			: orders;
		if (selected.length === 0) return jsonError(400, "Unknown work order");
		const regions = allowedWorkOrderRegions(
			process.env.BITOVP_WORK_ORDER_ALLOWED_REGIONS,
		);
		const result = await prepareWorkOrders(
			ctx,
			selected,
			input.seed,
			input.aisaSelection,
			regions,
			input.testBatch,
		);
		if (submit) {
			const prepared = result.prepared[0];
			if (prepared?.row.errors.includes("LOCAL_GPU_DISABLED"))
				return localGpuDisabledResponse();
			if (prepared?.row.launchDigest !== submit.digest || !prepared.launchBody)
				return jsonError(
					409,
					"Refresh the work order preview before submitting",
					{
						code: WORK_ORDER_PREVIEW_CHANGED,
						errors: prepared?.row.errors ?? [],
					},
				);
			const forwarded = jobRequest(req, prepared.launchBody);
			if (!browserBatch) return createJob(forwarded);
			const scope = workOrderScope(ctx.tenant, input);
			const key = workOrderRequestKey(input.seed, submit.id);
			const response = await createJob.fromWorkOrder(forwarded, {
				organizationId: ctx.tenant.organizationId,
				actor: ctx.tenant.actor,
				requestKey: key,
				requestSha256: submit.digest,
				seal: workOrderSeal(
					scope,
					input.seed,
					key,
					submit.digest,
					orders,
					input.managedBatch ? input.confirmedEnqueues : undefined,
				),
			});
			// Only the ordinary VOD route's fresh 201 follows a successful
			// queue.add. A unique-key race can still return a 200 replay here.
			if (!input.managedBatch || response.status !== 201) return response;
			const job = await response.json();
			const enqueueConfirmed = await confirmWorkOrderEnqueue(
				ctx.prisma,
				scope,
				input.seed,
				key,
				submit.digest,
				job.id,
			).catch(() => false);
			return NextResponse.json(
				{ ...job, enqueueConfirmed },
				{ status: 201, headers: { "cache-control": "private, no-store" } },
			);
		}
		return NextResponse.json(
			workOrderPreview(result, input.pricing, regions.size > 0),
			{
				headers: { "cache-control": "private, no-store" },
			},
		);
	} catch (error) {
		if (error instanceof WorkOrderImportError)
			return jsonError(
				error.code === "DOCUMENT_TOO_LARGE" ? 413 : 422,
				"Work order import failed",
				{
					code: error.code,
					row: error.row,
					field: error.field,
					duplicate: error.duplicate,
					orderCount: error.orderCount,
				},
			);
		return routeError(error);
	}
}
