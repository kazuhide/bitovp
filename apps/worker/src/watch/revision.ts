import type { AppTransactionClient } from "@bitovp/db";

export const CONFIG_CHANGED = "WATCH_CONFIG_REVISION_CHANGED";
export const holdUpdate = {
	state: "ERROR",
	holdReason: CONFIG_CHANGED,
	error:
		"Watch folder settings changed after upload. Review the differences before approving this job.",
} as const;

type Version = {
	presetId: string;
	presetRevision: number;
	configRevision?: number;
};
export function watchAdmissionDecision(
	plan: Version,
	locked: Version & {
		awsManagedEventRouting?: boolean;
		acceptedConfigRevision?: number | null;
	},
) {
	if (
		plan.presetId !== locked.presetId ||
		plan.presetRevision !== locked.presetRevision ||
		(plan.configRevision !== undefined &&
			plan.configRevision !== locked.configRevision) ||
		(locked.awsManagedEventRouting && plan.configRevision === undefined)
	)
		return "reload";
	if (
		locked.awsManagedEventRouting &&
		locked.acceptedConfigRevision !== locked.configRevision
	)
		return "hold";
	return "match";
}

/** A preset can change before template validation or a submission refusal.
 * Check and write under one lock to avoid turning a stale plan into a terminal error. */
export async function finishChecked(
	tx: AppTransactionClient,
	plan: Version & { id: string; triggerMode: string },
	object: { id: string; updatedAt: Date },
	failure: { state: "ERROR" | "SKIPPED"; error: string },
) {
	const poll = plan.triggerMode === "POLL";
	const [locked] = await tx.$queryRaw<
		(Version & {
			awsManagedEventRouting: boolean;
			acceptedConfigRevision: number | null;
		})[]
	>`SELECT r."configRevision", r."presetId", p.revision AS "presetRevision", r."awsManagedEventRouting", o."acceptedConfigRevision"
 FROM "WatchRule" r
 JOIN "Preset" p ON p.id=r."presetId" AND p."organizationId"=r."organizationId"
 JOIN "WatchedObject" o ON o."watchRuleId"=r.id AND o."organizationId"=r."organizationId"
 WHERE r.id=${plan.id}::uuid AND o.id=${object.id}::uuid AND o."encodingJobId" IS NULL
 FOR UPDATE OF r,o FOR SHARE OF p`;
	if (!locked) return { action: "gone", count: 0 } as const;
	const action = watchAdmissionDecision(plan, locked);
	if (action === "reload" && !poll) return { action, count: 0 } as const;
	const { count } = await tx.watchedObject.updateMany({
		where: {
			id: object.id,
			watchRuleId: plan.id,
			state: poll ? "SUBMITTED" : "STABLE",
			updatedAt: object.updatedAt,
			encodingJobId: null,
		},
		data:
			action === "reload"
				? {
						state: "STABLE",
						updatedAt: new Date(
							Math.max(Date.now(), object.updatedAt.getTime() + 1),
						),
					}
				: action === "hold"
					? holdUpdate
					: failure,
	});
	return { action, count };
}
