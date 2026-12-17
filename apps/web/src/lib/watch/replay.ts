import type { AppTransactionClient } from "@bitovp/db";
import { z } from "zod";
import type { ServerContext } from "@/lib/server/context";
import { jsonError } from "@/lib/server/http";

export const revisionApprovalSchema = z.strictObject({
	expectedAcceptedRevision: z.number().int().positive(),
	approvedConfigRevision: z.number().int().positive(),
});

/** Mirror the settings.watch-folders operator floor, including API tokens. */
export function watchOperator(ctx: ServerContext) {
	const { tenant } = ctx;
	if (
		!tenant ||
		tenant.isImpersonating ||
		!(tenant.role === "ADMIN" || tenant.role === "OPERATOR")
	)
		return jsonError(403, "Watch folder access requires an operator");
	return null;
}

export async function lockedManagedRule(tx: AppTransactionClient, id: string) {
	const [row] = await tx.$queryRaw<
		{
			id: string;
			bucket: string;
			prefix: string;
			eventEnabled: boolean;
			configRevision: number;
			extensions: string[];
		}[]
	>`SELECT id,bucket,prefix,"eventEnabled","configRevision",extensions FROM "WatchRule"
 WHERE id=${id}::uuid AND "awsManagedEventRouting" AND "triggerMode"='AWS_S3_EVENT' FOR UPDATE`;
	return row;
}
