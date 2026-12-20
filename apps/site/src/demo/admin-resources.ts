import type { DemoRecord } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";
import { computeProfile } from "./vmaf-reports";

const defaultRegion = "AWS_AP_NORTHEAST_1";
const safeRegion = (value: unknown) =>
	typeof value === "string" && /^[A-Za-z0-9_-]{2,48}$/.test(value)
		? value
		: defaultRegion;
function fields(input: unknown): DemoRecord {
	return input && typeof input === "object" && !Array.isArray(input)
		? (input as DemoRecord)
		: {};
}
export function adminResources({
	runtime,
	json,
	readBody,
	now,
}: DemoRouteOptions) {
	return async (request: Request, url: URL) => {
		const path = url.pathname;
		const get = request.method === "GET";
		const remove = request.method === "DELETE";
		const at = new Date(now()).toISOString();
		const uid = () => crypto.randomUUID();
		const invalid = () => json({ error: "Choose a sample connection." }, 400);
		const limited = () => json({ error: "Sample limit reached." }, 409);
		if (/^\/api\/settings\/vmaf-profiles(?:\/demo-cloud)?$/.test(path)) {
			if (!get) {
				if (!remove && (await readBody(request)).sample !== true)
					return invalid();
				runtime.write("cloudDisabled", remove);
				runtime.write("cloudVersion", runtime.read("cloudVersion", 1) + 1);
			}
			return json({
				items: [
					{
						id: computeProfile.id,
						label: computeProfile.label,
						config: computeProfile,
						enabled: !runtime.read("cloudDisabled", false),
						version: runtime.read("cloudVersion", 1),
					},
				],
			});
		}
		if (/^\/api\/settings\/vmaf-credentials(?:\/[^/]+)?$/.test(path)) {
			const list = runtime.read<DemoRecord[]>("cloudCredentials", [
				{
					id: "sample",
					label: "Demo · AWS",
					provider: "AWS",
					disabledAt: null,
				},
			]);
			if (remove) {
				const selected = list.find((c) => c.id === path.split("/").at(-1));
				if (!selected) return invalid();
				selected.disabledAt = at;
			} else if (!get) {
				if (list.length >= 12) return limited();
				const data = await readBody(request);
				if (data.sample !== true) return invalid();
				list.push({
					id: uid(),
					label: `Demo · AWS ${list.length + 1}`,
					provider: "AWS",
					disabledAt: null,
				});
			}
			if (!get) runtime.write("cloudCredentials", list);
			return json({ items: list });
		}
		if (!path.startsWith("/api/infrastructure/")) return;
		const match = path.match(
			/^\/api\/infrastructure\/(cloud-connect\/[a-z]+|static-ips|prewarmed-pools)(?:\/([\w-]+)(?:\/(regions|actions|schedules)(?:\/([\w-]+))?)?)?$/,
		);
		if (!match) return;
		const [, group = "", id, child, key] = match;
		const nested = child === "schedules" || child === "regions";
		const location = nested ? `${group}/${id}/${child}` : group;
		const items = runtime.read<DemoRecord[]>(location, []);
		const target = nested ? key : id;
		const selected = target
			? items.find((row) => row.id === target || row.region === target)
			: undefined;
		if (get) return json({ items, offset: 0, totalCount: items.length });
		if (remove) {
			if (!selected) return invalid();
			runtime.write(
				location,
				items.filter((x) => x !== selected),
			);
			return json(selected);
		}
		const data = await readBody(request);
		if (child === "actions" && selected) {
			selected.status = data.action === "START" ? "STARTED" : "STOPPED";
			runtime.write(location, items);
			return json(selected);
		}
		if (items.length >= 12) return limited();
		const created: DemoRecord = {
			id: uid(),
			createdAt: at,
			name: `Demo · ${items.length + 1}`,
		};
		if (child === "regions") created.region = safeRegion(data.region);
		else if (child === "schedules")
			Object.assign(created, {
				startsAt: at,
				endsAt: new Date(now() + 3600000).toISOString(),
				targetPoolSize: 1,
			});
		else if (group === "static-ips")
			Object.assign(created, {
				ipAddress: `192.0.2.${items.length + 2}`,
				status: "AVAILABLE",
				region: safeRegion(fields(data.staticIp).region),
			});
		else if (group === "prewarmed-pools")
			Object.assign(created, {
				status: "STOPPED",
				encoderVersion: "STABLE",
				cloudRegion: safeRegion(fields(data.pool).cloudRegion),
				targetPoolSize: 1,
				diskSize: 50,
			});
		else if (fields(data.account).sample !== true) return invalid();
		items.push(created);
		runtime.write(location, items);
		return json(created, 201);
	};
}
