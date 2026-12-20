import { describe, expect, it, vi } from "vitest";
import { DEMO_ACCOUNT_ID, DEMO_BUCKET, DEMO_STORAGE_ID } from "./fixtures";
import { createDemoRuntime, DEMO_RUNTIME_KEY } from "./runtime";
import {
	DEMO_OUTPUT_ID,
	DEMO_RULE_ID,
	DEMO_TEMPLATE_ID,
} from "./settings-routes";
import { createDemoTransport } from "./transport";

function tab(now = Date.now) {
	const data = new Map<string, string>();
	const storage = {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, v: string) => data.set(key, v),
		removeItem: (key: string) => data.delete(key),
	};
	const assetFetch = vi.fn<typeof fetch>();
	const open = () => createDemoTransport({ storage, assetFetch, now });
	const transport = open();
	const call = (path: string, method = "GET", value?: unknown) =>
		transport.fetch(path, { method, body: JSON.stringify(value) });
	return { data, open, transport, call, assetFetch, storage };
}
describe("demo controls", () => {
	it("shares one deterministic clock, publishes transitions and cancels timers on reset", () => {
		vi.useFakeTimers();
		try {
			const publish = vi.fn();
			const created = Date.now();
			const runtime = createDemoRuntime({ publish });
			runtime.notify("qc");
			expect(runtime.stage(created)).toBe(0);
			vi.advanceTimersByTime(800);
			expect(runtime.stage(created)).toBe(1);
			vi.advanceTimersByTime(1000);
			expect(runtime.stage(created)).toBe(2);
			expect(publish).toHaveBeenCalledTimes(3);
			runtime.notify("live", "one");
			runtime.reset();
			vi.runAllTimers();
			expect(publish).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});
	it("restores only this tab, ignores broken state and clears all switches", () => {
		const { open, transport, data } = tab();
		transport.runtime.setFlags({ gpu: false, qcVmaf: false });
		expect(open().runtime.flags()).toEqual({ gpu: false, qcVmaf: false });
		expect(tab().transport.runtime.gpu()).toBe(true);
		transport.reset();
		expect(data.size).toBe(0);
		data.set(DEMO_RUNTIME_KEY, "{");
		expect(open().runtime.flags()).toEqual({ gpu: true, qcVmaf: true });
	});
	it("keeps the key inventory free of values, makes a fake reveal and reuses a reservation", async () => {
		const { call, data, assetFetch } = tab();
		const path = "/api/live/stream-keys";
		const body = { bitmovinAccountId: DEMO_ACCOUNT_ID };
		const params = `?bitmovinAccountId=${DEMO_ACCOUNT_ID}`;
		const made = await (
			await call(path, "POST", {
				...body,
				streamKey: { name: "studio", value: "sample-never-store" },
			})
		).json();
		expect(made.value).toBeUndefined();
		expect((await (await call(path + params)).json()).items[0]).toEqual(made);
		expect(
			await (
				await call(path, "POST", {
					...body,
					mode: "inspectForLive",
					streamKeyId: made.id,
				})
			).json(),
		).toEqual(made);
		expect(
			(await (await call(`${path}/${made.id}${params}`)).json()).value,
		).toMatch(/^demo-only-/);
		expect([...data.values()].join("")).not.toMatch(
			/sample-never-store|demo-only-/,
		);
		expect((await call(`${path}/${made.id}${params}`, "DELETE")).ok).toBe(true);
		expect(assetFetch).not.toHaveBeenCalled();
	});
	it("requires a current approval, blocks paused and repeated submissions, and links one VOD job", async () => {
		const { call, open, assetFetch } = tab();
		const path = `/api/watch-rules/${DEMO_RULE_ID}`;
		const detail = await (await call(`${path}?held=1`)).json();
		expect(detail.objects).toHaveLength(1);
		const objectId = detail.objects[0].id;
		const approve = `${path}/objects/${objectId}/approve-revision`;
		const approval = { expectedAcceptedRevision: 1, approvedConfigRevision: 2 };
		expect((await call(`${path}/re-arm`, "POST", { objectId })).status).toBe(
			409,
		);
		const diff = await (await call(`${path}/revisions?from=1&to=2`)).json();
		expect(diff.from.outputBasePrefix).not.toEqual(diff.to.outputBasePrefix);
		await call(path, "PATCH", { enabled: false });
		expect((await call(approve, "POST", approval)).status).toBe(409);
		expect((await call(`${path}/simulate`, "POST", {})).status).toBe(409);
		await call(path, "PATCH", { enabled: true });
		await call(path, "PATCH", { extensions: ["mov"] });
		expect((await call(approve, "POST", approval)).status).toBe(409);
		expect(
			(await call(approve, "POST", { ...approval, approvedConfigRevision: 3 }))
				.status,
		).toBe(422);
		await call(path, "PATCH", { extensions: ["mp4"] });
		const attempts = await Promise.all(
			[1, 2].map(() =>
				call(approve, "POST", { ...approval, approvedConfigRevision: 4 }),
			),
		);
		expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
		const restored = open();
		const updated = await (await restored.fetch(path)).json();
		const object = updated.objects.find(
			(r: { id: string }) => r.id === objectId,
		);
		expect(object).toMatchObject({
			state: "SUBMITTED",
			acceptedConfigRevision: 4,
			holdReason: null,
		});
		expect(
			(await restored.fetch(`/api/encoding-jobs/${object.encodingJob.id}`)).ok,
		).toBe(true);
		expect(updated.syncVersion).toBe(updated.syncedVersion);
		restored.reset();
		expect(
			(await (await restored.fetch(`${path}?held=1`)).json()).objects,
		).toHaveLength(1);
		expect(assetFetch).not.toHaveBeenCalled();
	});
	it("blocks a second re-arm from any older receipt while its object is busy, then allows terminal or deleted jobs", async () => {
		let now = Date.parse("2026-12-20T00:00:00Z");
		const { call, transport } = tab(() => now);
		const path = `/api/watch-rules/${DEMO_RULE_ID}`;
		const objects = async () => (await (await call(path)).json()).objects;
		const original = (await objects()).find(
			(row: { state: string }) => row.state === "SUBMITTED",
		);
		const rearm = (objectId: string = original.id) =>
			call(`${path}/re-arm`, "POST", { objectId });
		const created = await (await rearm()).json();
		const job = `/api/encoding-jobs/${created.encodingJobId}`;
		for (const status of ["QUEUED", "RUNNING"]) {
			expect((await objects())[0].encodingJob.status).toBe(status);
			const duplicate = await rearm();
			expect(duplicate.status).toBe(409);
			expect(await duplicate.json()).toMatchObject({
				code: "WATCH_OBJECT_BUSY",
			});
			expect(await objects()).toHaveLength(3);
			now += 1500;
		}
		expect((await call(`${job}/cancel`, "POST", {})).ok).toBe(true);
		expect((await objects())[0].encodingJob.status).toBe("CANCELED");
		expect((await rearm(created.id)).ok).toBe(true);
		now += 8000;
		expect((await rearm()).ok).toBe(true);
		expect((await call(job, "DELETE")).ok).toBe(true);
		now += 8000;
		expect(
			(await objects()).find((row: { id: string }) => row.id === created.id)
				.encodingJob,
		).toBeNull();
		expect((await rearm(created.id)).ok).toBe(true);
		transport.reset();
	});
	it.each([
		"POLL",
		"AWS_S3_EVENT",
	])("adds, edits, feeds and removes a %s rule", async (triggerMode) => {
		const { call } = tab();
		const path = "/api/watch-rules";
		const input = {
			name: "test-ingest",
			triggerMode,
			credentialId: DEMO_STORAGE_ID,
			bucket: DEMO_BUCKET,
			prefix: "samples/",
			extensions: ["mp4"],
			presetId: DEMO_TEMPLATE_ID,
			outputLocationPresetId: DEMO_OUTPUT_ID,
			outputPrefixTemplate: "{basename}/{uuid}",
		};
		const rule = await (await call(path, "POST", input)).json();
		expect(rule.awsManagedEventRouting).toBe(triggerMode === "AWS_S3_EVENT");
		const item = `${path}/${rule.id}`;
		expect(
			(await call(item, "PATCH", { outputPrefixTemplate: "x/{uuid}" })).ok,
		).toBe(true);
		expect(
			(await (await call(`${item}/simulate`, "POST", {})).json()).encodingJobId,
		).toBeTruthy();
		expect((await call(item, "DELETE")).ok).toBe(true);
		expect((await call(item)).status).toBe(404);
	});
	it.each([
		[
			"dns-mappings",
			{ dnsMapping: { encodingId: crypto.randomUUID(), subdomain: "test" } },
		],
		[
			"standby-pools",
			{ pool: { name: "demo", targetPoolSize: 1, encodingTemplate: "{}" } },
		],
	] as const)("changes only the simulated %s collection", async (name, body) => {
		const { call } = tab();
		const path = `/api/live/${name}`;
		const made = await (
			await call(path, "POST", { ...body, bitmovinAccountId: DEMO_ACCOUNT_ID })
		).json();
		expect(made.id).toBeTruthy();
		expect((await (await call(path)).json()).items).toContainEqual(made);
		expect((await call(`${path}/${made.id}`, "DELETE")).ok).toBe(true);
		expect((await (await call(path)).json()).items).not.toContainEqual(made);
	});
});
