import { adminCatalogue } from "./admin-catalogue";
import { adminResources } from "./admin-resources";
import { adminSettings, alertId as notification } from "./admin-settings";
import {
	DEMO_ACCOUNT_ID,
	type DemoRecord,
	demoAccount,
	demoCredentials,
} from "./fixtures";
import type { DemoRouteOptions } from "./runtime";
import { additionalStorageIds } from "./vod-input-samples";

type AdminOptions = DemoRouteOptions & {
	credentialInUse?: (id: string) => boolean;
};

function connections({
	runtime,
	json,
	readBody,
	now,
	credentialInUse,
}: AdminOptions) {
	function inUse(id: string) {
		if (credentialInUse?.(id)) return true;
		for (const key of [
			"locations",
			"watch",
			"vodFavorites",
			"qcFiles",
			"notifications/channels",
		]) {
			if (
				runtime
					.read<DemoRecord[]>(key, [])
					.some((row) => row.credentialId === id)
			)
				return true;
		}
		if (
			runtime
				.read<DemoRecord[]>("templates", [])
				.some((row) => JSON.stringify(row.body)?.includes(JSON.stringify(id)))
		)
			return true;
		return runtime
			.read<{ created: number; target: { credentialId: string } }[]>(
				"inspections",
				[],
			)
			.some(
				(row) =>
					row.target.credentialId === id && runtime.stage(row.created) !== 2,
			);
	}
	return async (request: Request, url: URL) => {
		const match = url.pathname.match(
			/^\/api\/(bitmovin-accounts|credentials)(?:\/([^/]+)(?:\/(test))?)?$/,
		);
		if (!match) return;
		const [, kind = "", id, test] = match;
		const account = kind === "bitmovin-accounts";
		const at = new Date(now()).toISOString();
		const samples = account
			? [demoAccount(now())]
			: [
					...demoCredentials(now()),
					{
						id: notification,
						provider: "NOTIFICATION_WEBHOOK",
						label: "Demo · Alerts",
						config: {},
						hasSecret: false,
						createdAt: at,
						updatedAt: at,
					},
				];
		// Resolve the body first so concurrent writes never allocate from a stale list.
		const input =
			!test && ["POST", "PATCH"].includes(request.method)
				? await readBody(request)
				: {};
		const rows = runtime.read<DemoRecord[]>(kind, samples);
		const selected = rows.find((x) => x.id === id);
		if (id && !selected) return json({ error: "Sample not found." }, 404);
		if (test)
			return json({
				ok: true,
				latencyMs: 42,
				accountEmail: "demo@example.invalid",
			});
		if (request.method === "GET")
			return json(
				selected ??
					(account && url.searchParams.get("examples") !== "1"
						? rows.filter((row) => row.id === DEMO_ACCOUNT_ID)
						: rows),
			);
		const retired = runtime.read<string[]>("retiredStorageIds", []);
		if (request.method === "DELETE" && selected && id) {
			if (samples.some((s) => s.id === id) || (!account && inUse(id)))
				return json({ error: "The sample is in use." }, 409);
			// Old bookmarks must never select a different connection in this tab.
			if (additionalStorageIds.includes(id))
				runtime.write("retiredStorageIds", [...retired, id]);
			runtime.write(
				kind,
				rows.filter((x) => x.id !== id),
			);
			return json({});
		}
		if (!["POST", "PATCH"].includes(request.method))
			return json({ error: "Unsupported action." }, 405);
		const label =
			typeof input.label === "string" &&
			/^Demo · (Studio|News|Festival) · (Bitmovin|AWS_S3|GENERIC_S3|NOTIFICATION_WEBHOOK|AKAMAI_MSL|MOQ|LIVE_MEDIA_INGEST)$/.test(
				input.label,
			)
				? input.label
				: null;
		if (
			!label ||
			Object.keys(input).some((key) => !["label", "provider"].includes(key))
		)
			return json({ error: "Choose a sample only." }, 400);
		if (selected) Object.assign(selected, { label, updatedAt: at });
		else {
			if (rows.length >= 20)
				return json({ error: "Sample limit reached." }, 409);
			const provider =
				input.provider === "GENERIC_S3"
					? input.provider
					: "NOTIFICATION_WEBHOOK";
			const newId =
				!account && provider === "GENERIC_S3"
					? additionalStorageIds.find(
							(value) =>
								!retired.includes(value) &&
								!rows.some((row) => row.id === value),
						)
					: crypto.randomUUID();
			if (!newId) return json({ error: "Sample limit reached." }, 409);
			rows.push({
				...(account
					? demoAccount(now())
					: { provider, config: {}, hasSecret: false }),
				id: newId,
				label,
				createdAt: at,
				updatedAt: at,
			});
		}
		runtime.write(kind, rows);
		return json(selected ?? rows.at(-1), selected ? 200 : 201);
	};
}

export function createDemoAdminRoutes(options: AdminOptions) {
	const resources = adminResources(options);
	const people = connections(options);
	const admin = adminSettings(options);
	const catalogue = adminCatalogue(options);
	return {
		reset() {},
		async route(request: Request, url: URL) {
			return (
				(await people(request, url)) ??
				(await admin(request, url)) ??
				(await resources(request, url)) ??
				catalogue(request, url)
			);
		},
	};
}
