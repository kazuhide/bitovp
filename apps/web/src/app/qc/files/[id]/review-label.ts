import { type Locale, messagesFor } from "@/lib/i18n";
import type { FileQcFindingItem } from "../file-qc-shared";

// Keep custom rule IDs visible and never use them to traverse the catalog.
export function findingLabel(
	{ ruleId, category }: Pick<FileQcFindingItem, "ruleId" | "category">,
	locale: Locale,
) {
	if (category === "ARTIFACT_SPEC") return ruleId;
	const labels = messagesFor(locale).fileQc.studio.rule;
	return Object.hasOwn(labels, ruleId)
		? labels[ruleId as keyof typeof labels]
		: ruleId;
}
