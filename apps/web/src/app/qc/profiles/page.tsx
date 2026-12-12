import { notFound } from "next/navigation";
import { localizedTitle } from "@/lib/i18n/metadata";
import { readFeatureFlags } from "@/lib/server/feature-flags";
import { FileQcProfilesClient } from "./file-qc-profiles-client";

export const generateMetadata = localizedTitle("fileQc.profiles.title");

export default async function FileQcProfilesPage() {
	if (!(await readFeatureFlags()).qcVmaf) notFound();
	return <FileQcProfilesClient />;
}
