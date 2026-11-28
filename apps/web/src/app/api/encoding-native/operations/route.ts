import { createHmac } from "node:crypto";
import { masterKeyFromEnv } from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { canonicalCreateRequestJson } from "@/lib/creation-submission-contract";
import {
	isNativeCmafProtectionOperation,
	NATIVE_OPERATION_KEY_CONFLICT,
	type NativeOperationOutcome,
	nativeOperationSchema,
	nativeOperationUuid,
} from "@/lib/native-account-operations";
import { writeAuditLog } from "@/lib/server/audit";
import { getServerContext, type ServerContext } from "@/lib/server/context";
import { changedCreationSession } from "@/lib/server/create-request";
import { jsonError, readJson, routeError } from "@/lib/server/http";
import {
	authorizeNativeCmafDispatch,
	claimNativeOperation,
	getNativeOperation,
	listNativeOperations,
	NativeCmafTargetConflict,
	NativeOperationConflict,
	type NativeOperationRow,
	nativeOperationDispatchBudget,
	nativeOperationExpired,
	ownsNativeResource,
	projectNativeOperation,
	reapExpiredUnsentCmaf,
	recordNativeCmafCandidate,
	sameNativeOperation,
	settleNativeCmafCreationReadback,
	settleNativeCmafDeletionReadback,
	settleNativeOperation,
} from "@/lib/server/native-account-journal";
import {
	checkNativeProviderTargets,
	dispatchNativeProviderOperation,
	NativeProviderTargetError,
	providerRefusedNativeOperation,
	reconcileNativeCmafCreation,
	reconcileNativeCmafDeletion,
} from "@/lib/server/native-account-provider";
import { cmafProtectionCandidateSchema } from "@/lib/server/native-cmaf-protection";

const path = "/api/encoding-native/operations";
const timeLimit = 15_000;
const readQuery = z.strictObject({ bitmovinAccountId: nativeOperationUuid });

function noStore(response: NextResponse) {
	response.headers.set("Cache-Control", "private, no-store");
	return response;
}

function statusFor(state: string) {
	return state === "PENDING" || state === "UNKNOWN" ? 202 : 200;
}

function responseFor(row: NativeOperationRow, uploadUrl?: string) {
	const receipt = projectNativeOperation(row);
	return NextResponse.json(
		{ ...receipt, ...(uploadUrl && { uploadUrl }) },
		{ status: statusFor(receipt.state) },
	);
}

async function rejectUnsentCmaf(
	prisma: ServerContext["prisma"],
	claim: NativeOperationRow,
) {
	try {
		return await settleNativeOperation(prisma, claim, { state: "REJECTED" });
	} catch (error) {
		if (!(error instanceof NativeOperationConflict)) throw error;
		return (await getNativeOperation(prisma, claim.id)) ?? claim;
	}
}

function operationReadSignal(req: Request) {
	return AbortSignal.any([req.signal, AbortSignal.timeout(timeLimit)]);
}

function targetError(error: unknown) {
	return error instanceof NativeProviderTargetError
		? jsonError(
				error.status,
				"The selected Bitmovin resource could not be verified.",
			)
		: jsonError(502, "Could not verify the Bitmovin resource.");
}

async function readOperations(req: Request) {
	const ctx = await getServerContext(req.headers);
	if (ctx.tenant?.role !== "ADMIN" || ctx.tenant.isImpersonating)
		return jsonError(403, "Administrator access required.");
	const params = new URL(req.url).searchParams;
	const query = readQuery.safeParse(Object.fromEntries(params));
	if (params.size !== 1 || !query.success)
		return jsonError(400, "Select a Bitmovin account.");
	const { bitmovinAccountId } = query.data;
	const account = await ctx.bitmovinAccounts.get(bitmovinAccountId);
	if (!account) return jsonError(404, "Bitmovin account not found.");
	const scopeVersion = account.resourceScopeVersion;
	const rows = await listNativeOperations(ctx.prisma, {
		bitmovinAccountId,
		scopeVersion,
	});
	return NextResponse.json({
		scopeVersion,
		rows: rows.map(projectNativeOperation),
	});
}

export async function GET(req: Request) {
	try {
		return noStore(await readOperations(req));
	} catch (err) {
		return noStore(routeError(err));
	}
}

async function runOperation(req: Request) {
	const ctx = await getServerContext(req.headers);
	if (ctx.tenant?.role !== "ADMIN" || ctx.tenant.isImpersonating)
		return jsonError(403, "Administrator access required.");
	const changed = changedCreationSession(req, ctx.tenant);
	if (changed) return changed;
	const parsed = nativeOperationSchema.safeParse(await readJson(req));
	const id = nativeOperationUuid.safeParse(req.headers.get("Idempotency-Key"));
	if (!parsed.success || !id.success)
		return jsonError(400, "Invalid operation fields or confirmation.");
	const command = parsed.data;
	const { bitmovinAccountId, scopeVersion, action } = command;
	const cmafOperation = isNativeCmafProtectionOperation(command);
	const storedBinding =
		await ctx.bitmovinAccounts.revealForEncoding(bitmovinAccountId);
	if (!storedBinding) return jsonError(404, "Bitmovin account not found.");
	const tenantOrgId = storedBinding.tenantOrgId?.trim() ?? null;
	if (storedBinding.resourceScopeVersion !== scopeVersion || tenantOrgId === "")
		return jsonError(409, "The Bitmovin account scope changed or is invalid.");
	const binding = { apiKey: storedBinding.apiKey, tenantOrgId };

	// Keep the digest stable across credentials for the same provider scope.
	// The application key protects guesses about credentials in the command.
	const fingerprint = createHmac("sha256", masterKeyFromEnv())
		.update("bitovp:native-encoding-operation:v1\0")
		.update(id.data)
		.update(canonicalCreateRequestJson(command))
		.digest("hex");
	const proposal = {
		id: id.data,
		bitmovinAccountId,
		scopeVersion,
		action,
		fingerprint,
		targetId: cmafOperation
			? command.representationId
			: "resourceId" in command
				? command.resourceId
				: command.action === "start-template"
					? command.outputId
					: null,
	};
	const existing = await getNativeOperation(ctx.prisma, proposal.id);
	if (existing) {
		if (
			!sameNativeOperation(existing, proposal) ||
			(cmafOperation &&
				(existing.targetId !== command.representationId ||
					existing.action !== command.action))
		)
			return jsonError(
				409,
				"This request already identifies a different operation.",
				{ code: NATIVE_OPERATION_KEY_CONFLICT },
			);
		if (
			cmafOperation &&
			existing.state === "PENDING" &&
			existing.cmafDispatchAuthorizedAt === null
		) {
			await reapExpiredUnsentCmaf(ctx.prisma, command.representationId);
			return responseFor(
				(await getNativeOperation(ctx.prisma, existing.id)) ?? existing,
			);
		}
		if (
			existing.state === "UNKNOWN" ||
			(existing.state === "PENDING" && nativeOperationExpired(existing))
		) {
			if (command.action === "create-cmaf-content-protection") {
				const candidate = cmafProtectionCandidateSchema.safeParse(
					existing.cmafProtectionCandidate,
				);
				if (
					candidate.success &&
					(await reconcileNativeCmafCreation(
						binding,
						command,
						candidate.data,
						operationReadSignal(req),
					).catch(() => false))
				) {
					const reconciled = await settleNativeCmafCreationReadback(
						ctx.prisma,
						existing,
						candidate.data,
					);
					return responseFor(
						reconciled ??
							(await getNativeOperation(ctx.prisma, proposal.id)) ??
							existing,
					);
				}
			} else if (
				command.action === "delete-cmaf-content-protection" &&
				(await ownsNativeResource(
					ctx.prisma,
					command,
					"create-cmaf-content-protection",
					command.resourceId,
					command.representationId,
				)) &&
				(await reconcileNativeCmafDeletion(
					binding,
					command,
					operationReadSignal(req),
				).catch(() => false))
			) {
				const reconciled = await settleNativeCmafDeletionReadback(
					ctx.prisma,
					existing,
					command.resourceId,
				);
				return responseFor(
					reconciled ??
						(await getNativeOperation(ctx.prisma, proposal.id)) ??
						existing,
				);
			}
		}
		return responseFor(existing);
	}

	if ("resourceId" in command && action.startsWith("delete-")) {
		const createAction = `create-${action.slice("delete-".length)}`;
		if (
			!(await ownsNativeResource(
				ctx.prisma,
				command,
				createAction,
				command.resourceId,
				...(command.action === "delete-cmaf-content-protection"
					? ([command.representationId] as const)
					: []),
			))
		)
			return jsonError(
				404,
				"This resource has no creation receipt in the selected account.",
			);
	}

	let claim: Awaited<ReturnType<typeof claimNativeOperation>>;
	try {
		claim = await claimNativeOperation(ctx.prisma, proposal);
	} catch (error) {
		if (!(error instanceof NativeCmafTargetConflict)) throw error;
		// A global fence reveals contention only to accounts permitted to read the target.
		try {
			await checkNativeProviderTargets(
				binding,
				command,
				operationReadSignal(req),
			);
		} catch (verification) {
			return targetError(verification);
		}
		throw error;
	}
	if (!claim.send) return responseFor(claim.row);
	if (nativeOperationExpired(claim.row))
		return responseFor(
			cmafOperation ? await rejectUnsentCmaf(ctx.prisma, claim.row) : claim.row,
		);

	// Hold the target reservation while reading authoritative provider state.
	// Same-key retries return their receipt without reaching this read.
	const preflight = operationReadSignal(req);
	let proof: Awaited<ReturnType<typeof checkNativeProviderTargets>>;
	try {
		proof = await checkNativeProviderTargets(binding, command, preflight);
		preflight.throwIfAborted();
	} catch (err) {
		await settleNativeOperation(ctx.prisma, claim.row, { state: "REJECTED" });
		return targetError(err);
	}

	const budgetMeasuredFrom = performance.now();
	const budget = cmafOperation
		? await authorizeNativeCmafDispatch(ctx.prisma, claim.row)
		: await nativeOperationDispatchBudget(ctx.prisma, claim.row);
	if (budget === null) {
		if (cmafOperation)
			return responseFor(await rejectUnsentCmaf(ctx.prisma, claim.row));
		const current = await getNativeOperation(ctx.prisma, proposal.id);
		return responseFor(current ?? claim.row);
	}
	const deadline = budgetMeasuredFrom + Math.min(timeLimit, budget);
	const dispatchSignal = AbortSignal.timeout(
		Math.max(0, Math.ceil(deadline - performance.now())),
	);

	let outcome: NativeOperationOutcome;
	let uploadUrl: string | undefined;
	let mayHaveDispatched = false;
	try {
		// A disconnect after the durable claim cannot cancel reconciliation.
		const result = await dispatchNativeProviderOperation(
			binding,
			command,
			proposal.id,
			dispatchSignal,
			() => {
				if (performance.now() >= deadline || nativeOperationExpired(claim.row))
					throw new Error("The operation dispatch window closed.");
				dispatchSignal.throwIfAborted();
				// This hook runs synchronously before SDK fetch. All preflight reads are complete.
				mayHaveDispatched = true;
			},
			proof && {
				proof,
				recordCandidate: (candidate) =>
					recordNativeCmafCandidate(ctx.prisma, claim.row, candidate),
			},
		);
		const { uploadUrl: ephemeral, ...safe } = result;
		uploadUrl = ephemeral;
		outcome = { state: "ACCEPTED", ...safe };
	} catch (err) {
		outcome = {
			state: providerRefusedNativeOperation(err, action)
				? "REJECTED"
				: "UNKNOWN",
		};
	}

	const settled =
		cmafOperation && !mayHaveDispatched
			? await rejectUnsentCmaf(ctx.prisma, claim.row)
			: await settleNativeOperation(ctx.prisma, claim.row, outcome);
	await writeAuditLog(
		ctx,
		{
			actor: ctx.tenant.actor,
			method: "POST",
			path,
			bitmovinAccountId,
			request: { id: proposal.id, action },
			response: { state: settled.state },
			statusCode: statusFor(settled.state),
		},
		req,
	);
	return responseFor(settled, uploadUrl);
}

export async function POST(req: Request) {
	try {
		return noStore(await runOperation(req));
	} catch (err) {
		return noStore(
			err instanceof NativeOperationConflict
				? jsonError(
						409,
						"The account or operation changed. Refresh the list before submitting again.",
						err.code ? { code: err.code } : undefined,
					)
				: routeError(err),
		);
	}
}
