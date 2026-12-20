import {
	createLivePresetSchema,
	createPlanPresetSchema,
	deliverySpec,
	patchLivePresetSchema,
	patchPlanPresetSchema,
	planPresetSummaryWireSchema,
	type TemplateKind,
	templateKindSchema,
} from "@bitovp/core";
import type { DemoRecord } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";

export const DEMO_PRESETS_CHANGED = "bitovp:demo-presets-changed";
type Options = DemoRouteOptions & {
	templates: DemoRecord[];
	inUse: (id: string) => number;
	presetCompatible: (id: string, body: unknown) => boolean;
	onPresetChange: (id: string) => void;
	containsSecret: (value: unknown) => boolean;
};
const maxTemplates = 20;
export function createDemoPresetRoutes({
	templates,
	now,
	runtime,
	json,
	readBody,
	inUse,
	presetCompatible,
	onPresetChange,
	containsSecret,
}: Options) {
	const fail = (status: number, message: string) =>
		json({ error: message }, status);
	const invalid = () => fail(400, "Invalid sample template.");
	const missing = () => fail(404, "Template not found.");
	const conflict = () => fail(409, "This template name already exists.");
	function save() {
		runtime.write("templates", templates);
		if (typeof window !== "undefined")
			window.dispatchEvent(new Event(DEMO_PRESETS_CHANGED));
	}
	function summary(row: DemoRecord) {
		const references = inUse(String(row.id));
		return planPresetSummaryWireSchema.parse({
			...row,
			description: row.description ?? null,
			_count: { encodingJobs: 0, liveChannels: 0, watchRules: references },
		});
	}
	function duplicate(kind: TemplateKind, name: string, id?: string) {
		return templates.some(
			(row) => row.kind === kind && row.name === name && row.id !== id,
		);
	}
	function create(raw: DemoRecord) {
		const kind = templateKindSchema.safeParse(raw.kind ?? "FULL_PLAN").data;
		if (!kind || containsSecret(raw)) return invalid();
		const schema =
			kind === "LIVE_PLAN" ? createLivePresetSchema : createPlanPresetSchema;
		const data = schema.safeParse(raw).data;
		if (!data) return invalid();
		if (duplicate(kind, data.name)) return conflict();
		if (templates.length >= maxTemplates)
			return fail(409, "The demo holds up to 20 templates.");
		const at = new Date(now()).toISOString();
		const row = {
			id: crypto.randomUUID(),
			kind,
			name: data.name,
			description: data.description ?? null,
			body: data.plan,
			category: "category" in data ? (data.category ?? null) : null,
			spec: "spec" in data ? (data.spec ?? null) : null,
			revision: 1,
			createdAt: at,
			updatedAt: at,
		};
		templates.unshift(row);
		save();
		return json(summary(row), 201);
	}
	function update(row: DemoRecord, raw: DemoRecord) {
		if (containsSecret(raw)) return invalid();
		const kind = templateKindSchema.parse(row.kind);
		const schema =
			kind === "LIVE_PLAN" ? patchLivePresetSchema : patchPlanPresetSchema;
		const data = schema.safeParse(raw).data;
		if (!data) return invalid();
		if (data.expectedUpdatedAt !== row.updatedAt)
			return fail(409, "The template has changed. Reload to edit it.");
		if (data.name && duplicate(kind, data.name, String(row.id)))
			return conflict();
		const { expectedUpdatedAt, plan, ...changes } = data;
		const changed =
			plan !== undefined && JSON.stringify(plan) !== JSON.stringify(row.body);
		if (changed && !presetCompatible(String(row.id), plan))
			return fail(422, "This template is incompatible with its watch rule.");
		const updatedAt = new Date(
			Math.max(now(), Date.parse(expectedUpdatedAt) + 1),
		).toISOString();
		Object.assign(
			row,
			changes,
			{ updatedAt },
			changed ? { body: plan, revision: Number(row.revision) + 1 } : {},
		);
		if (changed) onPresetChange(String(row.id));
		save();
		return json(summary(row));
	}
	return {
		// The transport owns and reseeds the same array used by Watch Folder.
		reset() {},
		async route(request: Request, url: URL): Promise<Response | undefined> {
			const method = request.method;
			const path = url.pathname.replace(/\/$/, "");
			if (method === "GET" && path.startsWith("/api/delivery-presets/")) {
				const spec = deliverySpec(
					decodeURIComponent(path.slice("/api/delivery-presets/".length)),
				);
				return spec ? json({ spec }) : missing();
			}
			if (method === "GET" && /^\/api\/sample-presets(?:\/|$)/.test(path)) {
				const { SAMPLE_PRESETS, samplePresetPlan } = await import(
					"@bitovp/core/presets"
				);
				if (path === "/api/sample-presets") return json(SAMPLE_PRESETS);
				const plan = samplePresetPlan(
					decodeURIComponent(path.slice("/api/sample-presets/".length)),
				);
				return plan ? json(plan) : missing();
			}
			const match = /^\/api\/presets(?:\/([^/]+))?$/.exec(path);
			if (!match) return;
			const id = match[1];
			if (!id) {
				if (method === "POST") return create(await readBody(request));
				if (method !== "GET") return fail(405, "Invalid template operation.");
				const kind = templateKindSchema.safeParse(
					url.searchParams.get("kind") ?? "FULL_PLAN",
				).data;
				if (!kind) return invalid();
				return json(templates.filter((row) => row.kind === kind).map(summary));
			}
			// Decode before looking up the row: two edits must compare against the
			// current value, including when another request deleted it in the meantime.
			const patch = method === "PATCH" ? await readBody(request) : null;
			const row = templates.find((item) => item.id === id);
			if (!row) return missing();
			if (method === "GET") return json({ ...row, ...summary(row) });
			if (patch) return update(row, patch);
			if (method === "DELETE") {
				if (inUse(id))
					return fail(409, "This template is in use by a watch rule.");
				templates.splice(templates.indexOf(row), 1);
				save();
				return new Response(null, { status: 204 });
			}
			return fail(405, "Invalid template operation.");
		},
	};
}
