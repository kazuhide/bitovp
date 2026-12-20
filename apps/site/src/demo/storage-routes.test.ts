import { mapDestinations } from "@bitovp/core";
import { describe, expect, it, vi } from "vitest";
import { CREATE_REQUEST_DIGEST_HEADER } from "@/lib/creation-submission-contract";
import { creationIntentDigest } from "@/lib/creation-submission-digest";
import {
	DEMO_BUCKET,
	DEMO_GENERIC_S3_ID,
	DEMO_STORAGE_ID,
	DEMO_VOD_SAMPLE_KEY,
	demoLivePlan,
	demoVodPlan,
} from "./fixtures";
import { csvDocument, sampleCsv } from "./intake-samples";
import { DEMO_RUNTIME_KEY } from "./runtime";
import {
	DEMO_OUTPUT_ID,
	DEMO_RULE_ID,
	DEMO_TEMPLATE_ID,
} from "./settings-routes";
import { selectedSource } from "./storage-handoff";
import { createDemoTransport, DEMO_STORAGE_KEY } from "./transport";
import { additionalStorageIds, DEMO_VOD_SAMPLES } from "./vod-input-samples";

function browser() {
	const state = new Map<string, string>();
	const assetFetch = vi.fn<typeof fetch>();
	let now = Date.UTC(2026, 0, 1);
	const open = () =>
		createDemoTransport({
			now: () => now,
			storage: {
				getItem: (key) => state.get(key) ?? null,
				setItem: (key, value) => state.set(key, value),
				removeItem: (key) => state.delete(key),
			},
			assetFetch,
		});
	let tab = open();
	function call(
		path: string,
		method = "GET",
		input?: unknown,
		headers?: Record<string, string>,
	) {
		return tab.fetch(path, { method, body: JSON.stringify(input), headers });
	}
	async function get(path: string) {
		const response = await call(path);
		expect(response.status).toBe(200);
		return response.json();
	}
	return {
		get,
		call,
		assetFetch,
		state,
		source: (alias: string) => selectedSource(alias, tab.runtime),
		reload() {
			tab = open();
		},
		reset() {
			tab.reset();
		},
		tick(ms: number) {
			now += ms;
		},
	};
}

const credentialId = DEMO_STORAGE_ID;
const bucket = DEMO_BUCKET;
const objectKey = DEMO_VOD_SAMPLES[0].key;
const target = { credentialId, bucket, objectKey };

const register = async (tab: ReturnType<typeof browser>, name = "Studio") => {
	const created = await tab.call("/api/credentials", "POST", {
		label: `Demo · ${name} · GENERIC_S3`,
		provider: "GENERIC_S3",
	});
	expect(created.status).toBe(201);
	return (await created.json()).id as string;
};

function withGenericOutput(
	plan: ReturnType<typeof demoVodPlan | typeof demoLivePlan>,
	credentialId: string,
) {
	return {
		...plan,
		outputs: plan.outputs.map(({ key }) => ({
			key,
			kind: "GENERIC_S3",
			bucket,
			credentialId,
		})),
	};
}

describe("additional sample storage connections", () => {
	it("maps only active aliases to the selected input and keeps the connection on a submitted job", async () => {
		const tab = browser();
		expect(tab.source("studio-s3")?.plan.inputs[0]).toMatchObject({
			credentialId: DEMO_STORAGE_ID,
		});
		expect(tab.source("studio-generic")?.plan.inputs[0]).toMatchObject({
			credentialId: DEMO_GENERIC_S3_ID,
		});
		const alias = "studio-generic-1";
		expect(tab.source(alias)).toBeUndefined();
		const id = await register(tab);
		tab.reload();
		expect(tab.source(id)).toBeUndefined();
		expect(tab.source("studio-generic-2")).toBeUndefined();
		expect(tab.source("studio-generic-01")).toBeUndefined();
		expect(tab.source(`${alias}/other.mp4`)).toBeUndefined();
		const copied = tab.source(alias);
		expect(copied).toMatchObject({
			id: alias,
			plan: {
				inputs: [{ credentialId: id, kind: "GENERIC_S3", bucket }],
				ingest: expect.arrayContaining([
					expect.objectContaining({ inputPath: DEMO_VOD_SAMPLES[1].key }),
				]),
			},
		});
		const created = await tab.call("/api/encoding-jobs", "POST", {
			plan: copied?.plan,
		});
		expect(created.ok).toBe(true);
		const job = await tab.get(
			`/api/encoding-jobs/${(await created.json()).id}`,
		);
		expect(job.plan.inputs[0].credentialId).toBe(id);
		expect((await tab.call(`/api/credentials/${id}`, "DELETE")).status).toBe(
			409,
		);
		expect(tab.assetFetch).not.toHaveBeenCalled();
	});
	it("refuses an exported VOD plan after its sample connection is retired", async () => {
		const tab = browser();
		const id = await register(tab);
		const plan = tab.source("studio-generic-1")?.plan;
		expect(plan?.inputs[0]).toMatchObject({ credentialId: id });
		expect((await tab.call(`/api/credentials/${id}`, "DELETE")).ok).toBe(true);
		tab.reload();
		const path = "/api/encoding-jobs";
		const before = tab.state.get(DEMO_STORAGE_KEY);
		expect((await tab.call(path, "POST", { plan })).status).toBe(422);
		expect(tab.state.get(DEMO_STORAGE_KEY)).toBe(before);
		expect(
			(
				await tab.call(path, "POST", {
					plan: tab.source("studio-generic")?.plan,
				})
			).status,
		).toBe(201);
	});
	it("allows reading older receipts but blocks reruns when the connection registry was lost", async () => {
		const tab = browser();
		await register(tab);
		const plan = tab.source("studio-generic-1")?.plan;
		const path = "/api/encoding-jobs";
		const submit = () =>
			tab.call(path, "POST", { plan }, { "Idempotency-Key": "studio" });
		const { id } = await (await submit()).json();
		tab.tick(8000);
		// The tab can exhaust the independent operations store while retaining jobs.
		tab.state.delete(DEMO_RUNTIME_KEY);
		tab.reload();
		expect(await tab.get(`${path}/${id}`)).toMatchObject({
			status: "FINISHED",
		});
		expect(await (await submit()).json()).toEqual({ id });
		const before = tab.state.get(DEMO_STORAGE_KEY);
		expect(
			(await tab.call(`${path}/${id}/re-run-as-new`, "POST", {})).status,
		).toBe(400);
		expect(tab.state.get(DEMO_STORAGE_KEY)).toBe(before);
	});
	it.each([
		["/api/encoding-jobs", demoVodPlan],
		["/api/live-channels", demoLivePlan],
	] as const)("rejects only unavailable extra storage outputs on %s", async (path, buildPlan) => {
		const tab = browser();
		const plan = buildPlan();
		const unavailable = additionalStorageIds[1];
		if (!unavailable) throw new Error("Missing second connection slot");
		const id = await register(tab);
		expect(
			(await tab.call(path, "POST", { plan: withGenericOutput(plan, id) }))
				.status,
		).toBe(201);
		const before = tab.state.get(DEMO_STORAGE_KEY);
		expect(
			(
				await tab.call(path, "POST", {
					plan: withGenericOutput(plan, unavailable),
				})
			).status,
		).toBe(422);
		expect(tab.state.get(DEMO_STORAGE_KEY)).toBe(before);
	});
	it("permits stopping a Live channel but refuses fresh runs after connection loss", async () => {
		const tab = browser();
		const path = "/api/live-channels";
		const plan = withGenericOutput(demoLivePlan(), await register(tab));
		const { id } = await (await tab.call(path, "POST", { plan })).json();
		tab.tick(2500);
		tab.state.delete(DEMO_RUNTIME_KEY);
		tab.reload();
		const action = (action: string) =>
			tab.call(`${path}/${id}/actions`, "POST", { action });
		const running = tab.state.get(DEMO_STORAGE_KEY);
		expect((await action("restart")).status).toBe(422);
		expect(tab.state.get(DEMO_STORAGE_KEY)).toBe(running);
		expect((await action("stop")).ok).toBe(true);
		expect(await tab.get(`${path}/${id}`)).toMatchObject({ status: "STOPPED" });
		const stopped = tab.state.get(DEMO_STORAGE_KEY);
		expect((await action("start")).status).toBe(422);
		expect(tab.state.get(DEMO_STORAGE_KEY)).toBe(stopped);
		expect((await tab.call(`${path}/${id}`, "DELETE")).ok).toBe(true);
	});
	it("protects saved locations and active inspections and retires deleted slots until reset", async () => {
		const tab = browser();
		const id = await register(tab);
		const remove = () => tab.call(`/api/credentials/${id}`, "DELETE");
		const preset = {
			credentialId: id,
			bucket,
			label: "Studio",
			role: "OUTPUT",
			prefix: "live/studio/",
		};
		const output = await tab.call("/api/storage-presets", "POST", preset);
		expect(output.status).toBe(201);
		tab.reload();
		expect((await remove()).status).toBe(409);
		expect(
			(
				await tab.call(
					`/api/storage-presets/${(await output.json()).id}`,
					"DELETE",
				)
			).ok,
		).toBe(true);
		const input = { ...target, credentialId: id };
		const path = "/api/storage-inspections";
		const inspected = await tab.call(path, "POST", input);
		expect(inspected.status).toBe(202);
		expect((await remove()).status).toBe(409);
		tab.tick(1800);
		expect((await remove()).ok).toBe(true);
		tab.reload();
		const next = await register(tab, "News");
		expect(next).not.toBe(id);
		expect(tab.source("harbor-generic-1")).toBeUndefined();
		expect(tab.source("harbor-generic-2")?.plan.inputs[0]).toMatchObject({
			credentialId: next,
		});
		expect(
			(await tab.call(`/api/credentials/${id}/storage/buckets`)).status,
		).toBe(404);
		expect(
			(await tab.call(`${path}/${(await inspected.json()).id}`)).status,
		).toBe(404);
		expect((await tab.call(path, "POST", input)).status).toBe(404);
		expect(
			(await tab.call("/api/storage-presets", "POST", preset)).status,
		).toBe(422);
		expect(
			await tab.get(
				`${path}?${new URLSearchParams({ ...target, credentialId: next, history: "1" })}`,
			),
		).toEqual({ latest: null, history: [] });
		tab.reset();
		expect(tab.source("harbor-generic-2")).toBeUndefined();
		expect(await register(tab)).toBe(id);
	});
	it("allocates distinct slots for concurrent additions and refuses to wrap after exhaustion", async () => {
		const tab = browser();
		const ids = await Promise.all([register(tab), register(tab, "News")]);
		expect(new Set(ids).size).toBe(2);
		for (const id of additionalStorageIds) {
			if (!ids.includes(id)) expect(await register(tab)).toBe(id);
			expect((await tab.call(`/api/credentials/${id}`, "DELETE")).ok).toBe(
				true,
			);
		}
		tab.reload();
		expect(
			(
				await tab.call("/api/credentials", "POST", {
					label: "Demo · Studio · GENERIC_S3",
					provider: "GENERIC_S3",
				})
			).status,
		).toBe(409);
	});
});

describe("Pages sample storage", () => {
	it("walks real folder boundaries, recursively filters and preserves the old exact path", async () => {
		const { get, call, assetFetch } = browser();
		const root = `/api/credentials/${credentialId}/storage/objects?bucket=${bucket}`;
		expect(await get(root)).toEqual({
			prefixes: ["encodings/", "live/", "samples/"],
			objects: [],
		});
		expect(await get(`${root}&prefix=live/`)).toMatchObject({
			prefixes: ["live/studio/"],
			objects: [],
		});
		expect(await get(`${root}&search=STUDIO&ext=.MP4`)).toMatchObject({
			scan: { complete: true, scannedObjects: 6 },
			prefixes: [],
			objects: [{ key: DEMO_VOD_SAMPLES[1].key }],
		});
		expect((await get(`${root}&prefix=samples/`)).objects).toHaveLength(6);
		expect(await get(`${root}&prefix=${DEMO_VOD_SAMPLE_KEY}`)).toMatchObject({
			objects: [{ key: DEMO_VOD_SAMPLE_KEY }],
		});
		expect((await call(`${root}x`)).status).toBe(404);
		expect(assetFetch).not.toHaveBeenCalled();
	});
	it("projects probe state and audio copy proof scoped to the selected object and provider", async () => {
		const tab = browser();
		const path = "/api/storage-inspections";
		const query = (id = credentialId) =>
			`${path}?${new URLSearchParams({ ...target, credentialId: id, history: "1" })}`;
		expect(await tab.get(query())).toEqual({ latest: null, history: [] });
		const submit = await tab.call(path, "POST", {
			...target,
			verifyAudioCopy: true,
		});
		expect(submit.status).toBe(202);
		const initial = await submit.json();
		expect(initial).toMatchObject({ status: "PENDING", probe: null });
		tab.tick(800);
		expect(await tab.get(`${path}/${initial.id}`)).toMatchObject({
			status: "RUNNING",
		});
		tab.tick(1000);
		tab.reload();
		expect(await tab.get(query())).toMatchObject({
			history: [{ status: "FINISHED", id: initial.id }],
			latest: {
				verifiedCredentialId: credentialId,
				verifiedAudioTracks: [{ position: 0, sourceCodec: "AAC" }],
				probe: {
					streams: [{ codec_name: "h264", width: 1920 }, { codec_name: "aac" }],
				},
			},
		});
		expect(await tab.get(query(DEMO_GENERIC_S3_ID))).toEqual({
			latest: null,
			history: [],
		});
		expect(
			(await tab.call(path, "POST", { ...target, objectKey: "private.mp4" }))
				.status,
		).toBe(404);
		tab.reset();
		expect(await tab.get(query())).toEqual({ latest: null, history: [] });
		expect(tab.assetFetch).not.toHaveBeenCalled();
	});
	it("requires a compatible Watch input and restores the default destination after reset", async () => {
		const tab = browser();
		const path = "/api/watch-rules";
		const rule = `${path}/${DEMO_RULE_ID}`;
		const mismatch = await tab.call(path, "POST", {
			name: "generic-source",
			credentialId: DEMO_GENERIC_S3_ID,
			bucket,
			prefix: "samples/",
			presetId: DEMO_TEMPLATE_ID,
			outputLocationPresetId: DEMO_OUTPUT_ID,
			outputPrefixTemplate: "watch/{uuid}",
		});
		expect(mismatch.status).toBe(422);
		expect((await tab.call(rule, "DELETE")).ok).toBe(true);
		expect(
			(await tab.call(`/api/storage-presets/${DEMO_OUTPUT_ID}`, "DELETE")).ok,
		).toBe(true);
		tab.reset();
		expect(await tab.get(rule)).toMatchObject({
			outputCredentialId: DEMO_STORAGE_ID,
			outputBasePrefix: "encodings/",
		});
	});
	it("registers a destination, rejects input shortcuts and binds the current output to Watch submission", async () => {
		const tab = browser();
		const path = "/api/storage-presets";
		const rule = `/api/watch-rules/${DEMO_RULE_ID}`;
		const [source] = await tab.get(path);
		const assign = (id: string) =>
			tab.call(rule, "PATCH", { outputLocationPresetId: id });
		expect((await assign(source.id)).status).toBe(422);
		const output = {
			credentialId: DEMO_GENERIC_S3_ID,
			bucket,
			label: "Studio",
			role: "OUTPUT",
			prefix: "live/studio/",
		};
		const created = await tab.call(path, "POST", output);
		expect(created.status).toBe(201);
		const { id } = await created.json();
		expect((await assign(id)).ok).toBe(true);
		tab.reload();
		expect(await tab.get(rule)).toMatchObject({
			outputLocationPresetId: id,
			outputBasePrefix: output.prefix,
			outputCredentialId: DEMO_GENERIC_S3_ID,
		});
		const job = await (await tab.call(`${rule}/simulate`, "POST", {})).json();
		const { plan } = await tab.get(`/api/encoding-jobs/${job.encodingJobId}`);
		expect(plan.outputs[0]).toMatchObject({
			credentialId: DEMO_GENERIC_S3_ID,
			kind: "GENERIC_S3",
			bucket,
		});
		expect(JSON.stringify(plan)).toContain("live/studio/watch/studio-ingest/");
		expect((await tab.call(`${path}/${id}`, "DELETE")).status).toBe(409);
		expect((await assign(DEMO_OUTPUT_ID)).ok).toBe(true);
		expect((await tab.call(`${path}/${id}`, "DELETE")).ok).toBe(true);
		expect((await assign(id)).status).toBe(422);
		const signed = "s3://demo.invalid/asset?X-Amz-Signature=sample";
		expect(
			(await tab.call(path, "POST", { ...output, prefix: signed })).status,
		).toBe(422);
		expect([...tab.state.values()].join("")).not.toContain(signed);
		expect(tab.assetFetch).not.toHaveBeenCalled();
	});
});

const seed = "0123456789abcdef0123456789abcdef";
const batch = {
	format: "JSON",
	document: csvDocument(sampleCsv),
	defaultTemplateId: DEMO_TEMPLATE_ID,
	aisaSelection: "FLAGGED",
	seed,
};
const pricing = {
	monthlyRepeats: 1,
	aisaBilling: "CONTRACT",
	paygAisaAllowanceMinutes: 0,
};
const path = "/api/work-orders";
describe("Pages work orders", () => {
	it("preserves quoted fields and rejects malformed, formula and unsupported CSV", () => {
		const quoted = 'id,name,source\r\nA,"Two, ""quotes""\nmore",clip.mp4\r\n';
		expect(JSON.parse(csvDocument(quoted) ?? "null")).toEqual({
			orders: [{ id: "A", name: 'Two, "quotes"\nmore', source: "clip.mp4" }],
		});
		for (const csv of [
			'id,source\n1,"open',
			'id,source\n1,"close"x',
			"id,source,id\n1,clip,1",
			"id,source\n1,clip,more",
			"id,source\n1,=formula",
			"id,source,__proto__\n1,clip,x",
		]) {
			expect(csvDocument(csv)).toBeUndefined();
		}
	});
	it("compiles five catalog orders without submission, rejects a sixth and excludes unknown media", async () => {
		const tab = browser();
		const preview = (document: string) =>
			tab.call(path, "POST", { ...batch, document, pricing });
		const rows = Array.from({ length: 5 }, (_, i) => ({
			id: `job${i}`,
			source: objectKey,
		}));
		const result = await (await preview(JSON.stringify(rows))).json();
		expect(result.rows).toHaveLength(5);
		for (const row of result.rows) {
			expect(row.errors).toEqual([]);
			expect(row.operationCount).toBeGreaterThan(0);
			expect(row.launchDigest).toMatch(/^[a-f0-9]{64}$/);
		}
		const tooMany = await preview(
			JSON.stringify([...rows, { id: "six", source: objectKey }]),
		);
		expect(tooMany.status).toBe(400);
		expect((await tooMany.json()).details.code).toBe("ORDER_COUNT");
		const missing = await (
			await preview(JSON.stringify([{ id: "test", source: "private.mp4" }]))
		).json();
		expect(missing.rows[0].errors).toContain("DEMO_SAMPLE_REQUIRED");
		expect(missing.rows[0].launchDigest).toBeUndefined();
		expect(tab.assetFetch).not.toHaveBeenCalled();
	});
	it("withholds launch digests for imported work orders using a deleted sample input", async () => {
		const tab = browser();
		const id = await register(tab);
		const copied = tab.source("studio-generic-1");
		if (!copied) throw new Error("Missing sample plan");
		expect((await tab.call(`/api/credentials/${id}`, "DELETE")).ok).toBe(true);
		const saved = await tab.call("/api/presets", "POST", {
			name: "Imported studio",
			plan: mapDestinations(copied.plan, (dest) => ({
				...dest,
				acl: "PRIVATE",
			})),
		});
		expect(saved.status).toBe(201);
		const preview = await tab.call(path, "POST", {
			...batch,
			pricing,
			defaultTemplateId: (await saved.json()).id,
		});
		const { rows } = await preview.json();
		expect(rows[0].errors).toContain("DEMO_SAMPLE_REQUIRED");
		expect(rows[0].launchDigest).toBeUndefined();
	});
	it("keeps public output ACLs ineligible, even on a registered VOD template", async () => {
		const tab = browser();
		const saved = await tab.call("/api/presets", "POST", {
			name: "Public output",
			plan: demoVodPlan(),
		});
		expect(saved.status).toBe(201);
		const { id } = await saved.json();
		const preview = await tab.call(path, "POST", {
			...batch,
			pricing,
			defaultTemplateId: id,
		});
		const { rows } = await preview.json();
		expect(rows[0].errors).toContain("PUBLIC_READ");
		expect(rows[0].launchDigest).toBeUndefined();
	});
	it("holds a sibling when a queued job has no fresh confirmation", async () => {
		const tab = browser();
		await tab.call(path, "POST", { ...batch, operation: "OPEN_BATCH" });
		const { rows } = await (
			await tab.call(path, "POST", { ...batch, pricing })
		).json();
		async function submit(index: number, confirmedEnqueues?: string[]) {
			const { id, launchDigest: digest } = rows[index];
			const key = await creationIntentDigest({ seed, id });
			return tab.call(
				path,
				"POST",
				{
					...batch,
					pricing,
					managedBatch: true,
					confirmedEnqueues,
					submit: { id, digest },
				},
				{ "Idempotency-Key": key },
			);
		}
		const receipt = await (await submit(0)).json();
		expect(receipt.status).toBe("QUEUED");
		expect((await submit(1)).status).toBe(409);
		expect((await submit(1, [receipt.id])).status).toBe(201);
	});
	it("reuses a batch, blocks stale previews and restores the two jobs without re-enqueuing or saving documents", async () => {
		const tab = browser();
		const open = async (proposal = seed) =>
			(
				await tab.call(path, "POST", {
					...batch,
					seed: proposal,
					operation: "OPEN_BATCH",
				})
			).json();
		expect(await open()).toEqual({ seed, rows: {} });
		const { rows } = await (
			await tab.call(path, "POST", { ...batch, pricing })
		).json();
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.errors).toEqual([]);
			const key = await creationIntentDigest({ seed, id: row.id });
			const submit = (digest: string) =>
				tab.call(
					path,
					"POST",
					{
						...batch,
						pricing,
						managedBatch: true,
						submit: { id: row.id, digest },
					},
					{ "Idempotency-Key": key },
				);
			expect((await submit("0".repeat(64))).status).toBe(409);
			const requests = await Promise.all([
				submit(row.launchDigest),
				submit(row.launchDigest),
			]);
			expect(requests.map((r) => r.status).sort()).toEqual([200, 201]);
			const results = await Promise.all(requests.map((r) => r.json()));
			expect(results[0].id).toBe(results[1].id);
			tab.tick(8000);
			tab.reload();
			const receipt = await tab.call("/api/encoding-jobs", "GET", undefined, {
				"Idempotency-Key": key,
				[CREATE_REQUEST_DIGEST_HEADER]: row.launchDigest,
			});
			expect(await receipt.json()).toMatchObject({
				id: results[0].id,
				status: "FINISHED",
			});
		}
		const recovered = await open("1".repeat(32));
		expect(recovered.seed).toBe(seed);
		expect(Object.keys(recovered.rows)).toHaveLength(2);
		expect(
			[...tab.state.values()].some((value) => value.includes('"document":')),
		).toBe(false);
		expect(tab.assetFetch).not.toHaveBeenCalled();
	});
});
