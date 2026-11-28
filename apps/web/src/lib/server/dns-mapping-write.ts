import "server-only";
import { randomUUID } from "node:crypto";
import type { AppTransactionClient } from "@bitovp/db";
import type { NextResponse } from "next/server";
import { roleAtLeast } from "@/lib/auth/roles";
import { type RouteAuditEntry, writeAuditLog } from "./audit";
import type { ServerContext } from "./context";
import { dnsMappingProvider } from "./dns-mapping-provider";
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

export function normalizeDnsMappingAccess<
	T extends { tenantOrgId: string | null },
>(binding: T): T | null {
	if (binding.tenantOrgId === null) return binding;
	const tenantOrgId = binding.tenantOrgId.trim();
	return tenantOrgId ? { ...binding, tenantOrgId } : null;
}

export async function dnsMappingAccess(ctx: ServerContext, id: string) {
	const binding = await ctx.bitmovinAccounts.revealForEncoding(id);
	return binding && normalizeDnsMappingAccess({ ...binding, id });
}

export function dnsMappingWriteBudget(req: Request) {
	const deadline = performance.now() + WRITE_DEADLINE_MS;
	const elapsed = new AbortController();
	const timeout = AbortSignal.timeout(WRITE_DEADLINE_MS);
	const signal = AbortSignal.any([req.signal, timeout, elapsed.signal]);
	let dispatched = false;
	let pending = false;
	const remaining = () => Math.ceil(deadline - performance.now());
	const check = () => {
		// An event-loop pause can delay the timer callback past the deadline.
		if (performance.now() >= deadline) elapsed.abort();
		signal.throwIfAborted();
	};
	return {
		signal,
		check,
		remaining,
		markSent() {
			check();
			if (pending)
				throw new Error("A DNS mapping mutation is already unresolved.");
			dispatched = true;
			pending = true;
		},
		dispatched: () => dispatched,
		unsettled: () => pending,
		settle: () => {
			pending = false;
		},
		close: () => elapsed.abort(),
	};
}

type WriteBudget = ReturnType<typeof dnsMappingWriteBudget>;
type DeferAudit = (entry: RouteAuditEntry) => void;
type Access = NonNullable<Awaited<ReturnType<typeof dnsMappingAccess>>>;
type Provider = ReturnType<typeof dnsMappingProvider>;

function uncertainDnsMappingWrite(req: Request) {
	const operation = req.method === "DELETE" ? "removal" : "creation";
	return jsonError(
		502,
		"The DNS mapping " +
			operation +
			" could not be confirmed. DNS changes for this Live encoding are paused.",
	);
}

async function lockAccount(tx: AppTransactionClient, access: Access) {
	const [account] = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "BitmovinAccount"
		WHERE id = ${access.id}::uuid AND "resourceScopeVersion" = ${access.resourceScopeVersion}::uuid
		FOR SHARE`;
	return account !== undefined;
}

const accountChanged = () =>
	jsonError(409, "The selected provider account changed.");

export async function withDnsMappingWrite(
	ctx: ServerContext,
	req: Request,
	encodingId: string,
	budget: WriteBudget,
	access: Access,
	write: (
		tx: AppTransactionClient,
		deferAudit: DeferAudit,
		provider: Provider,
	) => Promise<NextResponse>,
	onUncertainDispatch?: () => NextResponse,
): Promise<NextResponse> {
	const audit: RouteAuditEntry[] = [];
	const owner = { encodingId, token: randomUUID() };
	let reserved = false;
	let authorized = false;
	let activeTransaction: AppTransactionClient | undefined;
	const uncertain = () =>
		onUncertainDispatch?.() ?? uncertainDnsMappingWrite(req);
	const provider = dnsMappingProvider(access, budget.signal, {
		...budget,
		authorize: async () => {
			const tx = activeTransaction;
			if (!tx) throw new Error("The DNS write ownership check has not run.");
			if (!authorized) {
				// Commit authorization separately from the transaction holding the
				// account/Live locks. A timed-out or killed handler cannot undo it.
				const changed = await ctx.prisma.$executeRaw`
				UPDATE "DnsMappingWriteFence"
				SET "authorizedAt" = clock_timestamp(), "reservationExpiresAt" = NULL
				WHERE "encodingId" = ${encodingId}::uuid AND token = ${owner.token}::uuid
					AND "authorizedAt" IS NULL AND "reservationExpiresAt" > clock_timestamp()`;
				if (changed !== 1)
					throw new Error("The DNS write reservation expired.");
				authorized = true;
			}
			// The scope and Live locks must still belong to a live transaction.
			await tx.$queryRaw`SELECT 1`;
		},
	});
	try {
		budget.check();
		// Use the same existence proof with and without a conflicting fence.
		if (!(await provider.canReadEncoding(encodingId)))
			return jsonError(
				404,
				"Live encoding not found in the selected Bitmovin account.",
			);

		const claimed = await ctx.prisma.$transaction(async (tx) => {
			if (!(await lockAccount(tx, access))) return null;
			budget.check();
			const [row] = await tx.$queryRaw<{ reserved: boolean }[]>`
				SELECT bitovp_reserve_dns_mapping_write(
					${encodingId}::uuid, ${owner.token}::uuid, ${budget.remaining()}::int
				) AS reserved`;
			return row?.reserved === true;
		});
		if (claimed === null) return accountChanged();
		reserved = claimed;
		if (!reserved)
			return jsonError(
				409,
				"DNS mapping changes for this Live encoding are pending.",
			);

		const response = await ctx.prisma.$transaction(
			async (tx) => {
				budget.check();
				if (!(await lockAccount(tx, access))) return accountChanged();
				activeTransaction = tx;
				try {
					return await write(tx, (entry) => audit.push(entry), provider);
				} finally {
					activeTransaction = undefined;
				}
			},
			{ timeout: TRANSACTION_TIMEOUT_MS },
		);
		if (budget.unsettled()) return uncertain();
		budget.check();
		return response;
	} catch (error) {
		if (budget.dispatched()) return uncertain();
		if (req.signal.aborted) return jsonError(499, "Request was cancelled.");
		if (
			budget.signal.aborted ||
			(error instanceof Error && "code" in error && error.code === "P2028")
		)
			return jsonError(504, "The DNS mapping operation timed out.");
		throw error;
	} finally {
		// The transaction callback may survive the timeout. Close the local
		// send path before dropping a fence whose effect is settled or unsent.
		budget.close();
		if (reserved && !budget.unsettled())
			await ctx.prisma.dnsMappingWriteFence.deleteMany({ where: owner });
		for (const entry of audit) await writeAuditLog(ctx, entry, req);
	}
}
