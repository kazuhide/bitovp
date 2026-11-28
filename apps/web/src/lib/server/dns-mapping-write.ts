import "server-only";
import type { AppTransactionClient } from "@bitovp/db";
import type { NextResponse } from "next/server";
import { roleAtLeast } from "@/lib/auth/roles";
import { type RouteAuditEntry, writeAuditLog } from "./audit";
import type { ServerContext } from "./context";
import { jsonError } from "./http";

const WRITE_DEADLINE_MS = 15_000;
const TRANSACTION_TIMEOUT_MS = 20_000;

export function canWriteDnsMappings(ctx: ServerContext) {
	return (
		ctx.tenant &&
		!ctx.tenant.isImpersonating &&
		roleAtLeast(ctx.tenant.role, "OPERATOR")
	);
}

export function dnsMappingWriteBudget(req: Request) {
	const deadline = performance.now() + WRITE_DEADLINE_MS;
	const elapsed = new AbortController();
	const timeout = AbortSignal.timeout(WRITE_DEADLINE_MS);
	const signal = AbortSignal.any([req.signal, timeout, elapsed.signal]);
	let dispatched = false;
	const check = () => {
		// An event-loop pause can delay the timer callback past the deadline.
		if (performance.now() >= deadline) elapsed.abort();
		signal.throwIfAborted();
	};
	return {
		signal,
		check,
		beforeFetch(method?: string) {
			check();
			if (method === "POST" || method === "DELETE") dispatched = true;
		},
		dispatched: () => dispatched,
	};
}

type WriteBudget = ReturnType<typeof dnsMappingWriteBudget>;
type DeferAudit = (entry: RouteAuditEntry) => void;

export function uncertainDnsMappingWrite(req: Request) {
	const operation = req.method === "DELETE" ? "removal" : "creation";
	return jsonError(
		502,
		"The DNS mapping " +
			operation +
			" could not be confirmed. Refresh the mappings before another attempt.",
	);
}

export async function withDnsMappingWrite(
	ctx: ServerContext,
	req: Request,
	encodingId: string,
	budget: WriteBudget,
	write: (
		tx: AppTransactionClient,
		deferAudit: DeferAudit,
	) => Promise<NextResponse>,
	onUncertainDispatch?: () => NextResponse,
): Promise<NextResponse> {
	const audit: RouteAuditEntry[] = [];
	try {
		budget.check();
		return await ctx.prisma.$transaction(
			async (tx) => {
				budget.check();
				// The same provider encoding can be addressed through multiple
				// BitOVP accounts. Every DNS writer uses this physical encoding key.
				const key = `bitovp:dns-mapping-write:${encodingId.toLowerCase()}`;
				const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
					SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS acquired`;
				budget.check();
				if (!lock?.acquired)
					return jsonError(
						409,
						"DNS mappings for this Live encoding are changing. Refresh before trying again.",
					);
				const response = await write(tx, (entry) => {
					audit.push(entry);
				});
				budget.check();
				return response;
			},
			{ timeout: TRANSACTION_TIMEOUT_MS },
		);
	} catch (error) {
		if (budget.dispatched())
			return onUncertainDispatch?.() ?? uncertainDnsMappingWrite(req);
		if (req.signal.aborted) return jsonError(499, "Request was cancelled.");
		if (
			budget.signal.aborted ||
			(error instanceof Error && "code" in error && error.code === "P2028")
		)
			return jsonError(504, "The DNS mapping operation timed out.");
		throw error;
	} finally {
		// Audit through the normal tenant client after releasing the write lock.
		for (const entry of audit) await writeAuditLog(ctx, entry, req);
	}
}
