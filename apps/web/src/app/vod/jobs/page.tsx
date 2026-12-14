import { notFound, redirect } from "next/navigation";
import { localizedTitle } from "@/lib/i18n/metadata";
import {
	type DashboardParams,
	operationsListPath,
	parseOperationsFilter,
} from "@/lib/operations-filter";
import { JobsClient } from "./jobs-client";

export const generateMetadata = localizedTitle("pageTitles.vodJobs");

export default async function VodJobsPage({
	searchParams,
}: {
	searchParams: Promise<DashboardParams>;
}) {
	const scope = parseOperationsFilter(await searchParams);
	if (scope === null) notFound();
	if (scope && operationsListPath(scope) === "/qc/files")
		redirect(`/qc/files?${new URLSearchParams(scope)}`);
	return (
		<JobsClient
			key={scope ? new URLSearchParams(scope).toString() : "default"}
			operations={scope}
		/>
	);
}
