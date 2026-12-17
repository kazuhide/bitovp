import { z } from "zod";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import { acceptManagedEvents } from "@/lib/watch/managed-events";
import {
	lockedManagedRule,
	revisionApprovalSchema,
	watchOperator,
} from "@/lib/watch/replay";
import { parseS3WatchEvents } from "@/lib/watch/s3-events";

const schema = revisionApprovalSchema.extend({ record: z.unknown() });
export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) return invalid;
	const input = schema.safeParse(await readJson(req));
	if (!input.success) return validationError(input.error);
	const events = parseS3WatchEvents({ Records: [input.data.record] }, true);
	if (events?.length !== 1)
		return jsonError(400, "Expected a single S3 object creation event");
	try {
		const ctx = await getServerContext(req.headers);
		const denied = watchOperator(ctx);
		if (denied) return denied;
		return await ctx.prisma.$transaction(async (tx) => {
			const rule = await lockedManagedRule(tx, id);
			if (!rule) return jsonError(404, "Watch rule not found");
			return acceptManagedEvents(tx, rule, events, input.data);
		});
	} catch (e) {
		return routeError(e);
	}
}
