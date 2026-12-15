import type { Prisma } from "@bitovp/db";
import { deliveryTerms, type LiveDeliveryFilter } from "@/lib/live-delivery";

// Apply before pagination without adding paths or credentials to list rows.
export function deliveryWhere(
	filter: LiveDeliveryFilter,
): Prisma.LiveChannelWhereInput {
	const { match, terms } = deliveryTerms(filter);
	const criteria = terms.map(({ field, entry }) => ({
		plan: { path: [field], array_contains: [entry] },
	}));
	return match === "some" ? { OR: criteria } : { AND: criteria };
}
