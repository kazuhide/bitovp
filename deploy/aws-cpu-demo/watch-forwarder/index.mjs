import { setTimeout as delay } from "node:timers/promises";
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

export function routeRecord(route, record) {
	if (
		record.eventSource !== "aws:s3" ||
		!record.eventName?.startsWith("ObjectCreated:") ||
		record.s3.bucket.name !== route.bucket
	)
		return null;
	const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));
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
	const name = key.slice(key.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	// An event from an open period can arrive while paused. Let the receiver return 409.
	return !route.extensions.length || route.extensions.includes(extension)
		? "forward"
		: null;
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
		const conflicts = [];
		if (event?.Event === "s3:TestEvent") return summary;
		if (!Array.isArray(event?.Records) || !event.Records.length)
			throw new Error("Missing Records");
		const routes = await load();
		let failed = false;
		for (const [index, record] of event.Records.entries()) {
			for (const { id, route } of routes) {
				if (!routeRecord(route, record)) continue;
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
					if (event.replay === "bitovp-cli-v1" && status === 409)
						conflicts.push({ id, index });
					else failed = true;
				}
			}
		}
		if (failed) throw new Error("Watch delivery incomplete");
		return conflicts.length
			? { ...summary, complete: false, conflicts }
			: { ...summary, complete: true };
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
