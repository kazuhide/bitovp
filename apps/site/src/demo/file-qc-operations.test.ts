import { remediationRecipeSchema } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import {
	DEMO_BUCKET,
	DEMO_GENERIC_S3_ID,
	DEMO_STORAGE_ID,
	DEMO_VOD_SAMPLE_KEY,
} from "./fixtures";
import { createDemoTransport } from "./transport";
import { DEMO_VOD_SAMPLES } from "./vod-input-samples";

const path = "/api/file-qc/jobs";
const target = {
	bucket: DEMO_BUCKET,
	credentialId: DEMO_STORAGE_ID,
	objectKey: DEMO_VOD_SAMPLES[0].key,
};
const post = (body: unknown) => ({
	method: "POST",
	body: JSON.stringify(body),
});

function lab() {
	let time = Date.UTC(2026, 11, 1);
	const assetFetch = vi.fn<typeof fetch>();
	const demo = createDemoTransport({ now: () => time, assetFetch });
	const get = async (url: string) => (await demo.fetch(url)).json();
	const scan = (input: object = {}) =>
		demo.fetch(path, post({ ...target, ...input }));
	return {
		demo,
		get,
		scan,
		assetFetch,
		advance: (ms: number) => {
			time += ms;
		},
	};
}

it("checks the sample version, idempotently scans, corrects and verifies a separate output", async () => {
	const { demo, get, scan, advance, assetFetch } = lab();
	const { digest } = await (await scan({ checkVersionOnly: true })).json();
	expect((await get(path)).items).toHaveLength(3);
	expect((await scan({ expectedVersionDigest: "f".repeat(64) })).status).toBe(
		409,
	);
	const requestKey = crypto.randomUUID();
	const source = await scan({ expectedVersionDigest: digest, requestKey });
	expect(source.status).toBe(201);
	const { id } = await source.json();
	expect((await (await scan({ requestKey })).json()).id).toBe(id);
	expect((await scan({ requestKey, direction: "OUTPUT" })).status).toBe(409);
	const url = `${path}/${id}`;
	const history = `${url}/remediations`;
	const request = {
		recipe: { kind: "LOUDNESS_2PASS_NORMALIZE" },
		requestId: crypto.randomUUID(),
	};
	const repair = () => demo.fetch(history, post(request));
	expect(await get(url)).toMatchObject({
		status: "PENDING",
		verdict: null,
		findings: [],
	});
	expect((await repair()).status).toBe(409);
	advance(800);
	expect(await get(url)).toMatchObject({
		status: "ANALYZING",
		progressPct: 50,
		verdict: null,
	});
	advance(1000);
	expect(await get(url)).toMatchObject({
		status: "FINISHED",
		direction: "INTAKE",
		verdict: "PASS_WITH_WARNINGS",
		findings: [{ ruleId: "AUDIO_TRUE_PEAK" }],
	});
	const started = await repair();
	expect(started.status).toBe(202);
	const { id: repairId } = await started.json();
	expect((await (await repair()).json()).id).toBe(repairId);
	expect(
		(
			await demo.fetch(
				history,
				post({ ...request, recipe: { ...request.recipe, targetLufs: -26 } }),
			)
		).status,
	).toBe(409);
	expect((await get(history)).jobs).toMatchObject([
		{ status: "PENDING", outputQcJobId: null },
	]);
	advance(800);
	expect((await get(history)).jobs[0]).toMatchObject({
		status: "RUNNING",
		outputQcJobId: null,
	});
	expect((await get(path)).items).toHaveLength(4);
	advance(1000);
	const { jobs, comparison } = await get(history);
	expect(jobs).toMatchObject([
		{
			status: "FINISHED",
			verification: {
				verdict: "PASS",
				findings: 0,
				loudness: [{ stream: 1, centiLufs: -2400 }],
			},
		},
	]);
	expect(comparison).toMatchObject({
		before: { loudness: "-19.00", peak: "-0.70" },
		after: { loudness: "-24.00", peak: "-2.00" },
	});
	expect(await get(`${path}/${jobs[0].outputQcJobId}`)).toMatchObject({
		status: "FINISHED",
		verdict: "PASS",
		direction: "OUTPUT",
		findings: [],
		referenceQcJobId: id,
	});
	expect((await get(url)).verdict).toBe("PASS_WITH_WARNINGS");
	expect(
		(await get(`${path}?direction=INTAKE&status=FINISHED`)).items,
	).toHaveLength(2);
	expect(assetFetch).not.toHaveBeenCalled();
	demo.reset();
	expect((await get(path)).items).toHaveLength(3);
	expect((await demo.fetch(history)).status).toBe(404);
});

it("simulates exactly the seven recipes, enforcing GPU policy and preserving unrelated issues", async () => {
	const { demo, get, advance } = lab();
	const { items } = await get(path);
	const history = `${path}/${items[0].id}/remediations`;
	const cpu = [
		{ kind: "LOUDNESS_2PASS_NORMALIZE" },
		{ kind: "REMUX_TIMECODE", timecode: "01:00:00:00" },
		{ kind: "REMUX_AUDIO_PASSTHROUGH", audioStreamIndexes: [1] },
	];
	const gpu = [
		{ kind: "INVERSE_TELECINE", order: "tff" },
		{ kind: "HARD_TELECINE" },
		{ kind: "PILLARBOX_SCALE_PAD", width: 1280, height: 720 },
		{ kind: "NORMALIZE_INTERMEDIATE_CODEC", codec: "H264_INTRA_8BIT" },
	];
	expect([...cpu, ...gpu].map((r) => r.kind).sort()).toEqual(
		remediationRecipeSchema.options.map((r) => r.shape.kind.value).sort(),
	);
	demo.runtime.setFlags({ gpu: false });
	for (const recipe of gpu) {
		const result = await demo.fetch(history, post({ recipe }));
		expect(result.status).toBe(409);
		expect(await result.json()).toMatchObject({ code: "LOCAL_GPU_DISABLED" });
	}
	expect((await get(history)).jobs).toEqual([]);
	for (const recipe of cpu)
		expect((await demo.fetch(history, post({ recipe }))).status).toBe(202);
	demo.runtime.setFlags({ gpu: true });
	for (const recipe of gpu)
		expect((await demo.fetch(history, post({ recipe }))).status).toBe(202);
	advance(1800);
	const { jobs } = await get(history);
	expect(jobs).toHaveLength(7);
	for (const job of jobs)
		expect(job).toMatchObject({
			status: "ERROR",
			verification: { verdict: "FAIL", findings: 3 },
		});
	demo.reset();
});

it("validates source, profile and audio selection and never publishes canceled work", async () => {
	const { demo, get, advance, scan } = lab();
	expect((await scan({ objectKey: "other.mp4" })).status).toBe(422);
	expect((await scan({ objectKey: DEMO_VOD_SAMPLES[3].key })).status).toBe(422);
	const pending = await (await scan({ objectKey: DEMO_VOD_SAMPLE_KEY })).json();
	const jobPath = `${path}/${pending.id}`;
	expect((await demo.fetch(`${jobPath}/cancel`, post({}))).ok).toBe(true);
	const strict = await (
		await scan({ standardProfile: "OUTPUT_FOCUSED" })
	).json();
	const generic = await (
		await scan({ credentialId: DEMO_GENERIC_S3_ID })
	).json();
	advance(1800);
	expect(await get(jobPath)).toMatchObject({
		status: "CANCELED",
		findings: [],
		verdict: null,
	});
	expect(await get(`${path}/${strict.id}`)).toMatchObject({
		signalSummary: null,
		findings: [],
	});
	const recipe = { kind: "LOUDNESS_2PASS_NORMALIZE" };
	for (const { id } of [strict, generic])
		expect(
			(await demo.fetch(`${path}/${id}/remediations`, post({ recipe }))).status,
		).toBe(409);
	const { items } = await get(path);
	const history = `${path}/${items.at(-1).id}/remediations`;
	expect(
		(
			await demo.fetch(
				history,
				post({ recipe: { ...recipe, audioStreamIndex: 2 } }),
			)
		).status,
	).toBe(400);
	const { id } = await (await demo.fetch(history, post({ recipe }))).json();
	expect((await demo.fetch(`${history}/${id}/cancel`, post({}))).ok).toBe(true);
	advance(5000);
	expect((await get(history)).jobs[0]).toMatchObject({
		status: "CANCELED",
		outputQcJobId: null,
	});
	expect((await get(path)).items).toHaveLength(items.length);
	demo.reset();
});

it("blocks existing and new File QC work while QC is disabled, then restores the original history", async () => {
	const { demo, get, scan, assetFetch } = lab();
	const initial = await get(path);
	const url = `${path}/${initial.items[0].id}`;
	const history = `${url}/remediations`;
	demo.runtime.setFlags({ qcVmaf: false });
	for (const target of [
		path,
		url,
		history,
		"/api/file-qc/profiles",
		"/api/file-qc/specs",
	]) {
		expect((await demo.fetch(target)).status, target).toBe(404);
	}
	expect((await scan()).status).toBe(404);
	expect(
		(
			await demo.fetch(
				history,
				post({ recipe: { kind: "LOUDNESS_2PASS_NORMALIZE" } }),
			)
		).status,
	).toBe(404);
	expect((await demo.fetch("/api/encoding-jobs")).ok).toBe(true);
	demo.runtime.setFlags({ qcVmaf: true });
	expect(await get(path)).toEqual(initial);
	expect((await get(history)).jobs).toEqual([]);
	expect((await scan()).status).toBe(201);
	expect(assetFetch).not.toHaveBeenCalled();
});

it("detects a new peak violation when a previously clean correction is normalized again", async () => {
	const { demo, get, scan, advance } = lab();
	const { id } = await (await scan()).json();
	advance(1800);
	async function normalize(source: string, truePeakDbtp: number) {
		const history = `${path}/${source}/remediations`;
		const response = await demo.fetch(
			history,
			post({ recipe: { kind: "LOUDNESS_2PASS_NORMALIZE", truePeakDbtp } }),
		);
		expect(response.status).toBe(202);
		advance(1800);
		return (await get(history)).jobs[0];
	}
	const clean = await normalize(id, -2);
	expect(clean.verification.verdict).toBe("PASS");
	const high = await normalize(clean.outputQcJobId, -1);
	expect(high.verification).toMatchObject({
		verdict: "PASS_WITH_WARNINGS",
		findings: 1,
	});
	expect(await get(`${path}/${high.outputQcJobId}`)).toMatchObject({
		findings: [
			{
				ruleId: "AUDIO_TRUE_PEAK",
				measured: { truePeakCentiDbTp: -100 },
				expected: { maximumCentiDbTp: -200 },
				reviewStatus: "OPEN",
			},
		],
	});
	expect((await get(`${path}/${clean.outputQcJobId}`)).findings).toEqual([]);
});

it.each([
	{ limit: -300, enabled: true, findings: 1, verdict: "FAIL" },
	{
		limit: -250,
		enabled: true,
		findings: 1,
		verdict: "FAIL",
		fraction: { num: -500, den: 2 },
	},
	{ limit: -70, enabled: true, findings: 0, verdict: "PASS" },
	{ limit: -300, enabled: false, findings: 0, verdict: "PASS" },
])("uses the profile peak limit $limit and enabled=$enabled for the scan and output", async ({
	limit,
	enabled,
	fraction,
	findings,
	verdict,
}) => {
	const { demo, get, scan, advance } = lab();
	const profile = await demo.fetch(
		"/api/file-qc/profiles",
		post({
			slug: "peak",
			name: "Peak check",
			direction: "INTAKE",
			rules: {
				formatVersion: 1,
				standardProfile: "FULL_SIGNAL_REVIEW",
				rules: [
					{
						id: "AUDIO_TRUE_PEAK",
						severity: "ERROR",
						enabled,
						thresholds: { maximumCentiDbTp: fraction ?? limit },
					},
				],
			},
		}),
	);
	expect(profile.status).toBe(201);
	const source = await scan({ qcProfileId: (await profile.json()).id });
	expect(source.status).toBe(201);
	const url = `${path}/${(await source.json()).id}`;
	advance(1800);
	expect((await get(url)).findings).toHaveLength(findings);
	const history = `${url}/remediations`;
	const correction = await demo.fetch(
		history,
		post({ recipe: { kind: "LOUDNESS_2PASS_NORMALIZE", truePeakDbtp: -2 } }),
	);
	expect(correction.status).toBe(202);
	advance(1800);
	const [result] = (await get(history)).jobs;
	expect(result.verification).toMatchObject({ verdict, findings });
	if (findings)
		expect(
			(await get(`${path}/${result.outputQcJobId}`)).findings,
		).toMatchObject([
			{
				severity: "ERROR",
				measured: { truePeakCentiDbTp: -200 },
				expected: { maximumCentiDbTp: limit },
			},
		]);
});
