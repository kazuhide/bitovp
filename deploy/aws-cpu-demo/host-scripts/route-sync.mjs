import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = (value) =>
	value && createHash("sha256").update(value).digest("hex");
const integer = (x) => Number.isSafeInteger(x) && x > 0;
export function routeMeta(row, origin, pendingTransition = null) {
	const windows = row.windows.slice(-20);
	const meta = {
		organizationId: row.organizationId,
		syncVersion: row.syncVersion,
		bucket: row.bucket,
		prefix: row.prefix,
		extensions: row.extensions,
		webhookUrl:
			origin +
			"/api/webhooks/watch-folders/" +
			row.organizationId +
			"/" +
			row.id,
		enabled: row.eventEnabled,
		configRevision: row.configRevision,
		pendingTransition,
		windows,
		windowOverflowBeforeMs:
			row.windows.length > windows.length ? windows[0][0] : null,
	};
	if (
		!meta.bucket ||
		typeof meta.prefix !== "string" ||
		!Array.isArray(meta.extensions) ||
		Buffer.byteLength(JSON.stringify(meta)) > 4096
	)
		throw new Error("Invalid route metadata");
	return meta;
}

// All requests, including timer repairs, pass through the same rule-local queue.
// Never wait for an app lock while it is waiting for us on the Unix socket.
export function createSync({ db, store, origin, now = Date.now }) {
	const queues = new Map();
	const deleted = new Map();
	const written = new Map();
	async function handle(req) {
		const { operation, organizationId, ruleId: id } = req;
		if (
			operation === "syncMeta" &&
			!req.transitionId &&
			req.expectedSyncVersion <= (written.get(id) ?? -1)
		)
			return;
		const staging =
			operation === "stageToken" || operation === "beginTransition";
		const put = async (kind, obj) => {
			const remaining = 30000 - (now() - (deleted.get(id) ?? -Infinity));
			if (remaining > 0)
				throw Object.assign(new Error("Recently deleted"), {
					retryAfter: Math.ceil(remaining / 1000),
				});
			await store.put(kind, id, obj);
		};
		return db.rule(req, !staging, async (row, markSynced) => {
			if (
				row &&
				(!row.awsManagedEventRouting ||
					(row.triggerMode && row.triggerMode !== "AWS_S3_EVENT"))
			)
				return;
			const meta = await store.get("meta", id);
			if (meta && meta.organizationId !== organizationId)
				throw new Error("Mismatched organization");
			if (!row && !staging) {
				if (!["repair", "deleteRoute", "abortTransition"].includes(operation))
					return;
				// New rows are invisible until commit. Outlive the bounded app transaction.
				if (
					operation !== "deleteRoute" &&
					(!meta ||
						(meta.pendingTransition &&
							now() - meta.pendingTransition.sinceMs < 120000))
				) {
					if (req.strict && meta?.pendingTransition)
						throw new Error("Transition still pending");
					return;
				}
				// Check absence across RLS scopes before deleting token-only orphans.
				if (!meta && !(await db.absent?.(id))) return;
				await store.remove("token", id);
				await store.remove("meta", id);
				deleted.set(id, now());
				written.delete(id);
				return;
			}
			if (operation === "deleteRoute") return;
			if (operation === "beginTransition") {
				if (
					!uuid.test(req.transitionId) ||
					!integer(req.targetSyncVersion) ||
					req.targetSyncVersion <= (row?.syncVersion ?? 0)
				)
					throw new Error("Invalid transition");
				const before =
					meta ??
					routeMeta(
						row ?? {
							organizationId,
							id,
							bucket: req.bucket,
							prefix: req.prefix,
							extensions: req.extensions,
							configRevision: req.configRevision,
							eventEnabled: false,
							syncVersion: 0,
							windows: [],
						},
						origin,
					);
				const value = {
					...before,
					pendingTransition: {
						transitionId: req.transitionId,
						targetSyncVersion: req.targetSyncVersion,
						sinceMs: now(),
					},
				};
				if (Buffer.byteLength(JSON.stringify(value)) > 4096)
					throw new Error("Watch metadata too large");
				await put("meta", value);
				return;
			}
			if (operation === "stageToken") {
				if (
					!/^[A-Za-z0-9_-]{43}$/.test(req.newToken) ||
					!integer(req.tokenVersion) ||
					req.tokenVersion !== (row?.tokenVersion ?? 0) + 1 ||
					(row?.s3EventTokenHash ?? null) !== (req.oldTokenHash ?? null)
				)
					throw new Error("Token claim changed");
				const pair = await store.get("token", id);
				// An earlier promotion may have timed out after the DB committed.
				const old =
					req.oldTokenHash &&
					[pair?.current, pair?.next].find(
						(t) => digest(t) === req.oldTokenHash,
					);
				// Only an explicit next-generation issuance can repair a lost slot.
				// A lost-slot repair can itself roll back after staging. Bind the
				// temporary pair to both the original hash and the next generation.
				// Promotion removes the marker. Never replace an unrelated live slot.
				const recovery =
					pair?.recoveryOf === req.oldTokenHash &&
					pair?.tokenVersion === req.tokenVersion &&
					pair?.current === pair?.next &&
					pair?.revoked === false;
				if (
					req.oldTokenHash &&
					!old &&
					pair &&
					!recovery &&
					!(pair.revoked === true && !pair.current && !pair.next)
				)
					throw new Error("Committed token missing");
				await put("token", {
					current: old || req.newToken,
					...(!old && req.oldTokenHash ? { recoveryOf: req.oldTokenHash } : {}),
					next: req.newToken,
					tokenVersion: req.tokenVersion,
					revoked: false,
				});
				return;
			}
			if (operation === "promoteToken" || operation === "repair") {
				const pair = await store.get("token", id);
				if (
					row.s3EventTokenHash &&
					(operation === "repair" ||
						(req.tokenVersion === row.tokenVersion &&
							pair?.tokenVersion === row.tokenVersion))
				) {
					const current = [pair?.current, pair?.next].find(
						(t) => digest(t) === row.s3EventTokenHash,
					);
					if (!current)
						throw new Error("Cannot restore a missing token from its hash");
					const active = {
						current,
						next: null,
						tokenVersion: row.tokenVersion,
						revoked: false,
					};
					if (!isDeepStrictEqual(pair, active)) await put("token", active);
				}
				if (operation === "promoteToken") return;
			}
			if (
				operation === "revokeTokenAndSyncMeta" &&
				(row.tokenVersion !== req.resetTokenVersion ||
					row.s3EventTokenHash !== null)
			)
				return;
			if (operation === "syncMeta" || operation === "abortTransition") {
				if (
					meta?.pendingTransition &&
					meta.pendingTransition.transitionId !== req.transitionId
				)
					return;
				if (operation === "abortTransition" && !meta?.pendingTransition) return;
				if (
					!meta?.pendingTransition &&
					meta &&
					operation === "syncMeta" &&
					(req.expectedSyncVersion <= (written.get(id) ?? -1) ||
						row.syncVersion <= meta.syncVersion)
				)
					return;
			} else if (!["repair", "revokeTokenAndSyncMeta"].includes(operation))
				throw new Error("Invalid operation");
			const desired = routeMeta(row, origin);
			if (!isDeepStrictEqual(meta, desired)) await put("meta", desired);
			if (
				!row.s3EventTokenHash &&
				["repair", "revokeTokenAndSyncMeta"].includes(operation)
			) {
				const pair = await store.get("token", id);
				const revoked = {
					current: null,
					next: null,
					tokenVersion: row.tokenVersion,
					revoked: true,
				};
				if (
					(pair && !isDeepStrictEqual(pair, revoked)) ||
					(!pair && row.tokenVersion > 0)
				)
					await put("token", revoked);
			}
			if (
				row.syncedVersion !== row.syncVersion ||
				row.lastSyncError ||
				!row.lastSyncedAt
			)
				await markSynced();
			written.set(id, row.syncVersion);
		});
	}
	async function request(req) {
		if (!uuid.test(req?.ruleId) || !uuid.test(req.organizationId))
			throw new Error("Invalid rule identity");
		return serialized(req.ruleId, () => handle(req));
	}
	async function serialized(id, action) {
		const tail = (queues.get(id) ?? Promise.resolve())
			.catch(() => {})
			.then(action);
		queues.set(id, tail);
		try {
			await tail;
		} finally {
			if (queues.get(id) === tail) queues.delete(id);
		}
	}
	async function reconcile({ strict = false } = {}) {
		const existing = new Map(
			(await db.list()).map((item) => [item.ruleId, item]),
		);
		for (const item of await store.list()) {
			if (!existing.has(item.ruleId)) existing.set(item.ruleId, item);
		}
		let errors = 0;
		for (const item of existing.values()) {
			try {
				if (item.tokenOnly) {
					const id = item.ruleId;
					if (!uuid.test(id) || !Number.isFinite(item.modifiedMs))
						throw new Error("Missing token metadata");
					// A new row can still be uncommitted. Only reap an old slot if it
					// still has neither metadata nor a rule in any RLS scope.
					if (now() - item.modifiedMs < 120000) continue;
					await serialized(id, async () => {
						if ((await store.get("meta", id)) || !(await db.absent(id))) return;
						await store.remove("token", id);
						deleted.set(id, now());
						written.delete(id);
					});
				} else await request({ ...item, operation: "repair", strict });
			} catch (e) {
				if (strict || e.code !== "55P03") {
					errors++;
					if (!item.tokenOnly && e.code !== "55P03")
						await db.failed?.(item).catch(() => {});
				}
			}
		}
		if (errors) throw new Error("Incomplete watch reconciliation");
	}
	return { request, reconcile };
}
