import "server-only";
import { randomUUID } from "node:crypto";
import {
	LOCAL_SEMANTIC_MODEL_SELECTION_TTL_MS,
	LOCAL_SEMANTIC_TARGET_SETTING_KEY,
	type LocalSemanticModelSelection,
	localSemanticAvailableTargets,
	localSemanticTargetSchema,
	localSemanticTargetSettingSchema,
	localSemanticTargetsEqual,
} from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { writeAuditLog } from "./audit";
import { getServerContext, type ServerContext } from "./context";
import { changedCreationSession } from "./create-request";
import { jsonError, routeError, validationError } from "./http";
import { diagnoseLocalSemanticReadiness } from "./local-semantic-readiness";
import { readBoundedJson } from "./request-body";

const selectionPatchSchema = z.strictObject({
	target: localSemanticTargetSchema.nullable(),
	expectedVersion: z.uuid().nullable(),
});

type Store = Pick<ServerContext["prisma"], "appSetting">;

export async function readLocalSemanticModelSelection(
	store: Store,
): Promise<LocalSemanticModelSelection> {
	const row = await store.appSetting.findUnique({
		where: { key: LOCAL_SEMANTIC_TARGET_SETTING_KEY },
	});
	return row
		? localSemanticTargetSettingSchema.parse(row.value)
		: { target: null, version: null };
}

export async function patchLocalSemanticModelSelection(req: Request) {
	try {
		const ctx = await getServerContext();
		const tenant = ctx.tenant;
		if (tenant?.role !== "ADMIN" || tenant.isImpersonating)
			return jsonError(403, "Administrator access required");
		const refused = changedCreationSession(req, tenant);
		if (refused) return refused;
		const body = await readBoundedJson(req, 2048);
		if (body.tooLarge) return jsonError(413, "Model selection is too large");
		const selected = selectionPatchSchema.parse(body.value);
		if (selected.target) {
			const { inventory } = await diagnoseLocalSemanticReadiness({
				organizationId: tenant.organizationId,
			});
			if (
				!inventory ||
				inventory.observedAt <
					Date.now() - LOCAL_SEMANTIC_MODEL_SELECTION_TTL_MS ||
				!localSemanticAvailableTargets(inventory).some((target) =>
					localSemanticTargetsEqual(target, selected.target ?? undefined),
				)
			)
				return jsonError(
					422,
					"Refresh the GPU inventory before selecting this model",
					{
						code: "LOCAL_SEMANTIC_TARGET_UNAVAILABLE",
					},
				);
		}
		const value = { target: selected.target, version: randomUUID() };
		const updated = await ctx.prisma.$transaction(
			async (tx) => {
				const current = await readLocalSemanticModelSelection(tx);
				if (current.version !== selected.expectedVersion) return false;
				await tx.appSetting.upsert({
					where: { key: LOCAL_SEMANTIC_TARGET_SETTING_KEY },
					create: { key: LOCAL_SEMANTIC_TARGET_SETTING_KEY, value },
					update: { value },
				});
				return true;
			},
			{ isolationLevel: "Serializable" },
		);
		if (!updated) return selectionChanged();
		await writeAuditLog(
			ctx,
			{
				method: "PATCH",
				path: "/api/settings/clip-editing/model",
				statusCode: 200,
				response: {
					runtimeId: value.target?.runtimeId,
					model: value.target?.model,
				},
			},
			req,
		);
		return NextResponse.json(value, {
			headers: { "Cache-Control": "no-store" },
		});
	} catch (error) {
		if (error instanceof z.ZodError) return validationError(error);
		const code = (error as { code?: string } | null)?.code;
		if (code === "P2034" || code === "P2002") return selectionChanged();
		return routeError(error);
	}
}

function selectionChanged() {
	return jsonError(409, "Model selection changed", {
		code: "LOCAL_SEMANTIC_TARGET_CHANGED",
	});
}
