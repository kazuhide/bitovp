import { alertRuleCreateSchema } from "@bitovp/core";
import { z } from "zod";
import {
	dnsMappingCreateSchema,
	standbyPoolCreateSchema,
} from "@/lib/live-runtime/schemas";
import type { DemoRecord } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";

const list = (items: unknown[]) => ({
	items,
	totalCount: items.length,
	limit: 100,
	offset: 0,
});
const sampleEncoding = "de000000-0000-4000-8000-000000000407";
function mapping(value: z.infer<typeof dnsMappingCreateSchema>) {
	return {
		...value,
		id: crypto.randomUUID(),
		ip: "192.0.2.10",
		hostname: `${value.subdomain}.ingest.example.invalid`,
	};
}
function pool(name: string, targetPoolSize: number) {
	return {
		name,
		targetPoolSize,
		id: crypto.randomUUID(),
		poolStatus: "HEALTHY",
		readyEncodings: targetPoolSize,
		preparingEncodings: 0,
		errorEncodings: 0,
		encodingTemplateName: "Demo template",
	};
}

export function liveSettingsRoutes({
	runtime,
	readBody,
	json,
}: DemoRouteOptions) {
	return async (request: Request, url: URL) => {
		const { pathname: path, searchParams: params } = url;
		const method = request.method;
		if (
			!/^\/api\/(?:live\/(?:dns-mappings|standby-pools)|alert-rules|settings\/(?:startup-probes|startup-profiles|live-heartbeat))(?:$|\/)/.test(
				path,
			)
		)
			return;
		const failed = (status = 422) =>
			json({ error: "INVALID_DEMO_RESOURCE" }, status);
		const id = path.split("/")[4];
		if (path.startsWith("/api/live/dns-mappings")) {
			const key = "dns";
			const rows = runtime.read(key, [
				mapping({ encodingId: sampleEncoding, subdomain: "studio" }),
			]);
			if (method === "GET") {
				if (params.get("mode") === "collection-eligibility")
					return json({ eligible: true });
				if (!runtime.read(key, null)) runtime.write(key, rows);
				return json(
					list(
						rows.filter(
							(row) =>
								!params.has("encodingId") ||
								params.get("encodingId") === row.encodingId,
						),
					),
				);
			}
			if (method === "POST") {
				const result = dnsMappingCreateSchema.safeParse(
					(await readBody(request)).dnsMapping,
				);
				if (!result.success || rows.length >= 20) return failed();
				const item = mapping(result.data);
				runtime.write(key, [item, ...rows]);
				return json(item, 201);
			}
			if (method === "DELETE") {
				const command = id ? null : await readBody(request);
				const ids =
					z.string().array().safeParse(command?.confirmMappingIds).data ?? [];
				const found = rows.filter((row) =>
					id
						? row.id === id
						: row.encodingId === command?.encodingId && ids.includes(row.id),
				);
				if (!found.length) return failed(404);
				runtime.write(
					key,
					rows.filter((row) => !found.includes(row)),
				);
				return json({ id, ids: found.map((row) => row.id), unresolvedIds: [] });
			}
		}
		if (path.startsWith("/api/live/standby-pools")) {
			const key = "standby";
			const pools = runtime.read(key, [pool("Demo standby", 1)]);
			if (!id) {
				if (method === "GET") {
					if (!runtime.read(key, null)) runtime.write(key, pools);
					return json(list(pools));
				}
				if (method === "POST") {
					const parsed = standbyPoolCreateSchema.safeParse(
						(await readBody(request)).pool,
					);
					if (!parsed.success || pools.length >= 20) return failed();
					const row = pool(parsed.data.name, parsed.data.targetPoolSize);
					runtime.write(key, [row, ...pools]);
					return json(row, 201);
				}
				return failed(405);
			}
			const row = pools.find((p) => p.id === id);
			if (!row) return failed(404);
			const [, , , , , part, child] = path.split("/");
			const encKey = `standby/${id}`;
			const entries = runtime.read(encKey, [
				{ id, encodingId: sampleEncoding, status: "READY" },
			]);
			if (method === "GET") {
				if (part === "logs") return json(list([]));
				if (part === "encodings") return json(list(entries));
				return json(row);
			}
			if (method === "DELETE") {
				if (child && part === "encodings")
					runtime.write(
						encKey,
						entries.filter((e) => e.id !== child),
					);
				else
					runtime.write(
						key,
						pools.filter((p) => p.id !== id),
					);
				return json({ id: child ?? id });
			}
			if (method === "POST" && part === "actions") {
				const { action } = await readBody(request);
				const encoding = entries[0] ?? {
					id: crypto.randomUUID(),
					encodingId: crypto.randomUUID(),
					status: "READY",
				};
				runtime.write(
					encKey,
					action === "acquire" ? entries.slice(1) : [encoding],
				);
				return json({ action, encoding });
			}
		}
		if (path === "/api/settings/live-heartbeat") {
			const defaults = { mode: "PER_ENCODING", intervalS: 30, idleMinutes: 60 };
			if (method === "DELETE") runtime.write("heartbeat", null);
			if (method === "PUT") {
				const { intervalS } = await readBody(request);
				if (
					typeof intervalS !== "number" ||
					!Number.isInteger(intervalS) ||
					intervalS < 0 ||
					intervalS > 300
				)
					return failed();
				runtime.write("heartbeat", { ...defaults, intervalS });
			}
			const stored = runtime.read("heartbeat", null);
			return json({
				effective: stored ?? defaults,
				stored,
				source: stored ? "gui" : "default",
				envDefault: defaults,
				envSource: "default",
				hasRow: !!stored,
				bounds: { minIntervalS: 1, maxIntervalS: 300, maxIdleMinutes: 60 },
			});
		}
		if (path.startsWith("/api/alert-rules")) {
			const rules = runtime.read<DemoRecord[]>("alerts", []);
			if (method === "GET") return json(rules);
			const ruleId = path.split("/")[3];
			if (method === "POST") {
				const value = alertRuleCreateSchema.safeParse(await readBody(request));
				if (!value.success || rules.length >= 20) return failed();
				const rule = { id: crypto.randomUUID(), ...value.data };
				runtime.write("alerts", [rule, ...rules]);
				return json(rule, 201);
			}
			if (method === "PATCH") {
				const rule = rules.find((r) => r.id === ruleId);
				if (!rule) return failed(404);
				rule.enabled = (await readBody(request)).enabled === true;
				runtime.write("alerts", rules);
				return json(rule);
			}
			if (method === "DELETE") {
				runtime.write(
					"alerts",
					rules.filter((r) => r.id !== ruleId),
				);
				return json({ id: ruleId });
			}
		}
		if (path === "/api/settings/startup-profiles") return json({ rows: [] });
		if (path === "/api/settings/startup-probes/run")
			return runtime.read("probe", null)
				? json({ requestId: crypto.randomUUID() })
				: json({ error: "Select a demo probe destination first." }, 409);
		if (path === "/api/settings/startup-probes") {
			if (method === "PUT") {
				const {
					credentialId,
					bitmovinAccountId,
					bucket,
					prefix,
					abandonDeadlineMinutes,
				} = await readBody(request);
				runtime.write("probe", {
					credentialId,
					bitmovinAccountId,
					bucket,
					prefix,
					abandonDeadlineMinutes,
				});
			}
			return json({ designation: runtime.read("probe", null) });
		}
	};
}
