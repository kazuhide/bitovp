import { z } from "zod";

// New positions carry the complete order key even after retention removes
// the previous page's last row. The organization is a consistency check.
// Only the authenticated tenant context selects the database client.
export const historyCursor = z.union([
	z.uuid(),
	z
		.string()
		.max(100)
		.transform((value) => value.split("|"))
		.pipe(z.tuple([z.iso.datetime({ precision: 3 }), z.uuid(), z.uuid()]))
		.transform(([at, id, organizationId]) => ({
			at: new Date(at),
			id,
			organizationId,
		})),
]);

export function historyPosition(
	at: Date,
	id: string,
	organizationId: string | undefined,
) {
	if (!organizationId) throw new Error("Missing history organization");
	return `${at.toISOString()}|${id}|${organizationId}`;
}
