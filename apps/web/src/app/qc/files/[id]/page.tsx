import { notFound } from "next/navigation";
import { z } from "zod";
import { roleAtLeast } from "@/lib/auth/roles";
import { localizedTitle } from "@/lib/i18n/metadata";
import { getServerContext } from "@/lib/server/context";
import { readFeatureFlags } from "@/lib/server/feature-flags";
import { FileQcDetailClient } from "./file-qc-detail-client";

export const generateMetadata = localizedTitle("pageTitles.fileQc");

export default async function FileQcDetailPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	if (!z.uuid().safeParse(id).success) notFound();
	const { prisma, tenant } = await getServerContext();
	if (!(await readFeatureFlags(prisma)).qcVmaf) notFound();
	return (
		<FileQcDetailClient
			id={id}
			canPreviewEvidence={Boolean(
				tenant?.payload &&
					!tenant.isImpersonating &&
					roleAtLeast(tenant.role, "OPERATOR"),
			)}
			assetOrganizationId={
				tenant?.isImpersonating ? undefined : tenant?.organizationId
			}
		/>
	);
}
