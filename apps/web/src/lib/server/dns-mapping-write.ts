import "server-only";
import { randomUUID } from "node:crypto";
import type { AppTransactionClient } from "@bitovp/db";
import type { NextResponse } from "next/server";
import { roleAtLeast } from "@/lib/auth/roles";
import { type RouteAuditEntry, writeAuditLog } from "./audit";
import type { ServerContext } from "./context";
import {
	type DnsMappingProvider,
	dnsMappingProvider,
} from "./dns-mapping-provider";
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
type WriteOptions = {
	preflight?: (
		tx: AppTransactionClient,
		provider: DnsMappingProvider,
	) => Promise<NextResponse | undefined>;
	onUncertainDispatch?: () => NextResponse;
};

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
const expired = () =>
	jsonError(409, "The DNS mapping write reservation expired.");

export async function withDnsMappingWrite(
	ctx: ServerContext,
	req: Request,
	encodingId: string,
	budget: WriteBudget,
	access: Access,
	write: (
		tx: AppTransactionClient,
		deferAudit: DeferAudit,
		provider: DnsMappingProvider,
	) => Promise<NextResponse>,
	{ preflight, onUncertainDispatch }: WriteOptions = {},
): Promise<NextResponse> {
	const audit: RouteAuditEntry[] = [];
	const owner = { encodingId, token: randomUUID() };
	let reserved = false;
	let activeTransaction: AppTransactionClient | undefined;
	const uncertain = () =>
		onUncertainDispatch?.() ?? uncertainDnsMappingWrite(req);
	const provider = dnsMappingProvider(access, budget.signal, {
		...budget,
		verifyPermit: async () => {
			const tx = activeTransaction;
			if (!tx) throw new Error("The DNS write ownership check has not run.");
			// Confirm the transaction still holds the validated scope and permit.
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

		const rejected = await ctx.prisma.$transaction(
			async (tx) => {
				budget.check();
				if (!(await lockAccount(tx, access))) return accountChanged();
				const invalid = await preflight?.(tx, provider);
				budget.check();
				if (invalid) return invalid;
				// Commit the permit here before opening the dispatch transaction.
				const changed = await tx.$executeRaw`
					UPDATE "DnsMappingWriteFence"
					SET "authorizedAt" = clock_timestamp(), "reservationExpiresAt" = NULL
					WHERE "encodingId" = ${encodingId}::uuid AND token = ${owner.token}::uuid
						AND "authorizedAt" IS NULL AND "reservationExpiresAt" > clock_timestamp()`;
				return changed === 1 ? undefined : expired();
			},
			{ timeout: TRANSACTION_TIMEOUT_MS },
		);
		if (rejected) return rejected;

		const response = await ctx.prisma.$transaction(
			async (tx) => {
				budget.check();
				if (!(await lockAccount(tx, access))) return accountChanged();
				const [permit] = await tx.$queryRaw<{ token: string }[]>`
					SELECT token FROM "DnsMappingWriteFence"
					WHERE "encodingId" = ${encodingId}::uuid AND token = ${owner.token}::uuid
						AND "authorizedAt" IS NOT NULL AND "reservationExpiresAt" IS NULL
					FOR SHARE`;
				if (!permit) return expired();
				// Refresh membership and run state after releasing the preparation
				// locks. The permit prevents another app write in the interval.
				const invalid = await preflight?.(tx, provider);
				budget.check();
				if (invalid) return invalid;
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
