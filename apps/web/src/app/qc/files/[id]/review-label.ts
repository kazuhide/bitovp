import type { Messages } from "@/lib/i18n";
import type { FileQcFindingItem } from "../file-qc-shared";

type LabelSource = Pick<FileQcFindingItem, "ruleId" | "category" | "severity"> &
	Partial<Pick<FileQcFindingItem, "measured">>;

export function isLowLevelAudio({
	ruleId,
	category,
	severity,
	measured,
}: LabelSource) {
	return (
		ruleId === "AUDIO_SILENCE" &&
		category === "AUDIO_DEFECT" &&
		severity === "INFO" &&
		measured !== null &&
		typeof measured === "object" &&
		!Array.isArray(measured) &&
		measured.sceneReview === "LOW_LEVEL_AUDIO"
	);
}

// Keep custom rule IDs visible and never use them to traverse the catalog.
export function findingLabel(
	item: LabelSource,
	labels: Messages["fileQc"]["studio"]["rule"],
) {
	const { ruleId, category } = item;
	if (category === "ARTIFACT_SPEC" || ruleId === "LOW_LEVEL_AUDIO")
		return ruleId;
	if (isLowLevelAudio(item)) return labels.LOW_LEVEL_AUDIO;
	return Object.hasOwn(labels, ruleId)
		? labels[ruleId as keyof typeof labels]
		: ruleId;
}
