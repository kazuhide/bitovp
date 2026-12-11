import type { AppPrismaClient } from "./client";

/** Fetch only the delivery metadata from a plan preset in the submitting organization. */
export async function findOrganizationDeliveryPreset(
	prisma: Pick<AppPrismaClient, "preset">,
	organizationId: string | undefined,
	id: string,
) {
	if (!organizationId) return null;
	const row = await prisma.preset.findFirst({
		where: { id, organizationId, kind: "FULL_PLAN" },
		select: { id: true, name: true, spec: true },
	});
	return row?.spec != null ? row : null;
}
