import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { createHandler } from "../../../tools/s3-watch-folder/index.mjs";
import { awsClient, createPublicBaseUrlResolver } from "../lambda-client.mjs";

// No route cache. A committed OFF is a delivery decision, not a hint.
export async function withBackoff(send, sleep = delay) {
	for (let i = 0; ; i++) {
		try {
			return await send();
		} catch (error) {
			if (
				i >= 3 ||
				!(
					/Throttl|TooManyRequests|RequestLimitExceeded/.test(error?.name) ||
					error?.$metadata?.httpStatusCode === 429
				)
			)
				throw error;
			await sleep(Math.floor((0.5 + Math.random()) * 100 * 2 ** i));
		}
	}
}

export async function readAll(getPage, sleep) {
	const items = [];
	let token;
	do {
		const response = await withBackoff(() => getPage(token), sleep);
		items.push(...(response.Parameters ?? []));
		token = response.NextToken;
	} while (token);
	return items;
}

export function s3ObjectKey(record) {
	return decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));
}

export function matchesExtension(key, extensions) {
	const name = key.slice(key.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	return !extensions.length || extensions.includes(extension);
}

export function routeRecord(route, record) {
	if (
		record.eventSource !== "aws:s3" ||
		!record.eventName?.startsWith("ObjectCreated:") ||
		record.s3.bucket.name !== route.bucket
	)
		return null;
	const key = s3ObjectKey(record);
	if (!key.startsWith(route.prefix)) return null;
	const ms = Date.parse(record.eventTime);
	if (!Number.isSafeInteger(ms)) throw new Error("Missing S3 event time");
	if (
		route.pendingTransition ||
		(route.windowOverflowBeforeMs != null && ms < route.windowOverflowBeforeMs)
	)
		return "verify";
	const window = route.windows.find(
		([start, end]) => start <= ms && (end === null || ms < end),
	);
	if (!window) return null;
	if (window[2] !== route.configRevision) return "changed";
	// An event from an open period can arrive while paused. Let the receiver return 409.
	return matchesExtension(key, route.extensions) ? "forward" : null;
}

export function revisionMatches({ configRevision, match }, revision) {
	return (
		Number.isSafeInteger(revision) &&
		revision > 0 &&
		revision <= configRevision &&
		(match === "verify" ||
			(match === "changed") === (revision !== configRevision))
	);
}

// Shared by the read-only CLI review and the synchronous Lambda. Recompute the
// complete match set (including additional rules) before the first delivery.
export function replayTargets(records, routes) {
	const targets = [];
	const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
	const sorted = [...routes].sort((a, b) => a.id.localeCompare(b.id));
	for (const [index, record] of records.entries()) {
		// A malformed record must not turn into a successful no-op or allow an
		// earlier record in the same message to start before review fails.
		const object = record.s3.object;
		// Match parseS3WatchEvents and isWatchedObject before treating any
		// accepted:0 as an idempotent retry. S3 keys are decoded exactly once.
		const key = s3ObjectKey(record);
		if (
			typeof object.key !== "string" ||
			object.key.length > 3072 ||
			typeof record.s3.bucket.name !== "string" ||
			!record.s3.bucket.name ||
			record.s3.bucket.name.length > 255 ||
			Buffer.byteLength(key) > 1024 ||
			Buffer.from(key).toString() !== key ||
			key.includes("\0") ||
			key.startsWith("/") ||
			key.endsWith("/") ||
			key.includes("\\") ||
			key
				.split("/")
				.some(
					(part) =>
						part === "." ||
						part === ".." ||
						part.toLowerCase() === "bitovp-editing",
				) ||
			typeof object.eTag !== "string" ||
			!/^[\x21\x23-\x7e]{1,128}$/.test(object.eTag) ||
			(object.versionId != null &&
				(typeof object.versionId !== "string" ||
					!object.versionId.length ||
					object.versionId.length > 1024)) ||
			typeof object.sequencer !== "string" ||
			!/^ObjectCreated:(Put|Post|Copy|CompleteMultipartUpload)$/.test(
				record.eventName,
			) ||
			!/^2\.\d+$/.test(record.eventVersion) ||
			!object.key ||
			!Number.isSafeInteger(object.size) ||
			object.size <= 0 ||
			!/^[0-9a-f]{1,128}$/i.test(object.sequencer)
		)
			throw new Error("Invalid S3 object creation record. Message retained.");
		const before = targets.length;
		for (const { id, route } of sorted) {
			const match = routeRecord(route, record);
			if (!match) continue;
			const { organizationId, configRevision, syncVersion } = route;
			if (
				!uuid.test(id) ||
				!uuid.test(organizationId) ||
				typeof route.enabled !== "boolean" ||
				route.pendingTransition ||
				!Number.isSafeInteger(syncVersion) ||
				syncVersion < 1 ||
				!Number.isSafeInteger(configRevision) ||
				configRevision < 1
			)
				throw new Error(
					"Watch route paused, invalid or changing. Message retained.",
				);
			targets.push({
				index,
				id,
				organizationId,
				configRevision,
				syncVersion,
				enabled: route.enabled,
				match,
			});
		}
		if (before === targets.length)
			throw new Error(
				"Missing active route for an S3 record. Message retained.",
			);
	}
	if (new Set(targets.map((t) => t.organizationId)).size !== 1)
		throw new Error("Expected routes for one organization. Message retained.");
	return targets;
}

export function createForwarder({
	origin,
	resolveOrigin = () => origin,
	load,
	token,
	fetch = globalThis.fetch,
}) {
	return async (event, context) => {
		const summary = { forwarded: 0, accepted: 0 };
		if (event?.Event === "s3:TestEvent") return summary;
		const replay = event?.replay === "bitovp-cli-v2";
		if (event?.replay !== undefined && !replay)
			throw new Error("Update the watch-replay CLI before retrying");
		const records = replay ? event.approvedRecords : event?.Records;
		if (!Array.isArray(records) || !records.length)
			throw new Error("Missing Records");
		const routes = await load();
		const excludeFromForward = new Set();
		if (replay) {
			const reviewed = replayTargets(records, routes);
			if (
				!isDeepStrictEqual(reviewed, event.targets) ||
				!Array.isArray(event.uploadRevisions) ||
				event.uploadRevisions.length !== reviewed.length
			)
				throw new Error("Watch routes changed after approval");
			const eligible = new Set();
			for (const [i, target] of reviewed.entries()) {
				const decision = event.uploadRevisions[i];
				if (decision?.skip === "OUTSIDE_WINDOW" && target.match === "verify") {
					excludeFromForward.add(`${target.index}:${target.id}`);
					continue;
				}
				const skip = decision?.skip === "EXTENSION_NOT_SELECTED";
				const revision = skip ? decision.revision : decision;
				if (
					!revisionMatches(target, revision) ||
					(skip && target.match === "forward")
				)
					throw new Error("Invalid upload revision");
				if (!skip && !target.enabled)
					throw new Error("Watch route paused. Message retained.");
				if (!skip) eligible.add(target.index);
				if (skip || revision !== target.configRevision)
					excludeFromForward.add(`${target.index}:${target.id}`);
			}
			if (eligible.size !== records.length)
				throw new Error("Missing eligible watch destination");
		}
		let failed = false;
		for (const [index, record] of records.entries()) {
			for (const { id, route } of routes) {
				if (!routeRecord(route, record)) continue;
				// Skip non-matches. Changed deliverable revisions use the approval API.
				if (replay && excludeFromForward.has(`${index}:${id}`)) continue;
				// S3 probes and OFF events must not depend on endpoint availability.
				const url =
					(await resolveOrigin()) +
					"/api/webhooks/watch-folders/" +
					route.organizationId +
					"/" +
					id;
				if (route.webhookUrl !== url)
					throw new Error("Invalid receiver binding");
				let status;
				try {
					const pair = await token(id);
					if (pair.revoked || !pair.current) throw new Error("Inactive token");
					const forward = (value) =>
						createHandler({
							env: { BITOVP_WEBHOOK_URL: url, BITOVP_WATCH_TOKEN: value },
							fetch: async (...args) => {
								const response = await fetch(...args);
								status = response.status;
								return response;
							},
						})({ Records: [record] }, context);
					const receipt = await forward(pair.current).catch((error) => {
						if (status !== 404 || !pair.next || pair.current === pair.next)
							throw error;
						return forward(pair.next);
					});
					summary.forwarded += receipt.forwarded;
					summary.accepted += receipt.accepted;
				} catch {
					// Keep processing independent matches. The original envelope is replayed
					// as a whole; the receiver de-duplicates already successful deliveries.
					failed = true;
				}
			}
		}
		if (failed) throw new Error("Watch delivery incomplete");
		return { ...summary, complete: true };
	};
}

export function createWatchHandler({
	env = process.env,
	control = awsClient(() => import("@aws-sdk/client-ssm"), "SSMClient", 1),
	fetch = globalThis.fetch,
	sleep,
} = {}) {
	const parameter = (input) =>
		withBackoff(() => control("GetParameter", input), sleep);
	const resolvePublicBaseUrl = createPublicBaseUrlResolver(env, parameter);
	const base = `/bitovp/${env.TENANT_CODE}/watch-routes/`;
	const path = `${base}meta`;
	return createForwarder({
		resolveOrigin: resolvePublicBaseUrl,
		fetch,
		load: async () => {
			const meta = await readAll(
				(NextToken) =>
					control("GetParametersByPath", {
						Path: path,
						Recursive: false,
						NextToken,
					}),
				sleep,
			);
			return meta.map(({ Name, Value }) => ({
				id: Name.slice(path.length + 1),
				route: JSON.parse(Value),
			}));
		},
		token: async (id) => {
			const response = await parameter({
				Name: `${base}token/${id}`,
				WithDecryption: true,
			});
			return JSON.parse(response.Parameter.Value);
		},
	});
}

export const handler = createWatchHandler();
