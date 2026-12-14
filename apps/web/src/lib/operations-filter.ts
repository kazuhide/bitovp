import { z } from "zod";

const timestamp = z.string().regex(/^(0|[1-9][0-9]{0,13})$/);
const base = z.strictObject({
	opFrom: timestamp,
	opTo: timestamp,
	opSample: z.enum(["all", "only", "exclude"]),
});
const statusNames = {
	Queued: "QUEUED",
	Running: "RUNNING",
	"Awaiting QC": "AWAITING_QC",
	Finished: "FINISHED",
	Error: "ERROR",
	"QC failed": "QC_FAILED",
	Canceled: "CANCELED",
} as const;

const dashboardFilter = z
	.discriminatedUnion("ops", [
		base.extend({ ops: z.enum(["submitted", "finished", "terminal"]) }),
		base.extend({
			ops: z.literal("status"),
			opFilter: z.enum(
				Object.keys(statusNames) as (keyof typeof statusNames)[],
			),
		}),
		base.extend({
			ops: z.literal("priority"),
			opFilter: z.string().regex(/^(?:Unspecified|100|[1-9]?[0-9])$/),
		}),
		base.extend({
			ops: z.literal("qc"),
			opFilter: z.enum(["VMAF gate", "File QC intake", "File QC output"]),
			opResult: z.enum([
				"all",
				"observed",
				"missing",
				"pass",
				"fail",
				"warnings",
				"remediation",
			]),
		}),
	])
	.refine((value) => Number(value.opFrom) < Number(value.opTo));

export type OperationsFilter = z.infer<typeof dashboardFilter>;
export type DashboardParams = Record<string, string | string[] | undefined>;
export function parseOperationsFilter(
	params: DashboardParams | URLSearchParams,
) {
	const fields = ["ops", "opFrom", "opTo", "opSample", "opFilter", "opResult"];
	const values: DashboardParams = {};
	for (const field of fields) {
		if (params instanceof URLSearchParams) {
			const all = params.getAll(field);
			if (all.length > 1) return null;
			if (all.length === 1) values[field] = all[0];
		} else if (params[field] !== undefined) {
			values[field] = params[field];
		}
	}
	if (!Object.keys(values).length) return undefined;
	const parsed = dashboardFilter.safeParse(values);
	return parsed.success ? parsed.data : null;
}
export function operationsListPath(filter: OperationsFilter) {
	return filter.ops === "qc" && filter.opFilter !== "VMAF gate"
		? "/qc/files"
		: "/vod/jobs";
}
export function operationsStatus(name: keyof typeof statusNames) {
	return statusNames[name];
}
