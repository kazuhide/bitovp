import { PERCENTILE_MIN_N } from "@bitovp/core";
import { describe, expect, it, vi } from "vitest";
import { DEMO_ACCOUNT_ID, DEMO_BUCKET, DEMO_STORAGE_ID } from "./fixtures";
import { createDemoTransport } from "./transport";

const destination = "/api/settings/startup-probes";
const profiles = "/api/settings/startup-profiles";
const channels = "/api/live-channels";
const only = `${channels}?probes=only&limit=50`;
const designation = {
	credentialId: DEMO_STORAGE_ID,
	bitmovinAccountId: DEMO_ACCOUNT_ID,
	bucket: DEMO_BUCKET,
	prefix: "probes/startup/",
	abandonDeadlineMinutes: 8,
};
const batch = {
	regions: ["AWS_AP_NORTHEAST_1"],
	perRegion: 3,
	acknowledgeWorstCase: true,
};

function fixture() {
	let now = Date.UTC(2026, 4, 1);
	const storage = new Map<string, string>();
	const assetFetch = vi.fn<typeof fetch>();
	const open = () =>
		createDemoTransport({
			now: () => now,
			assetFetch,
			storage: {
				getItem: (key) => storage.get(key) ?? null,
				setItem: (key, value) => storage.set(key, value),
				removeItem: (key) => storage.delete(key),
			},
		});
	let tab = open();
	const call = (path: string, method = "GET", data?: unknown) =>
		tab.fetch(path, { method, body: JSON.stringify(data) });
	const get = async (path: string) => {
		const response = await call(path);
		expect(response.status).toBe(200);
		return response.json();
	};
	return {
		call,
		get,
		assetFetch,
		run: (value: unknown = batch) => call(`${destination}/run`, "POST", value),
		save: (value: unknown = designation) => call(destination, "PUT", value),
		reload: () => {
			tab = open();
		},
		reset: () => tab.reset(),
		advance: (days: number) => {
			now += days * 86400000;
		},
	};
}

describe("Pages startup probes", () => {
	it("keeps probe-only results empty until launch and separates them from normal channels after reload", async () => {
		const tab = fixture();
		const regular = (await tab.get(channels)).items;
		expect(regular.length).toBeGreaterThan(0);
		expect((await tab.get(only)).items).toEqual([]);
		expect((await tab.save()).ok).toBe(true);
		const response = await tab.run();
		expect(response.status).toBe(202);
		const { requestId, enqueued } = await response.json();
		expect(enqueued).toBe(true);
		const { items } = await tab.get(only);
		expect(items).toHaveLength(3);
		expect(new Set(items.map((row: { id: string }) => row.id)).size).toBe(3);
		tab.reload();
		expect(await tab.get(destination)).toMatchObject({ designation });
		expect((await tab.get(only)).items).toEqual(items);
		expect((await tab.get(channels)).items).toEqual(regular);
		expect((await tab.get(`${channels}?probes=exclude`)).items).toEqual(
			regular,
		);
		expect((await tab.get(`${channels}?probes=include`)).items).toHaveLength(
			regular.length + 3,
		);
		expect(
			(await tab.get(`${channels}?probes=only&status=RUNNING`)).items,
		).toEqual([]);
		for (const { id, name } of items) {
			expect(name).toContain(
				`probe-${requestId.slice(0, 8)}-${batch.regions[0]}-`,
			);
			expect(await tab.get(`${channels}/${id}`)).toMatchObject({
				id,
				name,
				status: "STOPPED",
				error: null,
				plan: {
					bitmovin: { cloudRegion: batch.regions[0] },
					outputs: [{ credentialId: DEMO_STORAGE_ID, bucket: DEMO_BUCKET }],
					liveManifests: [
						{ destination: { path: `${designation.prefix}${id}/` } },
					],
				},
				currentRun: { status: "STOPPED", queueSeconds: 14 },
			});
		}
		expect(await tab.get(`${profiles}?windowDays=7`)).toMatchObject({
			windowDays: 7,
			rows: [
				{
					source: "PROBE",
					region: batch.regions[0],
					profile: {
						n: 3,
						rawSeconds: [14, 14, 14],
						p50Seconds: null,
						p90Seconds: null,
					},
				},
			],
		});
		tab.reset();
		expect((await tab.get(only)).items).toEqual([]);
		expect((await tab.get(profiles)).rows).toEqual([]);
		expect(await tab.get(destination)).toEqual({ designation: null });
		expect(tab.assetFetch).not.toHaveBeenCalled();
	});
	it("restarts measured channels with the registered S3-compatible destination until removed", async () => {
		const tab = fixture();
		const { id } = await (
			await tab.call("/api/credentials", "POST", {
				provider: "GENERIC_S3",
				label: "Demo · Studio · GENERIC_S3",
			})
		).json();
		expect((await tab.save({ ...designation, credentialId: id })).ok).toBe(
			true,
		);
		expect((await tab.run()).status).toBe(202);
		tab.reload();
		const { items } = await tab.get(only);
		const path = `${channels}/${items[0].id}`;
		const start = () =>
			tab.call(`${path}/actions`, "POST", { action: "start" });
		expect((await start()).ok).toBe(true);
		const { plan } = await tab.get(path);
		expect(plan.outputs).toMatchObject([
			{ credentialId: id, kind: "GENERIC_S3" },
		]);
		expect(
			(await tab.call(`${path}/actions`, "POST", { action: "stop" })).ok,
		).toBe(true);
		await tab.save();
		const remove = () => tab.call(`/api/credentials/${id}`, "DELETE");
		expect((await remove()).status).toBe(409);
		for (const item of items) {
			expect((await tab.call(`${channels}/${item.id}`, "DELETE")).ok).toBe(
				true,
			);
		}
		expect((await remove()).ok).toBe(true);
		expect((await tab.call(channels, "POST", { plan })).status).toBe(422);
	});
	it("retains a designated connection until replaced and only accepts recoverable prefixes", async () => {
		const tab = fixture();
		const connection = await tab.call("/api/credentials", "POST", {
			provider: "GENERIC_S3",
			label: "Demo · Studio · GENERIC_S3",
		});
		const { id } = await connection.json();
		const remove = () => tab.call(`/api/credentials/${id}`, "DELETE");
		expect((await tab.save({ ...designation, credentialId: id })).ok).toBe(
			true,
		);
		tab.reload();
		expect((await remove()).status).toBe(409);
		const long = "a".repeat(512);
		const response = await tab.save({ ...designation, prefix: long });
		const current = (await tab.get(destination)).designation;
		expect(response.ok).toBe(true);
		expect(current.prefix).toBe(`${long}/`);
		expect((await tab.save()).ok).toBe(true);
		expect((await remove()).ok).toBe(true);
	});
	it("aggregates distinct regions from the bounded sample history, even after deleting a probe", async () => {
		const tab = fixture();
		await tab.save();
		expect(
			(
				await tab.run({
					...batch,
					regions: ["AUTO", "AWS_EU_WEST_1"],
					perRegion: 2,
				})
			).status,
		).toBe(202);
		const { items } = await tab.get(only);
		expect(items).toHaveLength(4);
		expect((await tab.call(`${channels}/${items[0].id}`, "DELETE")).ok).toBe(
			true,
		);
		tab.reload();
		expect((await tab.get(only)).items).toHaveLength(3);
		tab.advance(8);
		expect((await tab.get(`${profiles}?windowDays=7`)).rows).toEqual([]);
		const profiles30 = await tab.get(profiles);
		expect(profiles30.windowDays).toBe(30);
		expect(profiles30.rows).toHaveLength(2);
		for (const region of ["AUTO", "AWS_EU_WEST_1"]) {
			expect(profiles30.rows).toContainEqual(
				expect.objectContaining({
					source: "PROBE",
					region,
					profile: expect.objectContaining({ n: 2 }),
				}),
			);
		}
	});
	it("requires a valid sample destination and acknowledgement and refuses an oversized batch atomically", async () => {
		const tab = fixture();
		expect((await tab.run()).status).toBe(422);
		expect(
			(await tab.save({ ...designation, credentialId: crypto.randomUUID() }))
				.status,
		).toBe(422);
		expect((await tab.save({ ...designation, prefix: "   " })).status).toBe(
			400,
		);
		expect(
			(await tab.save({ ...designation, prefix: "probes/startup" })).ok,
		).toBe(true);
		expect((await tab.get(destination)).designation).toEqual(designation);
		for (const invalid of [
			{ acknowledgeWorstCase: false },
			{ perRegion: 11 },
			{ regions: ["UNKNOWN"] },
		]) {
			expect((await tab.run({ ...batch, ...invalid })).status).toBe(400);
		}
		expect((await tab.call(`${channels}?probes=unknown`)).status).toBe(400);
		expect((await tab.call(`${profiles}?windowDays=0`)).status).toBe(400);
		expect(
			(
				await tab.run({
					...batch,
					regions: ["AWS", "AUTO", "EUROPE"],
					perRegion: 10,
				})
			).status,
		).toBe(409);
		expect((await tab.get(only)).items).toEqual([]);
		expect((await tab.get(profiles)).rows).toEqual([]);
		expect(tab.assetFetch).not.toHaveBeenCalled();
	});
	it("uses the core percentile threshold for successive batches", async () => {
		const tab = fixture();
		await tab.save();
		for (let i = 0; i < PERCENTILE_MIN_N; i += 10)
			expect((await tab.run({ ...batch, perRegion: 10 })).ok).toBe(true);
		tab.reload();
		expect((await tab.get(profiles)).rows).toMatchObject([
			{ profile: { n: PERCENTILE_MIN_N, p50Seconds: 14, p90Seconds: 14 } },
		]);
	});
});
