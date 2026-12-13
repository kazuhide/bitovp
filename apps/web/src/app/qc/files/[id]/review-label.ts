import type { Messages } from "@/lib/i18n";
import type { FileQcFindingItem } from "../file-qc-shared";

// Keep custom rule IDs visible and never use them to traverse the catalog.
export function findingLabel(
	{ ruleId, category }: Pick<FileQcFindingItem, "ruleId" | "category">,
	labels: Messages["fileQc"]["studio"]["rule"],
) {
	if (category === "ARTIFACT_SPEC") return ruleId;
	return Object.hasOwn(labels, ruleId)
		? labels[ruleId as keyof typeof labels]
		: ruleId;
}
