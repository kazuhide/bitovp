import { mapDestinations } from "../plan/destinations";
import type { EncodingPlan } from "../plan/schema";

export type AisaSelection = "OFF" | "FLAGGED" | "ALL";

export function selectWorkOrderAisa(selection: AisaSelection, flag: boolean) {
	return selection === "ALL" || (selection === "FLAGGED" && flag);
}

export type WorkOrderPolicyObservation = {
	regions: string[];
	publicRead: boolean;
};

export type WorkOrderPolicyProblem = "PUBLIC_READ" | "REGION_OUTSIDE_ALLOWLIST";

export function workOrderPolicyProblems(
	{ regions, publicRead }: WorkOrderPolicyObservation,
	allowedRegions: ReadonlySet<string>,
): WorkOrderPolicyProblem[] {
	const problems: WorkOrderPolicyProblem[] = [];
	if (publicRead) problems.push("PUBLIC_READ");
	if (
		allowedRegions.size > 0 &&
		regions.some(
			(region) =>
				region === "AUTO" ||
				region === "EXTERNAL" ||
				!allowedRegions.has(region),
		)
	)
		problems.push("REGION_OUTSIDE_ALLOWLIST");
	return problems;
}

export function observeWorkOrderPolicy(
	plan: EncodingPlan,
): WorkOrderPolicyObservation {
	const primary = plan.bitmovin.cloudRegion;
	const infrastructure = plan.bitmovin.infrastructure;
	const resolve = (region: string) =>
		infrastructure && region === "EXTERNAL"
			? infrastructure.cloudRegion
			: region;
	const encodingRegions = plan.encodings?.length
		? plan.encodings.map((encoding) => resolve(encoding.cloudRegion ?? primary))
		: [resolve(primary)];
	const regions = new Set([
		...encodingRegions,
		...(plan.bitmovin.fallbackCloudRegions ?? []),
	]);
	let publicRead = false;
	mapDestinations(plan, (destination) => {
		if (destination.acl === "PUBLIC_READ") publicRead = true;
		return destination;
	});
	return { regions: [...regions], publicRead };
}
