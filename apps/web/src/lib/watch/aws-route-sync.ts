import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import type {
	AppPrismaClient,
	AppTransactionClient,
	WatchRule,
} from "@bitovp/db";
import { jsonError } from "@/lib/server/http";

export function watchSocket() {
	return process.env.BITOVP_AWS_WATCH_SYNC_SOCKET?.trim() || undefined;
}

export class WatchSyncFailure extends Error {
	constructor(readonly retryAfter?: number) {
		super("WATCH_ROUTE_SYNC_FAILED");
	}
	response() {
		const response = jsonError(503, this.message, { code: this.message });
		if (this.retryAfter)
			response.headers.set("Retry-After", String(this.retryAfter));
		return response;
	}
}

type Id = { organizationId: string; ruleId: string };
type RouteRequest = Id &
	(
		| {
				operation: "beginTransition";
				transitionId: string;
				sinceMs: number;
				targetSyncVersion: number;
				bucket: string;
				prefix: string;
				extensions: string[];
				configRevision: number;
		  }
		| { operation: "abortTransition"; transitionId: string }
		| {
				operation: "syncMeta";
				expectedSyncVersion: number;
				transitionId?: string;
		  }
		| {
				operation: "stageToken";
				newToken: string;
				tokenVersion: number;
				oldTokenHash: string | null;
		  }
		| { operation: "promoteToken"; tokenVersion: number }
		| { operation: "revokeTokenAndSyncMeta"; resetTokenVersion: number }
		| { operation: "deleteRoute" }
	);

/** One bounded exchange. Neither protocol errors nor logs include token material. */
export async function sendWatchRequest(request: RouteRequest) {
	const path = watchSocket();
	if (!path) throw new WatchSyncFailure();
	return new Promise<void>((resolve, reject) => {
		let buffer = "";
		const socket = createConnection({ path });
		const timer = setTimeout(() => finish(false), 5000);
		function finish(ok: boolean, retryAfter?: number) {
			clearTimeout(timer);
			socket.destroy();
			if (ok) resolve();
			else reject(new WatchSyncFailure(retryAfter));
		}
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
		socket.on("data", (chunk) => {
			buffer += chunk;
			if (buffer.length > 4096) return finish(false);
			const end = buffer.indexOf("\n");
			if (end === -1) return;
			try {
				const result = JSON.parse(buffer.slice(0, end));
				finish(
					result?.ok === true,
					Number.isInteger(result?.retryAfter) && result.retryAfter > 0
						? result.retryAfter
						: undefined,
				);
			} catch {
				finish(false);
			}
		});
		socket.once("error", () => finish(false));
		socket.once("end", () => finish(false));
	});
}

export type SyncActions = {
	afterCommit: RouteRequest[];
	afterRollback: RouteRequest[];
};
export function syncActions(): SyncActions {
	return { afterCommit: [], afterRollback: [] };
}
export function routeId(rule: Pick<WatchRule, "organizationId" | "id">): Id {
	return { organizationId: rule.organizationId, ruleId: rule.id };
}

/** A post-commit outage is recoverable by the host reconciler. Never ask
 * callers to repeat a committed write or rotate a token twice. */
export async function completeWatchSync(
	prisma: AppPrismaClient,
	requests: RouteRequest[],
) {
	for (const request of requests) {
		try {
			await sendWatchRequest(request);
		} catch {
			if (
				request.operation === "deleteRoute" ||
				request.operation === "abortTransition" ||
				request.operation === "beginTransition"
			)
				continue;
			await prisma.watchRule
				.updateMany({
					where: {
						id: request.ruleId,
						organizationId: request.organizationId,
						awsManagedEventRouting: true,
						...(request.operation === "syncMeta"
							? {
									syncVersion: request.expectedSyncVersion,
									syncedVersion: { lt: request.expectedSyncVersion },
								}
							: {
									tokenVersion:
										request.operation === "revokeTokenAndSyncMeta"
											? request.resetTokenVersion
											: request.tokenVersion,
								}),
					},
					data: { lastSyncError: "WATCH_ROUTE_SYNC_FAILED" },
				})
				.catch(() => {
					/* The reconciler scans even when this database write fails. */
				});
		}
	}
}

export async function stageWatchToken(
	tx: AppTransactionClient,
	actions: SyncActions,
	rule: WatchRule,
) {
	const token = randomBytes(32).toString("base64url");
	const tokenVersion = rule.tokenVersion + 1;
	await sendWatchRequest({
		...routeId(rule),
		operation: "stageToken",
		newToken: token,
		tokenVersion,
		oldTokenHash: rule.s3EventTokenHash,
	});
	await tx.watchRule.update({
		where: { id: rule.id },
		data: {
			tokenVersion,
			s3EventTokenHash: createHash("sha256").update(token).digest("hex"),
		},
	});
	actions.afterCommit.push({
		...routeId(rule),
		operation: "promoteToken",
		tokenVersion,
	});
	return token;
}

/** Caller holds the rule lock until commit. Closing windows is DB-first.
 * Opening a window requires a successful conservative-forwarding marker. */
export async function syncWatchWindows(
	tx: AppTransactionClient,
	actions: SyncActions,
	rule: WatchRule,
) {
	if (!rule.awsManagedEventRouting) return;
	const id = routeId(rule);
	const version = rule.syncVersion + 1;
	const transitionId = rule.eventEnabled ? randomUUID() : undefined;
	if (transitionId) {
		actions.afterRollback.push({
			...id,
			operation: "abortTransition",
			transitionId,
		});
		await sendWatchRequest({
			...id,
			operation: "beginTransition",
			transitionId,
			targetSyncVersion: version,
			sinceMs: Date.now(),
			bucket: rule.bucket,
			prefix: rule.prefix,
			extensions: rule.extensions,
			configRevision: rule.configRevision,
		});
		// Publish the recoverable ownership marker before staging a first token.
		if (!rule.s3EventTokenHash) await stageWatchToken(tx, actions, rule);
	}
	const now = new Date();
	await tx.watchRuleEventWindow.updateMany({
		where: { watchRuleId: rule.id, disabledAt: null },
		data: { disabledAt: now },
	});
	if (rule.eventEnabled)
		await tx.watchRuleEventWindow.create({
			data: {
				watchRuleId: rule.id,
				configRevision: rule.configRevision,
				enabledAt: now,
			},
		});
	await tx.watchRule.update({
		where: { id: rule.id },
		data: { syncVersion: version, lastSyncError: null },
	});
	actions.afterCommit.push({
		...id,
		operation: "syncMeta",
		expectedSyncVersion: version,
		transitionId,
	});
}

/** Include already-paused rules: a reset revokes their token, too. */
export async function resetWatchRoutes(
	tx: AppTransactionClient,
	remove: boolean,
): Promise<RouteRequest[]> {
	const routes = await tx.$queryRaw<
		{ id: string; organizationId: string; tokenVersion: number }[]
	>`SELECT id,"organizationId","tokenVersion" FROM "WatchRule" WHERE "awsManagedEventRouting" ORDER BY id FOR UPDATE`;
	if (!routes.length) return [];
	if (remove)
		return routes.map((r) => ({ ...routeId(r), operation: "deleteRoute" }));
	const ids = routes.map((r) => r.id);
	await tx.watchRuleEventWindow.updateMany({
		where: { watchRuleId: { in: ids }, disabledAt: null },
		data: { disabledAt: new Date() },
	});
	await tx.watchRule.updateMany({
		where: { id: { in: ids } },
		data: {
			syncVersion: { increment: 1 },
			tokenVersion: { increment: 1 },
			s3EventTokenHash: null,
		},
	});
	return routes.map((r) => ({
		...routeId(r),
		operation: "revokeTokenAndSyncMeta",
		resetTokenVersion: r.tokenVersion + 1,
	}));
}
