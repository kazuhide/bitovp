import { watchObjectExtension } from "@bitovp/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerContext } from "@/lib/server/context";
import {
	invalidIdResponse,
	jsonError,
	readJson,
	routeError,
	validationError,
} from "@/lib/server/http";
import {
	inspectWatchSource,
	watchReceiptFields,
	watchSourceConflict,
} from "@/lib/server/watch-source";
import {
	latestWatchRearm,
	pendingWatchWork,
	watchRetryMessages,
} from "@/lib/server/watch-upload";

type RouteParams = { params: Promise<{ id: string }> };

const bodySchema = z.strictObject({ objectId: z.uuid() });

function isP2002(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { code?: string }).code === "P2002"
	);
}

/**
 * Re-arm : re-encode an already-processed
 * object WITHOUT waiting for a content change — a NEW row whose contentId
 * carries a bump suffix, so the unique key admits it and the ordinary
 * SEEN→STABLE→SUBMITTED machinery runs. Created STABLE directly: the
 * original row already proved stability, and the operator asked NOW.
 *
 * review-87b hardening — this route spends money, so it refuses:
 * - a DISABLED rule (the sweep would silently never pick the row up, N-7);
 * - an object the rule's extension allowlist excludes (C-2 — re-arm must
 *   not launder a SKIPPED sidecar file into a paid encoding; same helper
 *   as the sweep, so the two checks cannot drift);
 * - a key that already has a pending or in-flight row. The rule lock keeps
 *   that check and the new reservation in the same transaction.
 */
export async function POST(req: Request, { params }: RouteParams) {
	const { id } = await params;
	const invalid = invalidIdResponse(id);
	if (invalid) {
		return invalid;
	}
	const parsed = bodySchema.safeParse(await readJson(req));
	if (!parsed.success) {
		return validationError(parsed.error);
	}
	try {
		const ctx = await getServerContext();
		const proof = await inspectWatchSource(ctx, {
			id: parsed.data.objectId,
			watchRuleId: id,
		});
		return await ctx.prisma.$transaction(
			async (tx) => {
				// The receiver and worker acquire this rule lock as well. Each
				// request checks for pending work after the prior writer commits.
				const [rule] = await tx.$queryRaw<
					{
						enabled: boolean;
						extensions: string[];
						awsManagedEventRouting: boolean;
						configRevision: number;
					}[]
				>`SELECT CASE WHEN "triggerMode" <> 'POLL' THEN "eventEnabled"
					ELSE enabled END AS enabled, extensions,"awsManagedEventRouting","configRevision"
					FROM "WatchRule" WHERE id = ${id}::uuid FOR UPDATE`;
				if (!rule) {
					return jsonError(404, "Not found");
				}
				if (!rule.enabled) {
					return jsonError(
						409,
						"Rule is disabled — the sweep would never pick the re-armed row up. Enable the rule first.",
					);
				}
				const source = await tx.watchedObject.findFirst({
					where: { id: parsed.data.objectId, watchRuleId: id },
					include: { watchRule: watchReceiptFields.watchRule },
				});
				if (!source) {
					return jsonError(404, "Not found");
				}
				if (
					rule.awsManagedEventRouting &&
					(source.holdReason === "WATCH_CONFIG_REVISION_CHANGED" ||
						(await tx.watchedObject.findFirst({
							where: {
								watchRuleId: id,
								objectKey: source.objectKey,
								holdReason: "WATCH_CONFIG_REVISION_CHANGED",
							},
							select: { id: true },
						})))
				)
					return jsonError(409, "WATCH_REVISION_APPROVAL_REQUIRED", {
						code: "WATCH_REVISION_APPROVAL_REQUIRED",
					});
				const extension = watchObjectExtension(source.objectKey);
				if (
					rule.extensions.length > 0 &&
					!rule.extensions.includes(extension)
				) {
					return jsonError(
						422,
						`Extension "${extension || "(none)"}" is outside this rule's allowlist — re-arm would encode an object the rule was told to skip`,
					);
				}
				const pending = await tx.watchedObject.findFirst({
					where: {
						watchRuleId: id,
						objectKey: source.objectKey,
						...pendingWatchWork,
					},
					select: { id: true },
				});
				if (pending) {
					return jsonError(
						409,
						"Wait for pending work, encoding and quality checks on this object to finish. Re-arming now could bill twice for one file.",
						{ code: "WATCH_OBJECT_BUSY" },
					);
				}
				const conflict = await watchSourceConflict(tx, source, proof);
				if (conflict)
					return jsonError(409, watchRetryMessages[conflict], {
						code: conflict,
					});
				// The Web clock can lag the database even for the first re-arm.
				// Keep the new receipt strictly after its source and earlier re-arms.
				const previous = await latestWatchRearm(tx, source);
				const now = Date.now();
				const bumped = await tx.watchedObject.create({
					data: {
						watchRuleId: id,
						objectKey: source.objectKey,
						contentId: `${source.contentId}#rearm-${now}`,
						createdAt: new Date(
							Math.max(
								now,
								source.createdAt.getTime() + 1,
								(previous?.createdAt.getTime() ?? 0) + 1,
							),
						),
						state: "STABLE",
						size: source.size,
						mtimeMs: source.mtimeMs,
						stableCount: source.stableCount,
						...(rule.awsManagedEventRouting
							? {
									acceptedConfigRevision: rule.configRevision,
									acceptedEventTime: source.acceptedEventTime,
								}
							: {}),
						...(source.s3Event === null ? {} : { s3Event: source.s3Event }),
					},
				});
				return NextResponse.json(
					{ id: bumped.id, objectKey: bumped.objectKey, state: bumped.state },
					{ status: 201 },
				);
			},
			{ isolationLevel: "ReadCommitted" },
		);
	} catch (err) {
		// A historical attempt with the identical bump suffix can still
		// collide on the unique key.
		if (isP2002(err)) {
			return jsonError(409, "An identical re-arm just landed — not repeated");
		}
		return routeError(err);
	}
}
