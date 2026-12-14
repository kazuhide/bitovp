import { notFound } from "next/navigation";
import { localizedTitle } from "@/lib/i18n/metadata";
import {
	type DashboardParams,
	operationsListPath,
	parseOperationsFilter,
} from "@/lib/operations-filter";
import { readFeatureFlags } from "@/lib/server/feature-flags";
import { FileQcClient } from "./file-qc-client";

export const generateMetadata = localizedTitle("pageTitles.fileQc");

export default async function FileQcPage({
	searchParams,
}: {
	searchParams: Promise<DashboardParams>;
}) {
	if (!(await readFeatureFlags()).qcVmaf) notFound();
	const scope = parseOperationsFilter(await searchParams);
	if (scope === null || (scope && operationsListPath(scope) !== "/qc/files"))
		notFound();
	return <FileQcClient operations={scope} />;
}
