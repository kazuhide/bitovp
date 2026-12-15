import { historicalEncodingPlanSchema } from "@bitovp/core";
import { workOrderFileTargets } from "@bitovp/core/work-order";
import type { ObjectStorageBrowser } from "@bitovp/storage";
import { NextResponse } from "next/server";
import { roleAtLeast } from "@/lib/auth/roles";
import { getServerContext, type ServerContext } from "@/lib/server/context";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { clientKey, createFixedWindowLimiter } from "@/lib/server/rate-limit";
import { browserForCredentialId } from "@/lib/server/storage";

const limiter = createFixedWindowLimiter({
	scope: "work-order-output-access",
	limit: 10,
	windowMs: 60_000,
});
type Target = ReturnType<typeof workOrderFileTargets>[number];

async function inspect(
	ctx: ServerContext,
	{ output, files, unresolved }: Target,
	createdAt: Date,
	budget: { remaining: number; signal: AbortSignal },
) {
	const result = {
		key: output.key,
		kind: output.kind,
		files: files.length + unresolved,
		ownerOnly: 0,
		publicRead: 0,
		other: 0,
		unknown: files.length + unresolved,
	};
	if (
		!files.length ||
		budget.signal.aborted ||
		budget.remaining <= 0 ||
		(output.kind !== "S3" &&
			output.kind !== "GENERIC_S3" &&
			output.kind !== "GCS")
	)
		return result;
	let browser: ObjectStorageBrowser | null = null;
	try {
		const credential = await ctx.credentials.get(output.credentialId);
		if (
			!credential ||
			credential.organizationId !== ctx.tenant?.organizationId ||
			credential.updatedAt > createdAt
		)
			return result;
		const providers =
			output.kind === "S3"
				? ["AWS_S3"]
				: output.kind === "GCS"
					? ["GCS_HMAC"]
					: ["AKAMAI_OBJECT_STORAGE", "OCI_OBJECT_STORAGE", "GENERIC_S3"];
		if (!providers.includes(credential.provider)) return result;
		browser = await browserForCredentialId(
			ctx,
			output.credentialId,
			undefined,
			{ expectedCredential: credential, readTimeoutMs: 2500 },
		);
		if (!browser?.readObjectAcl) return result;
		for (const key of files) {
			if (budget.signal.aborted || budget.remaining <= 0) break;
			budget.remaining--;
			const state = await browser
				.readObjectAcl({ bucket: output.bucket, key, signal: budget.signal })
				.catch(() => "UNKNOWN" as const);
			switch (state) {
				case "PUBLIC_READ":
					result.publicRead++;
					break;
				case "OWNER_ONLY":
					result.ownerOnly++;
					break;
				case "OTHER_GRANTS":
					result.other++;
					break;
				default:
					continue;
			}
			result.unknown--;
		}
	} catch {
		// A missing or rotated connection is not evidence about any ACL.
	} finally {
		browser?.dispose?.();
	}
	return result;
}

export type OutputAccessResult = {
	checkedAt: string;
	outputs: Awaited<ReturnType<typeof inspect>>[];
};

/** Only fixed file targets from the saved job. No bucket/path in the request,
 * no object data, grant identities or provider diagnostics in the response. */
export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	try {
		const ctx = await getServerContext();
		if (
			!ctx.tenant ||
			ctx.tenant.isImpersonating ||
			!roleAtLeast(ctx.tenant.role, "OPERATOR")
		)
			return jsonError(403, "Operator required");
		const refusal = await limiter.refusal(clientKey(req));
		if (refusal) return refusal;
		const job = await ctx.prisma.encodingJob.findFirst({
			where: {
				id,
				organizationId: ctx.tenant.organizationId,
				status: "FINISHED",
				fileQcPublicationPhase: null,
			},
			select: { plan: true, createdAt: true },
		});
		if (!job) return jsonError(404, "Completed job unavailable");
		const parsed = historicalEncodingPlanSchema.safeParse(job.plan);
		const targets = parsed.success ? workOrderFileTargets(parsed.data) : [];
		if (!targets.length) return jsonError(404, "No work order outputs");
		const budget = {
			remaining: 24,
			signal: AbortSignal.any([req.signal, AbortSignal.timeout(8000)]),
		};
		const outputs = [];
		for (const target of targets)
			outputs.push(await inspect(ctx, target, job.createdAt, budget));
		return NextResponse.json(
			{
				checkedAt: new Date().toISOString(),
				outputs,
			} satisfies OutputAccessResult,
			{ headers: { "cache-control": "private, no-store" } },
		);
	} catch (e) {
		return routeError(e);
	}
}
