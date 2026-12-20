import { DELIVERY_SPECS, planPresetSummaryWireSchema } from "@bitovp/core";
import { SAMPLE_PRESETS } from "@bitovp/core/presets";
import { describe, expect, it, vi } from "vitest";
import { liveSamples } from "@/app/presets/sample-search";
import {
	DEMO_LIVE_CHANNEL_ID,
	demoLivePlan,
	demoVodPlan,
	initialDemoRunId,
} from "./fixtures";
import { DEMO_RUNTIME_KEY } from "./runtime";
import { createDemoTransport } from "./transport";

const base = "/api/presets";
const channel = `/api/live-channels/${DEMO_LIVE_CHANNEL_ID}`;
const metrics = `${channel}/runs/${initialDemoRunId(DEMO_LIVE_CHANNEL_ID)}/metrics`;
const epoch = Date.parse("2026-12-20T01:00:00Z");
const time = (min: number) => new Date(epoch + 60000 * min).toISOString();
function fixture() {
	const data = new Map<string, string>();
	const assetFetch = vi.fn<typeof fetch>();
	const open = () =>
		createDemoTransport({
			now: () => epoch,
			assetFetch,
			storage: {
				getItem: (key) => data.get(key) ?? null,
				setItem: (key, value) => {
					data.set(key, value);
				},
				removeItem: (key) => {
					data.delete(key);
				},
			},
		});
	const demo = open();
	const get = async (path: string) => (await demo.fetch(path)).json();
	const call = (path: string, method: string, body?: unknown) =>
		demo.fetch(path, { method, body: body ? JSON.stringify(body) : undefined });
	return { open, demo, call, get, data, assetFetch };
}
describe("local presets", () => {
	it("lists the shared sample catalogue, and keeps delivery requirements separate from job templates", async () => {
		const { get, call, demo, assetFetch } = fixture();
		const samples = await get("/api/sample-presets");
		expect(samples).toEqual(SAMPLE_PRESETS);
		expect(samples.length + liveSamples.length).toBeGreaterThanOrEqual(66);
		for (const { name } of SAMPLE_PRESETS) {
			const response = await demo.fetch(`/api/sample-presets/${name}`);
			expect(response.ok, name).toBe(true);
		}
		expect((await demo.fetch("/api/sample-presets/missing")).status).toBe(404);
		for (const {
			id,
			name,
			description,
			category,
			plan,
			...spec
		} of DELIVERY_SPECS) {
			const response = await get(`/api/delivery-presets/${id}`);
			expect(response).toEqual({
				spec: { id, name, description, category, plan, ...spec },
			});
			const imported = await call(base, "POST", {
				name,
				description,
				category,
				plan,
				spec,
			});
			expect(imported.status).toBe(201);
			const item = await imported.json();
			expect(item.category).toBe(category);
			expect(item).not.toHaveProperty("body");
			expect(await get(`${base}/${item.id}`)).toMatchObject({
				name,
				category,
				spec: { constraints: spec.constraints },
			});
		}
		expect((await demo.fetch("/api/delivery-presets/unknown")).status).toBe(
			404,
		);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("updates a separate personal copy, checks stale edits and collisions, and protects the Watch template", async () => {
		const { get, call, open, demo, assetFetch } = fixture();
		const [initial] = await get(base);
		const seedPath = `${base}/${initial.id}`;
		expect(initial._count.watchRules).toBeGreaterThan(0);
		expect((await call(seedPath, "DELETE")).status).toBe(409);
		const seed = await get(seedPath);
		const input = { kind: seed.kind, name: "Personal copy", plan: seed.body };
		const copy = await (await call(base, "POST", input)).json();
		const path = `${base}/${copy.id}`;
		expect(planPresetSummaryWireSchema.parse(copy)).toMatchObject({
			name: input.name,
			revision: 1,
		});
		expect((await call(base, "POST", input)).status).toBe(409);
		expect(
			(
				await call(path, "PATCH", {
					name: seed.name,
					expectedUpdatedAt: copy.updatedAt,
				})
			).status,
		).toBe(409);
		const renamed = await (
			await call(path, "PATCH", {
				name: "Renamed",
				expectedUpdatedAt: copy.updatedAt,
			})
		).json();
		expect(renamed.revision).toBe(1);
		expect(renamed.updatedAt).not.toBe(copy.updatedAt);
		expect(
			(
				await call(path, "PATCH", {
					description: "Lost change",
					expectedUpdatedAt: copy.updatedAt,
				})
			).status,
		).toBe(409);
		const plan = { ...seed.body, name: "New output" };
		const updated = await call(path, "PATCH", {
			expectedUpdatedAt: renamed.updatedAt,
			plan,
		});
		expect(await updated.json()).toMatchObject({
			name: "Renamed",
			revision: 2,
		});
		expect(await (await open().fetch(path)).json()).toMatchObject({
			body: plan,
		});
		expect((await get(seedPath)).body).toEqual(seed.body);
		expect((await call(path, "DELETE")).status).toBe(204);
		expect((await open().fetch(path)).status).toBe(404);
		expect((await demo.fetch(seedPath)).status).toBe(200);
		expect(assetFetch).not.toHaveBeenCalled();
	});

	it("advances a linked Watch rule only when a compatible body actually changes", async () => {
		const { get, call, open } = fixture();
		const linked = "/api/watch-rules";
		const [initial] = await get(linked);
		const path = `${base}/${initial.presetId}`;
		const seed = await get(path);
		const edit = (plan: unknown, expectedUpdatedAt = seed.updatedAt) =>
			call(path, "PATCH", { expectedUpdatedAt, plan });
		const invalid = {
			...seed.body,
			inputs: [...seed.body.inputs, { ...seed.body.inputs[0], key: "spare" }],
		};
		expect((await edit(invalid)).status).toBe(422);
		expect(await get(path)).toEqual(seed);
		expect(await get(linked)).toEqual([initial]);
		const body = { ...seed.body, name: "New programme" };
		const saved = await (await edit(body)).json();
		expect(saved.revision).toBe(seed.revision + 1);
		const updated = await get(linked);
		expect(updated[0]).toMatchObject({
			presetRevision: saved.revision,
			configRevision: initial.configRevision + 1,
			syncVersion: initial.syncVersion + 1,
		});
		expect((await edit(body, saved.updatedAt)).ok).toBe(true);
		expect(await get(linked)).toEqual(updated);
		expect(await (await open().fetch(linked)).json()).toEqual(updated);
	});
	it("keeps VOD and Live namespaces distinct and stores no private inputs", async () => {
		const { get, demo, call, data, open } = fixture();
		const name = "Programme";
		const initial = await get(base);
		const vod = await call(base, "POST", { name, plan: demoVodPlan() });
		expect(vod.status).toBe(201);
		const live = await call(base, "POST", {
			kind: "LIVE_PLAN",
			name,
			plan: demoLivePlan(),
		});
		expect(live.status).toBe(201);
		const created = await live.json();
		expect(await get(`${base}?kind=LIVE_PLAN`)).toEqual([created]);
		expect(await get(base)).toHaveLength(initial.length + 1);
		const path = `${base}/${created.id}`;
		expect(
			(
				await call(path, "PATCH", {
					plan: demoVodPlan(),
					expectedUpdatedAt: created.updatedAt,
				})
			).status,
		).toBe(400);
		expect((await demo.fetch(`${base}?kind=bogus`)).status).toBe(400);
		const privateLink =
			"https://media.example.invalid/stream?token=sample-only";
		expect(
			(await call(base, "POST", { name: privateLink, plan: demoVodPlan() }))
				.status,
		).toBe(400);
		expect(
			(
				await call(path, "PATCH", {
					expectedUpdatedAt: created.updatedAt,
					description: privateLink,
				})
			).status,
		).toBe(400);
		expect(data.get(DEMO_RUNTIME_KEY)).not.toContain(privateLink);
		demo.reset();
		expect(await get(base)).toEqual(initial);
		expect((await open().fetch(path)).status).toBe(404);
	});
});

describe("simulated run measurements", () => {
	it("returns stable time-aligned series, headers and stopped historical windows for one channel only", async () => {
		const { demo, call, assetFetch } = fixture();
		const headers = { "x-bitovp-metrics-scope": "demo-live" };
		const query = new URLSearchParams({
			from: time(-30),
			to: time(0),
			metrics: "bit,seg,hls,key,corrupt,views,rebuf",
		});
		const path = `${metrics}?${query}`;
		const response = await demo.fetch(path, { headers });
		expect(response.status).toBe(200);
		expect(response.headers.get("x-bitovp-metrics-scope")).toBe("demo-live");
		const result = await response.json();
		expect(result.series).toHaveLength(7);
		for (const series of result.series) {
			expect(series.state).toBe("ok");
			expect(series.points.length).toBeGreaterThan(1);
			expect(series.points[0].at >= result.windowStart).toBe(true);
			expect(
				(series.points.at(-1).until ?? series.points.at(-1).at) <= result.to,
			).toBe(true);
		}
		expect(
			(
				await demo.fetch(path, {
					headers: { "x-bitovp-metrics-scope": "different" },
				})
			).status,
		).toBe(409);
		expect(
			(
				await demo.fetch(
					path.replace(
						initialDemoRunId(DEMO_LIVE_CHANNEL_ID),
						crypto.randomUUID(),
					),
				)
			).status,
		).toBe(404);
		expect((await demo.fetch(`${metrics}?metrics=unknown`)).status).toBe(400);
		await call(`${channel}/actions`, "POST", { action: "stop" });
		await call(`${channel}/actions`, "POST", { action: "start" });
		const old = await demo.fetch(metrics, { headers, method: "HEAD" });
		expect(old.status).toBe(200);
		expect(old.headers.get("x-bitovp-run-status")).toBe("STOPPED");
		expect(old.headers.get("x-bitovp-run-window-end")).toBe(time(0));
		expect((await (await demo.fetch(path)).json()).series).toEqual(
			result.series,
		);
		expect(assetFetch).not.toHaveBeenCalled();
	});
});
