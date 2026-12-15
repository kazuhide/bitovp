import type { PlanIssue } from "./validate";

/** Older plans and step logs remain readable. Never change their codecs or destination on replay. */
export function checkRetiredEncodingOptions(plan: {
	outputs: readonly { kind: string }[];
	renditions: readonly { codec: string }[];
}): PlanIssue[] {
	const issues: PlanIssue[] = [];
	plan.outputs.forEach(({ kind }, index) => {
		if (kind !== "SFTP") return;
		issues.push({
			code: "PLAN_RETIRED_OUTPUT",
			level: "error",
			path: `outputs[${index}].kind`,
			message: "SFTP output is no longer supported. Select a different output.",
		});
	});
	plan.renditions.forEach(({ codec }, index) => {
		if (codec !== "AC3" && codec !== "EAC3") return;
		const replacement =
			codec === "AC3" ? "Dolby Digital" : "Dolby Digital Plus";
		issues.push({
			code: "PLAN_RETIRED_AUDIO_CODEC",
			level: "error",
			path: `renditions[${index}].codec`,
			message: `${codec} encoding is no longer supported. Select ${replacement} and review the audio settings.`,
		});
	});
	return issues;
}
