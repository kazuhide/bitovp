import "server-only";

import type { AppTransactionClient } from "@bitovp/db";
import {
	NATIVE_OPERATION_KEY_CONFLICT,
	type NativeOperationAction,
	type NativeOperationOutcome,
	type NativeOperationTarget,
	nativeCmafProtectionActions,
} from "@/lib/native-account-operations";
import type { ServerContext } from "./context";
import type { CmafProtectionCandidate } from "./native-cmaf-protection";

type Prisma = ServerContext["prisma"];
type Proposal = NativeOperationTarget & {
	id: string;
	action: NativeOperationAction;
	fingerprint: string;
	targetId: string | null;
};
export type NativeOperationRow = NonNullable<
	Awaited<ReturnType<typeof getNativeOperation>>
>;
const pendingWindowMs = 60_000;

export class NativeOperationConflict extends Error {
	constructor(
		message: string,
		readonly code?: typeof NATIVE_OPERATION_KEY_CONFLICT,
	) {
		super(message);
	}
}

export class NativeCmafTargetConflict extends NativeOperationConflict {}

export function nativeOperationExpired(row: NativeOperationRow) {
	return Date.now() >= row.createdAt.getTime() + pendingWindowMs;
}

/** Identify the scoped receipt that prevented removal of a saved account. */
export async function hasUnresolvedCmafAccount(prisma: Prisma) {
	const [row] = await prisma.$queryRaw<{ blocked: boolean }[]>`
		SELECT EXISTS (
			SELECT FROM "NativeEncodingOperation" o
			JOIN "BitmovinAccount" a
			  ON a."id" = o."bitmovinAccountId"
			 AND a."organizationId" = o."organizationId"
			 AND a."resourceScopeVersion" = o."scopeVersion"
			WHERE o."action" = ANY(${[...nativeCmafProtectionActions]}::text[])
			  AND o."state" IN ('PENDING', 'UNKNOWN')
			  AND (
				o."state" = 'UNKNOWN'
				OR o."cmafDispatchAuthorizedAt" IS NOT NULL
				OR o."cmafProtectionCandidate" IS NOT NULL
				OR o."createdAt" + (${pendingWindowMs}::double precision * interval '1 millisecond') > clock_timestamp()
			  )
		) AS blocked
	`;
	return row?.blocked === true;
}

export function getNativeOperation(prisma: Prisma, id: string) {
	return prisma.nativeEncodingOperation.findFirst({ where: { id } });
}

export function listNativeOperations(
	prisma: Prisma,
	target: NativeOperationTarget,
) {
	return prisma.nativeEncodingOperation.findMany({
		where: target,
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		take: 25,
	});
}

export async function ownsNativeResource(
	prisma: Prisma,
	target: NativeOperationTarget,
	creationAction: string,
	providerId: string,
	targetId?: string,
) {
	return (
		(await prisma.nativeEncodingOperation.count({
			where: {
				bitmovinAccountId: target.bitmovinAccountId,
				scopeVersion: target.scopeVersion,
				action: creationAction,
				state: "ACCEPTED",
				providerId,
				...(targetId === undefined ? {} : { targetId }),
			},
		})) > 0
	);
}

export function sameNativeOperation(
	receipt: NativeOperationRow,
	proposal: Proposal,
) {
	return (
		receipt.fingerprint === proposal.fingerprint &&
		receipt.bitmovinAccountId === proposal.bitmovinAccountId &&
		receipt.scopeVersion === proposal.scopeVersion
	);
}

async function lockOperationAccount(
	tx: AppTransactionClient,
	scope: NativeOperationTarget,
) {
	const [binding] = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "BitmovinAccount"
		WHERE id = ${scope.bitmovinAccountId}::uuid
		AND "resourceScopeVersion" = ${scope.scopeVersion}::uuid
		FOR SHARE`;
	return Boolean(binding);
}

export async function reapExpiredUnsentCmaf(
	prisma: Pick<Prisma, "$executeRaw">,
	targetId: string,
) {
	await prisma.$executeRaw`SELECT public.bitovp_reap_unsent_cmaf(${targetId}::uuid)`;
}

export function claimNativeOperation(prisma: Prisma, proposal: Proposal) {
	return prisma.$transaction(async (tx) => {
		const scope = {
			bitmovinAccountId: proposal.bitmovinAccountId,
			scopeVersion: proposal.scopeVersion,
		};
		const cmaf = nativeCmafProtectionActions.some(
			(action) => action === proposal.action,
		);
		// Publish a new account row version. An account deletion using an older
		// Serializable reset snapshot must retry and see the CMAF reservation.
		const binding = cmaf
			? (
					await tx.$queryRaw<{ id: string }[]>`
				UPDATE "BitmovinAccount" SET "label" = "label"
				WHERE id = ${scope.bitmovinAccountId}::uuid
				AND "resourceScopeVersion" = ${scope.scopeVersion}::uuid
				RETURNING id`
				)[0]
			: await lockOperationAccount(tx, scope);
		if (!binding)
			throw new NativeOperationConflict("The account changed. Refresh it.");

		if (cmaf && proposal.targetId) {
			await reapExpiredUnsentCmaf(tx, proposal.targetId);
		} else if (proposal.targetId) {
			await tx.$executeRaw`
				UPDATE "NativeEncodingOperation"
				SET "state" = 'UNKNOWN', "updatedAt" = clock_timestamp()
				WHERE "bitmovinAccountId" = ${scope.bitmovinAccountId}::uuid
				  AND "scopeVersion" = ${scope.scopeVersion}::uuid
				  AND "targetId" = ${proposal.targetId}::uuid
				  AND "state" = 'PENDING'
				  AND "action" NOT IN ('create-cmaf-content-protection', 'delete-cmaf-content-protection')
				  AND "createdAt" + (${pendingWindowMs}::double precision * interval '1 millisecond')
					<= clock_timestamp()
			`;
		}
		const inserted = await tx.nativeEncodingOperation.createMany({
			data: { ...proposal, state: "PENDING" },
			skipDuplicates: true,
		});
		const row = await tx.nativeEncodingOperation.findFirst({
			where: { id: proposal.id },
		});
		if (!row) {
			if (cmaf)
				throw new NativeCmafTargetConflict(
					"A CMAF operation is already running or unresolved for this resource.",
				);
			throw new NativeOperationConflict(
				"An operation is already running for this resource.",
			);
		}
		if (!sameNativeOperation(row, proposal))
			throw new NativeOperationConflict(
				"This request already identifies a different operation.",
				NATIVE_OPERATION_KEY_CONFLICT,
			);
		return { row, send: inserted.count === 1 };
	});
}

/** Read the remaining dispatch window from the same DB clock that reaps claims. */
export async function nativeOperationDispatchBudget(
	prisma: Prisma,
	claim: NativeOperationRow,
) {
	const [row] = await prisma.$queryRaw<{ remainingMs: number }[]>`
		SELECT (EXTRACT(EPOCH FROM (
			o."createdAt" + (${pendingWindowMs}::double precision * interval '1 millisecond')
			- clock_timestamp()
		)) * 1000)::double precision AS "remainingMs"
		FROM "NativeEncodingOperation" o
		JOIN "BitmovinAccount" a
		  ON a."id" = o."bitmovinAccountId"
		 AND a."organizationId" = o."organizationId"
		 AND a."resourceScopeVersion" = o."scopeVersion"
		WHERE o."id" = ${claim.id}::uuid
		  AND o."bitmovinAccountId" = ${claim.bitmovinAccountId}::uuid
		  AND o."scopeVersion" = ${claim.scopeVersion}::uuid
		  AND o."state" = 'PENDING'
		  AND o."fingerprint" = ${claim.fingerprint}
	`;
	return row && row.remainingMs > 0 ? row.remainingMs : null;
}

/** Commit permission for a single provider write before invoking its SDK method. */
export function authorizeNativeCmafDispatch(
	prisma: Prisma,
	claim: NativeOperationRow,
) {
	return prisma.$transaction(async (tx) => {
		if (!(await lockOperationAccount(tx, claim))) return null;
		const [row] = await tx.$queryRaw<{ remainingMs: number }[]>`
			WITH reserved AS MATERIALIZED (
				SELECT "organizationId", "id" FROM "NativeEncodingOperation"
				WHERE "id" = ${claim.id}::uuid AND "fingerprint" = ${claim.fingerprint}
				  AND "bitmovinAccountId" = ${claim.bitmovinAccountId}::uuid
				  AND "scopeVersion" = ${claim.scopeVersion}::uuid
				  AND "targetId" = ${claim.targetId}::uuid AND "action" = ${claim.action}
				  AND "action" IN ('create-cmaf-content-protection', 'delete-cmaf-content-protection')
				  AND "state" = 'PENDING'
				  AND "cmafDispatchAuthorizedAt" IS NULL AND "cmafProtectionCandidate" IS NULL
				FOR UPDATE
			), permit AS MATERIALIZED (
				SELECT "organizationId", "id", clock_timestamp() AS "authorizedAt" FROM reserved
			)
			UPDATE "NativeEncodingOperation" o
			SET "cmafDispatchAuthorizedAt" = permit."authorizedAt", "updatedAt" = permit."authorizedAt"
			FROM permit
			WHERE o."id" = permit."id" AND o."organizationId" = permit."organizationId"
			  AND o."createdAt" + (${pendingWindowMs}::double precision * interval '1 millisecond') > permit."authorizedAt"
			RETURNING (EXTRACT(EPOCH FROM (o."createdAt" + (${pendingWindowMs}::double precision * interval '1 millisecond') - permit."authorizedAt")) * 1000)::double precision AS "remainingMs"`;
		return row?.remainingMs ?? null;
	});
}

export async function settleNativeOperation(
	prisma: Prisma,
	row: NativeOperationRow,
	outcome: NativeOperationOutcome,
) {
	const { count } = await prisma.nativeEncodingOperation.updateMany({
		where: { id: row.id, fingerprint: row.fingerprint, state: "PENDING" },
		data: {
			state: outcome.state,
			providerId: outcome.providerId,
			passed: outcome.passed,
		},
	});
	if (count !== 1)
		throw new NativeOperationConflict("The receipt changed. Check its status.");
	return { ...row, ...outcome };
}

export async function recordNativeCmafCandidate(
	prisma: Prisma,
	row: NativeOperationRow,
	candidate: CmafProtectionCandidate,
) {
	const count = await prisma.$executeRaw`
		UPDATE "NativeEncodingOperation" o
		SET "cmafProtectionCandidate" = ${JSON.stringify(candidate)}::jsonb, "updatedAt" = clock_timestamp()
		FROM "BitmovinAccount" a
		WHERE o."id" = ${row.id}::uuid
		  AND o."fingerprint" = ${row.fingerprint}
		  AND o."bitmovinAccountId" = ${row.bitmovinAccountId}::uuid
		  AND o."scopeVersion" = ${row.scopeVersion}::uuid
		  AND o."targetId" = ${row.targetId}::uuid
		  AND o."action" = 'create-cmaf-content-protection'
		  AND o."state" IN ('PENDING', 'UNKNOWN')
		  AND o."cmafDispatchAuthorizedAt" IS NOT NULL
		  AND o."cmafProtectionCandidate" IS NULL
		  AND a."id" = o."bitmovinAccountId"
		  AND a."organizationId" = o."organizationId"
		  AND a."resourceScopeVersion" = o."scopeVersion"`;
	return count === 1;
}

async function settleNativeCmafReadback(
	prisma: Prisma,
	row: NativeOperationRow,
	action: (typeof nativeCmafProtectionActions)[number],
	providerId: string,
	candidate?: CmafProtectionCandidate,
) {
	// A same-key readback cannot claim a reservation that could still dispatch.
	const candidateJson = candidate ? JSON.stringify(candidate) : null;
	const [settled] = await prisma.$queryRaw<NativeOperationRow[]>`
		UPDATE "NativeEncodingOperation" o
		SET "state" = 'ACCEPTED', "providerId" = ${providerId}::uuid, "updatedAt" = clock_timestamp()
		FROM "BitmovinAccount" a
		WHERE o."id" = ${row.id}::uuid
		  AND o."fingerprint" = ${row.fingerprint}
		  AND o."bitmovinAccountId" = ${row.bitmovinAccountId}::uuid
		  AND o."scopeVersion" = ${row.scopeVersion}::uuid
		  AND o."targetId" = ${row.targetId}::uuid
		  AND o."action" = ${action}
		  AND o."cmafDispatchAuthorizedAt" IS NOT NULL
		  AND (${candidateJson}::jsonb IS NULL OR o."cmafProtectionCandidate" = ${candidateJson}::jsonb)
		  AND a."id" = o."bitmovinAccountId"
		  AND a."organizationId" = o."organizationId"
		  AND a."resourceScopeVersion" = o."scopeVersion"
		  AND (o."state" = 'UNKNOWN' OR (
			o."state" = 'PENDING'
			AND o."createdAt" + (${pendingWindowMs}::double precision * interval '1 millisecond') <= clock_timestamp()
		  ))
		RETURNING o.*`;
	return settled;
}

export function settleNativeCmafDeletionReadback(
	prisma: Prisma,
	row: NativeOperationRow,
	providerId: string,
) {
	return settleNativeCmafReadback(
		prisma,
		row,
		"delete-cmaf-content-protection",
		providerId,
	);
}

export function settleNativeCmafCreationReadback(
	prisma: Prisma,
	row: NativeOperationRow,
	candidate: CmafProtectionCandidate,
) {
	return settleNativeCmafReadback(
		prisma,
		row,
		"create-cmaf-content-protection",
		candidate.providerId,
		candidate,
	);
}

export function projectNativeOperation(row: NativeOperationRow) {
	return {
		id: row.id,
		action: row.action,
		targetId: row.targetId,
		state:
			row.state === "PENDING" && nativeOperationExpired(row)
				? "UNKNOWN"
				: row.state,
		providerId: row.providerId,
		passed: row.passed,
		createdAt: row.createdAt.toISOString(),
	};
}
