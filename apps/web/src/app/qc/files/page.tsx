import { notFound } from "next/navigation";
import { localizedTitle } from "@/lib/i18n/metadata";
import { readFeatureFlags } from "@/lib/server/feature-flags";
import { FileQcClient } from "./file-qc-client";

export const generateMetadata = localizedTitle("pageTitles.fileQc");

export default async function FileQcPage() {
	if (!(await readFeatureFlags()).qcVmaf) notFound();
	return <FileQcClient />;
}
