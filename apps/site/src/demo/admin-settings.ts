import {
	DEFAULT_BRANDING_SETTINGS,
	DEFAULT_PLAYER_SETTINGS,
	PRODUCT_EVENT_KINDS,
} from "@bitovp/core";
import {
	DEMO_ORGANIZATION_ID,
	DEMO_USER_ID,
	type DemoRecord,
	demoSession,
} from "./fixtures";
import type { DemoRouteOptions } from "./runtime";

export const alertId = "de000000-0000-4000-8000-000000000406";
const demoAddress = "192.0.2.54";
const day = 86_400_000;
function sampleRole(value: unknown) {
	return value === "ADMIN" || value === "OPERATOR" ? value : "VIEWER";
}
function label(value: unknown, fallback: string) {
	return typeof value === "string" &&
		/^[\p{L}\p{N} _.-]{1,60}$/u.test(value) &&
		value.trim()
		? value.trim()
		: fallback;
}

export function adminSettings({
	json,
	runtime,
	readBody,
	now,
}: DemoRouteOptions) {
	return async (request: Request, url: URL) => {
		const path = url.pathname;
		const method = request.method;
		const get = method === "GET";
		const at = new Date(now()).toISOString();
		const collect = () => runtime.read("analytics", true);
		const missing = () => json({ error: "Sample not found." }, 404);
		const full = () =>
			json({ error: "Reset this demo to clear the samples." }, 409);
		const input = async (): Promise<DemoRecord> =>
			get || method === "DELETE" ? {} : readBody(request);
		if (path === "/api/settings/features") {
			const data = await input();
			if (typeof data.operationAnalytics === "boolean")
				runtime.write("analytics", data.operationAnalytics);
			if (typeof data.qcVmaf === "boolean")
				runtime.setFlags({ qcVmaf: data.qcVmaf });
			return json({ qcVmaf: runtime.qcVmaf(), operationAnalytics: collect() });
		}
		if (path === "/api/settings/branding") {
			const data = await input();
			if (typeof data.displayName === "string")
				runtime.write(
					"brand",
					label(data.displayName, DEFAULT_BRANDING_SETTINGS.displayName),
				);
			return json({
				...DEFAULT_BRANDING_SETTINGS,
				displayName: runtime.read(
					"brand",
					DEFAULT_BRANDING_SETTINGS.displayName,
				),
			});
		}
		if (path === "/api/settings/player") {
			const data = await input();
			if (data.provider === "native" || data.provider === "bitmovin")
				runtime.write("player", data.provider);
			const provider = runtime.read<string>("player", "native");
			return json(
				provider === "bitmovin"
					? {
							provider,
							playerLicenseKey: "demo-only",
							analyticsLicenseKey: "demo-only",
						}
					: DEFAULT_PLAYER_SETTINGS,
			);
		}
		if (path === "/api/settings/clip-editing") {
			const enabled = runtime.gpu();
			const code = enabled ? "READY" : "NOT_CHECKED";
			return json({
				checkedAt: at,
				configuration: enabled ? "CONFIGURED" : "DISABLED",
				profile: "nvidia",
				worker: { code, readyCount: Number(enabled), failedCount: 0 },
				gateway: { code, scope: "METADATA_ONLY" },
			});
		}
		if (path === "/api/operation-analytics") {
			const monday = new Date(now());
			monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
			return json({
				isCollecting: collect(),
				weeks: [3, 2, 1, 0].map((i) => ({
					weekStart: new Date(monday.getTime() - 7 * day * i)
						.toISOString()
						.slice(0, 10),
					isPartial: i === 0,
					started: 10 + i,
					firstFrame: 8 + i,
					failed: 1,
					canceled: 1,
					unconfirmed: 0,
					pending: 0,
					firstFrameShare: (8 + i) / (10 + i),
					p50Ms: 12000 + i * 1300,
					p95Ms: 17600 + i * 1600,
				})),
			});
		}
		if (path === "/api/access-events")
			return json({
				events: [
					"/api/encoding-jobs",
					"/api/live-channels",
					"/api/credentials",
				].map((endpoint, i) => ({
					id: `sample-${i}`,
					userDisplayName: "Demo user",
					actor: "USER",
					method: "GET",
					path: endpoint,
					clientIp: demoAddress,
					statusCode: 200,
					createdAt: new Date(now() - (2 + i) * 60000).toISOString(),
				})),
				nextCursor: null,
			});
		if (
			path === `/api/organizations/${DEMO_ORGANIZATION_ID}` ||
			path === "/api/organizations"
		) {
			const data = await input();
			// Never retain a visitor's network policy.
			if (Array.isArray(data.allowedIpCidrs))
				runtime.write("ipFilter", data.allowedIpCidrs.length > 0);
			const organization = {
				...demoSession.organizations[0],
				active: true,
				allowedIpCidrs: runtime.read("ipFilter", false) ? ["192.0.2.0/24"] : [],
			};
			return json({
				organization,
				organizations: [organization],
				clientIp: demoAddress,
			});
		}
		if (path === "/api/notifications/deliveries")
			return json({
				completed: [
					{
						id: "demo",
						kind: "JOB_ERROR",
						state: "DELIVERED",
						occurredAt: at,
						link: null,
						attemptsMade: 1,
						failedReason: null,
					},
				],
				failed: [],
			});
		const match = path.match(
			/^\/api\/(users|api-tokens|notifications\/channels)(?:\/([^/]+))?$/,
		);
		if (!match) return;
		const [, group = "", id] = match;
		const users = group === "users";
		const tokens = group === "api-tokens";
		const defaults = users
			? ["ADMIN", "OPERATOR", "VIEWER"].map((role, i) => ({
					id: i === 0 ? DEMO_USER_ID : `demo-${i}`,
					email: `${role.toLowerCase()}@example.invalid`,
					displayName: `Demo · ${role}`,
					role,
					active: true,
					mustChangePassword: false,
					lastLoginAt: at,
					createdAt: at,
				}))
			: tokens
				? []
				: [
						{
							id: "alerts",
							name: "Demo · VOD",
							kind: "GENERIC_WEBHOOK",
							credentialId: alertId,
							credentialLabel: "Demo · Alerts",
							enabled: true,
							rules: [
								{
									id: "example",
									events: ["JOB_ERROR"],
									filter: null,
									enabled: true,
								},
							],
						},
					];
		const rows = runtime.read<DemoRecord[]>(group, defaults);
		if (get) return json(users ? { users: rows } : rows);
		const data = await input();
		const name = label(data.name, "Demo");
		const row = rows.find((x) => x.id === id);
		if (id && !row) return missing();
		const uuid = crypto.randomUUID();
		if (!id && (method !== "POST" || rows.length >= 20)) return full();
		if (users) {
			if (id === DEMO_USER_ID) return json({ error: "Current user." }, 409);
			// Generate sample identities rather than saving personal names or email addresses.
			const user = row ?? {
				id: uuid,
				email: `member-${rows.length}@example.invalid`,
				displayName: `Demo · ${rows.length}`,
				role: sampleRole(data.role),
				active: true,
				lastLoginAt: null,
				mustChangePassword: true,
				createdAt: at,
			};
			if (!row) rows.push(user);
			if (typeof data.active === "boolean") user.active = data.active;
			if (data.role) user.role = sampleRole(data.role);
			if (data.resetPassword) user.mustChangePassword = true;
			runtime.write(group, rows);
			return json({
				user,
				...(!row || data.resetPassword
					? { temporaryPassword: "demo-only" }
					: {}),
			});
		}
		if (tokens) {
			if (row) {
				row.revokedAt = at;
				runtime.write(group, rows);
				return json({});
			}
			const expires =
				typeof data.expiresDays === "number" &&
				data.expiresDays > 0 &&
				data.expiresDays <= 3650
					? new Date(now() + data.expiresDays * day).toISOString()
					: null;
			rows.push({
				id: uuid,
				name,
				prefix: "demo-only",
				role: sampleRole(data.role ?? "OPERATOR"),
				scope: data.scope === "encoding-experiments" ? data.scope : null,
				createdAt: at,
				expiresAt: expires,
				revokedAt: null,
				lastUsedAt: null,
			});
			runtime.write(group, rows);
			return json({ name, secret: "demo-only-no-access" }, 201);
		}
		if (row) {
			if (method === "DELETE") rows.splice(rows.indexOf(row), 1);
			else if (typeof data.enabled === "boolean") row.enabled = data.enabled;
		} else {
			const rule = Array.isArray(data.rules) ? data.rules[0] : null;
			const events = PRODUCT_EVENT_KINDS.filter(
				(k) => Array.isArray(rule?.events) && rule.events.includes(k),
			);
			const target = runtime
				.read<DemoRecord[]>("credentials", [])
				.find(
					(c) =>
						c.id === data.credentialId && c.provider === "NOTIFICATION_WEBHOOK",
				);
			if (!target && data.credentialId !== alertId) return missing();
			rows.push({
				id: uuid,
				name,
				kind:
					data.kind === "SLACK_WEBHOOK" ? "SLACK_WEBHOOK" : "GENERIC_WEBHOOK",
				credentialId: target?.id ?? alertId,
				credentialLabel: target?.label ?? "Demo · Alerts",
				enabled: true,
				rules: [{ id: uuid, events, filter: null, enabled: true }],
			});
		}
		runtime.write(group, rows);
		return json(row ?? rows.at(-1));
	};
}
