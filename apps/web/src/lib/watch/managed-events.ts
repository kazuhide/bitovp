import type { AppTransactionClient, Prisma, WatchRule } from "@bitovp/db";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/server/http";
import { pendingWatchWork } from "@/lib/server/watch-upload";
import { isWatchedObject } from "./cloud-events";
import type { S3WatchObject } from "./s3-events";

type Rule = Pick<
	WatchRule,
	"id" | "eventEnabled" | "configRevision" | "bucket" | "prefix" | "extensions"
>;
export type RevisionApproval = {
	expectedAcceptedRevision: number;
	approvedConfigRevision: number;
};

export function windowFor(
	tx: AppTransactionClient,
	watchRuleId: string,
	time: Date,
) {
	return tx.watchRuleEventWindow.findFirst({
		where: {
			watchRuleId,
			enabledAt: { lte: time },
			OR: [{ disabledAt: null }, { disabledAt: { gt: time } }],
		},
		orderBy: { enabledAt: "desc" },
		select: { configRevision: true },
	});
}

export const revisionConflict = () =>
	jsonError(409, "WATCH_CONFIG_REVISION_CHANGED", {
		code: "WATCH_CONFIG_REVISION_CHANGED",
	});
export const objectBusy = () =>
	jsonError(409, "WATCH_OBJECT_BUSY", { code: "WATCH_OBJECT_BUSY" });

/** Caller holds the same rule lock as the worker and all approval paths.
 * Classify the entire delivery before inserting anything. The upload window
 * chooses the snapshot even if the current allowlist has since changed. */
export async function acceptManagedEvents(
	tx: AppTransactionClient,
	rule: Rule,
	events: S3WatchObject[],
	approval?: RevisionApproval,
) {
	const watchRuleId = rule.id;
	const rows: Prisma.WatchedObjectCreateManyInput[] = [];
	if (
		approval &&
		(!rule.eventEnabled ||
			rule.configRevision !== approval.approvedConfigRevision)
	)
		return revisionConflict();
	for (const event of events) {
		const { objectKey, eventTime } = event;
		if (!eventTime) return jsonError(400, "Missing S3 event time");
		if (!isWatchedObject(event, { ...rule, extensions: [] })) {
			if (approval)
				return jsonError(422, "Upload is outside this watch folder");
			continue;
		}
		const window = await windowFor(tx, watchRuleId, eventTime);
		if (!window) {
			if (approval)
				return jsonError(
					422,
					"Watch folder was disabled when the file was uploaded",
				);
			continue;
		}
		const changed = window.configRevision !== rule.configRevision;
		if (
			approval &&
			(approval.expectedAcceptedRevision !== window.configRevision || !changed)
		)
			return revisionConflict();
		const snapshot = changed
			? await tx.watchRuleConfigRevision.findUnique({
					where: {
						watchRuleId_revision: {
							watchRuleId,
							revision: window.configRevision,
						},
					},
					select: { extensions: true },
				})
			: rule;
		if (!snapshot) return revisionConflict();
		if (!isWatchedObject(event, { ...rule, extensions: snapshot.extensions })) {
			if (approval)
				return jsonError(
					422,
					"Upload extension was not selected at the time of upload",
				);
			continue;
		}
		if (changed && !approval) return revisionConflict();
		if (!rule.eventEnabled) return jsonError(409, "The watch folder is paused");
		if (approval) {
			const existing = await tx.watchedObject.findFirst({
				where: { watchRuleId, objectKey, contentId: "s3-upload" },
				select: { id: true },
			});
			if (existing) continue;
			if (
				await tx.watchedObject.findFirst({
					where: {
						watchRuleId,
						objectKey,
						OR: [
							pendingWatchWork,
							{ holdReason: "WATCH_CONFIG_REVISION_CHANGED" },
						],
					},
					select: { id: true },
				})
			)
				return objectBusy();
		}
		rows.push({
			watchRuleId,
			objectKey,
			contentId: "s3-upload",
			state: "STABLE",
			s3Event: event.s3Event,
			size: BigInt(event.size),
			acceptedConfigRevision: rule.configRevision,
			acceptedEventTime: eventTime,
		});
	}
	const accepted = rows.length
		? (await tx.watchedObject.createMany({ data: rows, skipDuplicates: true }))
				.count
		: 0;
	return NextResponse.json({ accepted }, { status: 202 });
}
