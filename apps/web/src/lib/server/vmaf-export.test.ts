import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { hdrMeasurementFixture } from "@/test/hdr-measurement";
import { liveScoreJob } from "@/test/vmaf-live-scoring";
import { referencePreparationEvidence } from "@/test/vmaf-reference-preparation";
import { vmafExportStream } from "./vmaf-export";

describe("streamed VMAF export bytes", () => {
	it("exports Live scoring as accepted rows plus all diagnostic values with reasons", async () => {
		const job = liveScoreJob();
		const download = (format: "json" | "csv") =>
			new Response(
				vmafExportStream(
					job,
					format,
					async (id) =>
						job.results.find((r) => r.id === id)?.framesGzip ?? null,
					new AbortController().signal,
				),
			);
		const { renditions } = await download("json").json();
		expect(renditions[1]).toMatchObject({
			scoring: { status: "reference", included: 2, scored: 3 },
			frames: [
				{ frameNum: 0, vmaf: 96 },
				{ frameNum: 2, vmaf: 94 },
			],
			diagnosticFrames: [
				{ included: true },
				{
					frameNum: 1,
					vmaf: 0,
					psnr: 0,
					included: false,
					reason: "reference-hole",
				},
				{ included: true },
			],
		});
		expect(renditions[0]).toMatchObject({
			scoring: { status: "comparable" },
			frames: [{ vmaf: 96 }, { vmaf: 95 }, { vmaf: 94 }],
		});
		for (const row of renditions.slice(2)) {
			expect(row.frames).toEqual([]);
			expect(row.diagnosticFrames).toHaveLength(3);
		}
		const [header, ...lines] = (await download("csv").text()).split("\n");
		const columns = header?.split(",") ?? [];
		const rows = lines.map((line) =>
			Object.fromEntries(line.split(",").map((v, i) => [columns[i], v])),
		);
		expect(rows).toHaveLength(15);
		expect(rows[4]).toMatchObject({
			frameNum: "1",
			vmaf: "",
			psnr: "",
			diagnosticVmaf: "0",
			diagnosticPsnr: "0",
			included: "false",
			reason: "reference-hole",
			status: "reference",
		});
		expect(rows[9]).toMatchObject({
			vmaf: "",
			included: "",
			reason: "unknown",
			status: "unknown",
		});
		expect(
			rows.filter((row) => row.vmaf !== "").map((row) => row.vmaf),
		).toEqual(["96", "95", "94", "96", "94"]);
	});
	it("exports validated HDR measurement conditions in JSON and per-frame CSV", async () => {
		const evidence = hdrMeasurementFixture(true);
		const job = {
			id: "hdr",
			model: evidence.model,
			results: [
				{
					id: "valid",
					renditionRef: {},
					provenance: {
						hdrMeasurement: evidence,
						privatePath: "/private/media",
					},
				},
				{
					id: "invalid",
					renditionRef: {},
					provenance: {
						hdrMeasurement: { ...evidence, privatePath: "/private/receipt" },
					},
				},
			],
		};
		const read = async () =>
			gzipSync(JSON.stringify([{ frameNum: 0, vmaf: 95 }]));
		const json = await new Response(
			vmafExportStream(job, "json", read, new AbortController().signal),
		).json();
		expect(json.renditions[0].hdrMeasurement).toEqual(evidence);
		expect(json.renditions[1]).not.toHaveProperty("hdrMeasurement");
		expect(JSON.stringify(json)).not.toContain("private");
		const csv = await new Response(
			vmafExportStream(job, "csv", read, new AbortController().signal),
		).text();
		expect(csv).toContain(
			"hdrMethod,hdrComparison,hdrReferenceTransfer,hdrDistortedTransfer,hlgDisplayPeakNits,modelSha256",
		);
		expect(csv).toContain(
			`HDR_VMAF_PQ_ICTCP_16,LIMITED_BT2020_PQ_ICTCP420_16_DISPLAY2160,smpte2084,arib-std-b67,1000,${evidence.modelSha256}`,
		);
	});
	it("exports validated preparation proof without private paths or a request-only claim", async () => {
		const text = await new Response(
			vmafExportStream(
				{
					id: "prepared",
					model: "vmaf_v1.0.16_3d0h",
					params: { referencePreparation: "LOSSLESS_DISPLAY_SCALE_REMUX" },
					results: [
						{
							id: "valid",
							renditionRef: {},
							provenance: {
								referencePreparation: referencePreparationEvidence,
								path: "/private/original.mov",
							},
						},
						{
							id: "invalid",
							renditionRef: {},
							provenance: {
								referencePreparation: {
									...referencePreparationEvidence,
									path: "/private/prepared.mov",
								},
							},
						},
						{ id: "missing", renditionRef: {} },
					],
				},
				"json",
				async () => null,
				new AbortController().signal,
			),
		).text();
		const data = JSON.parse(text);
		expect(data.renditions[0].referencePreparation).toEqual(
			referencePreparationEvidence,
		);
		expect(data.renditions[1]).not.toHaveProperty("referencePreparation");
		expect(data.renditions[2]).not.toHaveProperty("referencePreparation");
		expect(text).not.toMatch(/private|provenance|path/);
	});
	it("exports model-free CAMBI as a separate metric without a VMAF value", async () => {
		const banding = [
			{
				frameNum: 0,
				timestampSeconds: 0.1,
				durationSeconds: 0.04,
				cambi: 7,
				computedCambi: 7.01,
				cpuReferenceCambi: 7.00000001,
			},
		];
		const job = {
			id: "banding",
			model: "CAMBI",
			params: { kind: "BANDING" },
			results: [{ id: "a", renditionRef: { label: "360p" } }],
		};
		const read = async () =>
			gzipSync(JSON.stringify({ kind: "QC_FRAMES", version: 1, banding }));
		const json = await new Response(
			vmafExportStream(job, "json", read, new AbortController().signal),
		).json();
		expect(json).toMatchObject({
			kind: "BANDING",
			detector: "CAMBI",
			model: null,
			renditions: [{ bandingFrames: banding }],
		});
		expect(json.renditions[0]).not.toHaveProperty("frames");
		const csv = await new Response(
			vmafExportStream(job, "csv", read, new AbortController().signal),
		).text();
		expect(csv).toBe(
			"rendition,frameNum,vmaf,psnr,timestampSeconds,durationSeconds,cambi,computedCambi,cpu_reference_cambi,metric\n360p,0,,,0.1,0.04,7,7.01,7.00000001,CAMBI",
		);
	});

	it("preserves full VMAF and CAMBI series in combined exports", async () => {
		const vmaf = [{ frameNum: 0, vmaf: 95 }];
		const banding = [
			{ frameNum: 0, timestampSeconds: 0, durationSeconds: 0.04, cambi: 7 },
		];
		const job = {
			id: "combined",
			model: "vmaf_v0.6.1",
			params: { banding: true },
			results: [{ id: "a", renditionRef: {} }],
		};
		const read = async () =>
			gzipSync(
				JSON.stringify({ kind: "QC_FRAMES", version: 1, vmaf, banding }),
			);
		const json = await new Response(
			vmafExportStream(job, "json", read, new AbortController().signal),
		).json();
		expect(json.renditions[0]).toMatchObject({
			frames: vmaf,
			bandingFrames: banding,
		});
	});
	it("includes only validated local execution provenance in JSON", async () => {
		const localExecution = {
			version: 1,
			requestedDecode: "auto",
			device: 0,
			decode: {
				reference: { backend: "cuda" },
				distorted: { backend: "cuda" },
			},
			scoring: {
				backend: "cpu",
				implementation: "libvmaf",
				model: "vmaf_v1.0.16_3d0h",
			},
			attempts: 1,
		};
		const text = await new Response(
			vmafExportStream(
				{
					id: "job",
					model: "model",
					results: [
						{
							id: "valid",
							renditionRef: {},
							provenance: {
								localExecution,
								reference: { path: "/private/source.mp4" },
							},
						},
						{
							id: "invalid",
							renditionRef: {},
							provenance: {
								localExecution: {
									...localExecution,
									stderr: "private diagnostic",
								},
							},
						},
					],
				},
				"json",
				async () => null,
				new AbortController().signal,
			),
		).text();
		const data = JSON.parse(text);
		expect(data.renditions[0].localExecution).toEqual(localExecution);
		expect(data.renditions[1]).not.toHaveProperty("localExecution");
		expect(text).not.toMatch(/private|stderr|provenance/);
	});

	it.each([
		{ frames: [] },
		{ frames: [{ frameNum: -0, vmaf: 91.12345678901235, psnr: 42.5 }] },
	])("preserves full two-space JSON, including empty/null series and Unicode", async ({
		frames,
	}) => {
		const job = {
			id: "job",
			model: "model",
			results: [
				{ id: "a", renditionRef: { label: '雪😀,"label"\nline' } },
				{ id: "b", renditionRef: {} },
			],
		};
		const read = vi.fn(async (id: string) =>
			id === "a" ? gzipSync(JSON.stringify(frames)) : null,
		);
		const text = await new Response(
			vmafExportStream(job, "json", read, new AbortController().signal),
		).text();
		expect(text).toBe(
			JSON.stringify(
				{
					vmafJobId: "job",
					model: "model",
					renditions: [
						{
							id: "a",
							label: '雪😀,"label"\nline',
							renditionRef: job.results[0]?.renditionRef,
							frames,
						},
						{
							id: "b",
							label: "Rendition 2",
							renditionRef: {},
							frames: [],
						},
					],
				},
				null,
				2,
			),
		);
	});

	it.each([
		"json",
		"csv",
	] as const)("keeps empty %s exports byte-identical without fetching a blob", async (format) => {
		const read = vi.fn();
		const text = await new Response(
			vmafExportStream(
				{ id: "job", model: "model", results: [] },
				format,
				read,
				new AbortController().signal,
			),
		).text();
		expect(text).toBe(
			format === "csv"
				? "rendition,frameNum,vmaf,psnr"
				: JSON.stringify(
						{ vmafJobId: "job", model: "model", renditions: [] },
						null,
						2,
					),
		);
		expect(read).not.toHaveBeenCalled();
	});

	it("retains CSV formula defenses, quoting, full number precision and absent PSNR cells", async () => {
		const frames = [
			{ frameNum: 0, vmaf: -0, psnr: 42.1234567890123 },
			{ frameNum: 1, vmaf: 91.12345678901235 },
		];
		const text = await new Response(
			vmafExportStream(
				{
					id: "job",
					model: "model",
					results: [{ id: "a", renditionRef: { label: '=雪,"x"\nline' } }],
				},
				"csv",
				async () => gzipSync(JSON.stringify(frames)),
				new AbortController().signal,
			),
		).text();
		expect(text).toBe(
			'rendition,frameNum,vmaf,psnr\n"\'=雪,""x""\nline",0,0,42.1234567890123\n"\'=雪,""x""\nline",1,91.12345678901235,',
		);
	});

	it("does not consume later results if the request aborts during a blob query", async () => {
		let resolve: (blob: Uint8Array) => void = () => {};
		const waiting = new Promise<Uint8Array>((accept) => {
			resolve = accept;
		});
		const read = vi.fn(() => waiting);
		const controller = new AbortController();
		const reader = vmafExportStream(
			{
				id: "job",
				model: "model",
				results: [
					{ id: "a", renditionRef: {} },
					{ id: "b", renditionRef: {} },
				],
			},
			"json",
			read,
			controller.signal,
		).getReader();
		const pending = reader.read();
		await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
		controller.abort();
		resolve(gzipSync("[]"));
		await expect(pending).rejects.toThrow();
		expect(read).toHaveBeenCalledTimes(1);
	});
});
