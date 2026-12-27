import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import {
	encodingPlanSchema,
	enumerateBandingTargets,
	enumerateExistingHlsQcTargets,
	enumerateQcTargets,
	perTitleRungsFromSnapshot,
	retainedHlsQcKey,
} from "@bitovp/core";
import {
	ObjectVersionMismatchError,
	VersionExpectationUnsupportedError,
} from "@bitovp/storage";
import { beforeEach, describe, expect, it, vi } from "vitest";

const browser = vi.fn();
vi.mock("./storage", () => ({
	browserForCredentialId: (...args: unknown[]) => browser(...args),
}));

import {
	bandingPreviewDescriptor,
	previewDescriptor,
	resolveBandingPreview,
	resolveVmafPreview,
	serveVmafPreview,
} from "./vmaf-preview";

const reportId = "00000000-0000-4000-8000-000000000001";
const resultId = "00000000-0000-4000-8000-000000000002";
function fixture() {
	const plan = encodingPlanSchema.parse({
		...JSON.parse(
			readFileSync(
				resolve(
					process.cwd(),
					"../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json",
				),
				"utf8",
			),
		),
		qc: { vmaf: true },
	});
	const key = enumerateQcTargets(plan)[0]?.distorted.path;
	if (!key) throw new Error("Missing fixture target");
	return {
		mode: "VOD",
		params: { reference: { fps: 24 } },
		encodingJob: { plan },
		result: {
			id: resultId,
			renditionRef: { renditionKey: "v360" },
			provenance: {
				distorted: {
					bucket: "sample-output-bucket",
					key,
					identity: { etag: '"sealed"', size: 10 },
					pinned: true,
					bytes: 10,
				},
			},
		},
	};
}
const ctx = {} as Parameters<typeof serveVmafPreview>[0];
beforeEach(() => vi.clearAllMocks());

it("withholds a pinned fixed-ladder preview if another delivery wrote the mirror path", () => {
	const f = fixture();
	const plan = f.encodingJob.plan;
	const key = f.result.provenance.distorted.key;
	const split = key.lastIndexOf("/");
	const delivery = {
		key: "other-file",
		kind: "MP4",
		streamKey: "v540",
		filename: key.slice(split + 1),
		destination: { outputKey: "origin", path: key.slice(0, split) },
	};
	f.encodingJob.plan = encodingPlanSchema.parse({
		...plan,
		muxings: [...plan.muxings, delivery],
	});
	expect(resolveVmafPreview(f, f.result)).toEqual({
		unavailableReason: "UNSUPPORTED_SOURCE",
	});
	expect(
		resolveBandingPreview(
			{ ...f, params: { kind: "BANDING", source: "QC_MIRROR" } },
			f.result,
		),
	).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
});
describe("retained HDR HLS preview binding", () => {
	function hlsFixture(initSegmentNameTemplate?: string) {
		const f = fixture();
		const plan = encodingPlanSchema.parse({
			...f.encodingJob.plan,
			qc: undefined,
			drm: [],
			dolbyStreams: [
				{
					key: "dv",
					kind: "VISION",
					inputKey: "main",
					videoInputPath: "source.mxf",
				},
			],
			renditions: [
				{
					key: "v",
					codec: "AV1",
					ingestKey: "dv",
					width: 3840,
					height: 2160,
					bitrate: 8000000,
					rate: 24,
					dynamicRangeFormat: "DOLBY_VISION_PROFILE_10_1",
				},
			],
			muxings: [
				{
					key: "mux",
					kind: "FMP4",
					streamKey: "v",
					segmentNaming: "seg_%number%.m4s",
					initSegmentName: "init.mp4",
					initSegmentNameTemplate,
					destination: { outputKey: "origin", path: "run/video/" },
				},
			],
			manifests: [
				{
					key: "hls",
					kind: "HLS",
					manifestName: "master.m3u8",
					destination: { outputKey: "origin", path: "run/" },
				},
			],
		});
		const [target] = enumerateExistingHlsQcTargets(plan);
		if (!target) throw new Error("Invalid HLS fixture");
		const captured = (role: string, key: string, bytes: number) => ({
			role,
			key,
			bytes,
			sha256: "a".repeat(64),
			identity: { size: bytes, etag: '"source"' },
		});
		const hlsSource = {
			version: 1,
			method: "FMP4_INIT_SEGMENTS",
			vmafJobId: reportId,
			renditionKey: "v",
			muxingKey: "mux",
			bucket: "sample-output-bucket",
			masterKey: "run/master.m3u8",
			mediaKey: "run/video.m3u8",
			objects: [
				captured("MASTER", "run/master.m3u8", 1),
				captured("MEDIA", "run/video.m3u8", 1),
				captured(
					"INIT",
					initSegmentNameTemplate
						? "run/video/init_Ab12Cd34.mp4"
						: "run/video/init.mp4",
					5,
				),
				captured("SEGMENT", "run/video/seg_0.m4s", 5),
			],
			segmentCount: 1,
			durationSeconds: 2,
			assembledSha256: "b".repeat(64),
			assembledBytes: 10,
			complete: true,
		};
		return {
			job: {
				...f,
				id: reportId,
				params: { source: "OUTPUT_HLS", reference: { fps: 24 }, banding: true },
				encodingJob: { plan },
			},
			result: {
				id: resultId,
				renditionRef: { renditionKey: "v" },
				provenance: {
					hlsSource,
					distorted: {
						...f.result.provenance.distorted,
						key: retainedHlsQcKey(target, reportId, "b".repeat(64)),
						sha256: "b".repeat(64),
					},
				},
			},
		};
	}
	it("serves only the canonical retained measurement object with its pinned version", () => {
		const f = hlsFixture();
		expect(resolveVmafPreview(f.job, f.result)).toMatchObject({
			key: `run/video/qc-retained/${reportId}/v-${"b".repeat(64)}.mp4`,
			expect: { etag: '"sealed"' },
			contentType: "video/mp4",
		});
		expect(resolveBandingPreview(f.job, f.result)).toHaveProperty(
			"key",
			f.result.provenance.distorted.key,
		);
		expect(
			previewDescriptor(reportId, f.job, f.result, reportId),
		).toHaveProperty("url");
	});
	it("matches a retained initialization object against its exact template binding", () => {
		const f = hlsFixture("init_{rand_chars:8}.mp4");
		expect(resolveVmafPreview(f.job, f.result)).toHaveProperty(
			"key",
			f.result.provenance.distorted.key,
		);
		const init = f.result.provenance.hlsSource.objects[2];
		if (!init) throw new Error("Missing init fixture");
		init.key = "run/video/other/init_Ab12Cd34.mp4";
		expect(resolveVmafPreview(f.job, f.result)).toHaveProperty(
			"unavailableReason",
		);
	});
	it.each([
		"job",
		"key",
		"hash",
		"hash-and-witness",
		"bucket",
		"witness",
		"source",
		"rendition",
	])("refuses a mismatched %s", (shape) => {
		const f = hlsFixture();
		if (shape === "job") f.job.id = resultId;
		if (shape === "key")
			f.result.provenance.distorted.key = "private/unrelated.mp4";
		if (shape === "hash") f.result.provenance.distorted.sha256 = "c".repeat(64);
		if (shape === "hash-and-witness") {
			f.result.provenance.distorted.sha256 = "c".repeat(64);
			f.result.provenance.hlsSource.assembledSha256 = "c".repeat(64);
		}
		if (shape === "bucket")
			f.result.provenance.distorted.bucket = "other-bucket";
		if (shape === "witness")
			f.result.provenance.hlsSource.masterKey = "other/master.m3u8";
		if (shape === "source") f.job.params.source = "QC_MIRROR";
		if (shape === "rendition") f.result.renditionRef.renditionKey = "other";
		expect(resolveVmafPreview(f.job, f.result)).toHaveProperty(
			"unavailableReason",
		);
	});
});

describe("VMAF preview resolution (small, no I/O)", () => {
	it.each([
		["trimming-time-based.plan.json", "v720"],
		["concatenation-two-sources.plan.json", "v720"],
		["dolby-dv-hdr10-sdr-3ladder-profile5-single-input.plan.json", "sdr-v1080"],
	])("resolves reference-free CAMBI mirrors for %s", (filename, renditionKey) => {
		const f = fixture();
		const plan = encodingPlanSchema.parse({
			...JSON.parse(
				readFileSync(
					resolve(
						process.cwd(),
						"../../packages/core/src/plan/__fixtures__",
						filename,
					),
					"utf8",
				),
			),
			qc: { vmaf: false, banding: true },
		});
		const target = enumerateBandingTargets(plan).find(
			(t) => t.renditionKey === renditionKey,
		);
		if (!target) throw new Error("Missing reference-free fixture target");
		const result = {
			...f.result,
			renditionRef: { renditionKey },
			provenance: {
				distorted: {
					...f.result.provenance.distorted,
					key: target.distorted.path,
				},
			},
		};
		const job = {
			mode: "VOD",
			params: { kind: "BANDING", source: "QC_MIRROR" },
			encodingJob: { plan },
		};
		expect(resolveBandingPreview(job, result)).toHaveProperty(
			"key",
			target.distorted.path,
		);
		expect(
			resolveVmafPreview(
				{ ...job, params: { ...job.params, reference: { fps: 24 } } },
				result,
			),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		expect(
			resolveBandingPreview(job, {
				...result,
				provenance: {
					distorted: {
						...result.provenance.distorted,
						key: "unrelated/private.mp4",
					},
				},
			}),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
	});
	it.each([
		"trimmed.mp4",
		"trimmed.media",
	])("binds target-only output %s to its MP4 container, not a QC mirror", (filename) => {
		const f = fixture();
		const raw = JSON.parse(
			readFileSync(
				resolve(
					process.cwd(),
					"../../packages/core/src/plan/__fixtures__/trimming-time-based.plan.json",
				),
				"utf8",
			),
		);
		const plan = encodingPlanSchema.parse({
			...raw,
			qc: undefined,
			muxings: [
				{
					key: raw.muxings[0].key,
					streamKey: raw.muxings[0].streamKey,
					destination: raw.muxings[0].destination,
					kind: "MP4",
					filename,
				},
			],
		});
		const target = enumerateBandingTargets(plan, "EXISTING_MP4")[0];
		if (!target) throw new Error("Missing primary MP4 target");
		const result = {
			...f.result,
			renditionRef: { renditionKey: target.renditionKey },
			provenance: {
				distorted: {
					...f.result.provenance.distorted,
					key: target.distorted.path,
				},
			},
		};
		const job = {
			mode: "VOD",
			params: { kind: "BANDING", source: "OUTPUT_MP4" },
			encodingJob: { plan },
		};
		expect(resolveBandingPreview(job, result)).toHaveProperty(
			"key",
			target.distorted.path,
		);
		expect(resolveBandingPreview(job, result)).toHaveProperty(
			"contentType",
			"video/mp4",
		);
		const mirrorPlan = encodingPlanSchema.parse({
			...plan,
			qc: { vmaf: false, banding: true },
		});
		const mirror = enumerateBandingTargets(mirrorPlan)[0];
		if (!mirror) throw new Error("Missing fixture QC mirror");
		expect(
			resolveBandingPreview(
				{ ...job, encodingJob: { plan: mirrorPlan } },
				{
					...result,
					provenance: {
						distorted: {
							...result.provenance.distorted,
							key: mirror.distorted.path,
						},
					},
				},
			),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		const original = plan.muxings[0];
		if (!original) throw new Error("Missing fixture muxing");
		const ambiguous = encodingPlanSchema.parse({
			...plan,
			muxings: [
				...plan.muxings,
				{ ...original, key: "other-primary", filename: "other.mp4" },
			],
		});
		expect(
			resolveBandingPreview(
				{ ...job, encodingJob: { plan: ambiguous } },
				result,
			),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		expect(
			resolveBandingPreview(
				{ ...job, params: { ...job.params, source: "QC_MIRROR" } },
				result,
			),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		expect(
			resolveBandingPreview(job, {
				...result,
				provenance: {
					distorted: { ...result.provenance.distorted, bucket: "other-bucket" },
				},
			}),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		expect(
			resolveBandingPreview(job, {
				...result,
				provenance: {
					distorted: { ...result.provenance.distorted, pinned: false },
				},
			}),
		).toEqual({ unavailableReason: "MISSING_PROVENANCE" });
	});
	it("rejects an unknown persisted banding source instead of choosing an output", () => {
		const f = fixture();
		expect(
			resolveBandingPreview(
				{ ...f, params: { kind: "BANDING", source: "OTHER" } },
				f.result,
			),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
	});
	it("uses presentation time for banding-only previews without a reference or FPS", () => {
		const f = fixture();
		const job = { ...f, params: { kind: "BANDING" } };
		expect(resolveBandingPreview(job, f.result)).toMatchObject({
			key: f.result.provenance.distorted.key,
			expect: { etag: '"sealed"' },
		});
		expect(bandingPreviewDescriptor(reportId, job, f.result, reportId)).toEqual(
			{
				url: `/api/vmaf-jobs/${reportId}/preview?resultId=${resultId}&metric=banding&expectedOrganizationId=${reportId}`,
			},
		);
		expect(resolveVmafPreview(job, f.result)).toEqual({
			unavailableReason: "UNSUPPORTED_SOURCE",
		});
	});
	it("only offers time-based previews for reports that requested banding", () => {
		const f = fixture();
		expect(resolveBandingPreview(f, f.result)).toEqual({
			unavailableReason: "UNSUPPORTED_SOURCE",
		});
		expect(
			resolveBandingPreview({ ...f, params: { banding: true } }, f.result),
		).toHaveProperty("key");
		expect(
			resolveBandingPreview(
				{ ...f, params: { kind: "BANDING" } },
				{ ...f.result, provenance: null },
			),
		).toEqual({ unavailableReason: "MISSING_PROVENANCE" });
	});
	it("previews manual VMAF follow-ups of a Banding-only QC-only encoding", () => {
		const f = fixture();
		f.encodingJob.plan = encodingPlanSchema.parse({
			...f.encodingJob.plan,
			qc: { vmaf: false, banding: true, only: true },
		});
		const before = JSON.stringify(f.encodingJob.plan);
		expect(resolveVmafPreview(f, f.result)).toMatchObject({
			key: f.result.provenance.distorted.key,
			size: 10,
			expect: { etag: '"sealed"' },
		});
		expect(JSON.stringify(f.encodingJob.plan)).toBe(before);
	});
	it("previews a pinned Per-Title mirror from a Banding-only original plan", () => {
		const f = fixture();
		const destination = f.encodingJob.plan.muxings[0]?.destination;
		if (!destination) throw new Error("Missing fixture destination");
		destination.path = "runs/run-1/{height}_{bitrate}_{uuid}";
		const target = enumerateQcTargets(f.encodingJob.plan)[0];
		if (!target) throw new Error("Missing fixture target");
		const key = target.distorted.path.replace(
			"{height}_{bitrate}_{uuid}",
			"720_1000000_rung",
		);
		f.encodingJob.plan = encodingPlanSchema.parse({
			...f.encodingJob.plan,
			qc: { vmaf: false, banding: true, only: true },
			renditions: f.encodingJob.plan.renditions.map((rendition) =>
				rendition.key === "v360"
					? {
							...rendition,
							mode: "PER_TITLE_TEMPLATE",
							height: null,
							bitrate: null,
						}
					: rendition,
			),
		});
		const result = {
			...f.result,
			renditionRef: {
				renditionKey: "v360",
				perTitleVariant: "720_1000000_rung",
			},
			provenance: { distorted: { ...f.result.provenance.distorted, key } },
		};
		const before = JSON.stringify(f.encodingJob.plan);
		expect(resolveVmafPreview(f, result)).toMatchObject({
			key,
			size: 10,
			expect: { etag: '"sealed"' },
		});
		expect(
			resolveVmafPreview(f, {
				...result,
				renditionRef: { renditionKey: "v360", perTitleVariant: "other" },
			}),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		expect(JSON.stringify(f.encodingJob.plan)).toBe(before);
	});
	it("projects only a report-scoped URL, never storage identity", () => {
		const f = fixture();
		expect(
			previewDescriptor(
				reportId,
				f,
				f.result,
				"00000000-0000-4000-8000-000000000001",
			),
		).toEqual({
			url: `/api/vmaf-jobs/${reportId}/preview?resultId=${resultId}&metric=vmaf2&expectedOrganizationId=00000000-0000-4000-8000-000000000001`,
		});
		expect(resolveVmafPreview(f, f.result)).toMatchObject({
			credentialId: f.encodingJob.plan.outputs[0]?.credentialId,
			key: f.result.provenance.distorted.key,
			expect: { etag: '"sealed"' },
			size: 10,
		});
	});
	it.each([
		0,
		-1,
		Number.NaN,
		undefined,
	])("permits pinned individual playback without a valid job FPS %s", (fps) => {
		const f = fixture();
		expect(
			resolveVmafPreview({ ...f, params: { reference: { fps } } }, f.result),
		).toMatchObject({ key: f.result.provenance.distorted.key });
	});
	it("never substitutes a live stream for discarded captures", () => {
		const f = fixture();
		expect(resolveVmafPreview({ ...f, mode: "LIVE" }, f.result)).toEqual({
			unavailableReason: "LIVE_CAPTURE_NOT_RETAINED",
		});
	});
	it.each([
		null,
		{ distorted: { pinned: false } },
		{
			distorted: {
				...fixture().result.provenance.distorted,
				identity: { size: 10 },
			},
		},
		{ distorted: { ...fixture().result.provenance.distorted, bytes: 9 } },
	])("refuses unpinned/incomplete provenance", (provenance) => {
		const f = fixture();
		expect(resolveVmafPreview(f, { ...f.result, provenance })).toEqual({
			unavailableReason: "MISSING_PROVENANCE",
		});
	});
	it("binds the exact target output and path, not any accessible output", () => {
		const f = fixture();
		f.encodingJob.plan.outputs.push({
			kind: "S3",
			credentialId: resultId,
			name: "Other output",
			key: "other",
			bucket: "other-bucket",
		});
		f.result.provenance.distorted.bucket = "other-bucket";
		expect(resolveVmafPreview(f, f.result)).toEqual({
			unavailableReason: "UNSUPPORTED_SOURCE",
		});
		f.result.provenance.distorted.bucket = "sample-output-bucket";
		f.result.provenance.distorted.key = "private/unrelated.mp4";
		expect(resolveVmafPreview(f, f.result)).toEqual({
			unavailableReason: "UNSUPPORTED_SOURCE",
		});
	});
	function perTitlePreviewFixture(fixed = false) {
		const f = fixture();
		const plan = f.encodingJob.plan;
		f.encodingJob.plan = encodingPlanSchema.parse({
			...plan,
			perTitle: {
				h264Configuration: { minBitrate: 100000, maxBitrate: 200000 },
			},
			renditions: plan.renditions.map((r) =>
				r.key !== "v360"
					? r
					: {
							...r,
							mode: fixed
								? "PER_TITLE_TEMPLATE_FIXED_RESOLUTION"
								: "PER_TITLE_TEMPLATE",
							height: fixed ? 360 : null,
							bitrate: null,
						},
			),
		});
		return f;
	}
	it.each([
		["{bitrate}/100000", "200000/{bitrate}", "200000/100000", "100000"],
		["200000/{bitrate}", "{bitrate}/100000", "200000/100000", "200000"],
		["{bitrate}", "{uuid}", "200000", "200000"],
		["{uuid}", "{bitrate}", "200000", "200000"],
	])("refuses a historically pinned delivery at %s that could be read through the QC template %s", (delivery, mirror, dir, perTitleVariant) => {
		const f = perTitlePreviewFixture(true);
		f.encodingJob.plan = encodingPlanSchema.parse({
			...f.encodingJob.plan,
			qc: { vmaf: true, mirrorPath: `media/${mirror}` },
			muxings: [
				{
					key: "delivery",
					kind: "MP4",
					streamKey: "v360",
					filename: "v360.mp4",
					destination: { outputKey: "origin", path: `media/${delivery}/qc` },
				},
			],
		});
		const job = { ...f, params: { ...f.params, banding: true } };
		const result = {
			...f.result,
			renditionRef: { renditionKey: "v360", perTitleVariant },
			provenance: {
				distorted: {
					...f.result.provenance.distorted,
					key: `media/${dir}/qc/v360.mp4`,
				},
			},
		};
		for (const resolve of [resolveVmafPreview, resolveBandingPreview])
			expect(resolve(job, result)).toEqual({
				unavailableReason: "UNSUPPORTED_SOURCE",
			});
	});
	it("does not open a same-name delivery file at a different height for a fixed Per-Title result", () => {
		const f = perTitlePreviewFixture(true);
		if (!f.encodingJob.plan.qc) throw Error("missing QC settings");
		f.encodingJob.plan.qc.mirrorPath = "media/{height}p/{bitrate}";
		const job = { ...f, params: { ...f.params, banding: true } };
		const at = (height: number) => ({
			...f.result,
			renditionRef: {
				renditionKey: "v360",
				perTitleVariant: `${height}p/150000`,
			},
			provenance: {
				distorted: {
					...f.result.provenance.distorted,
					key: `media/${height}p/150000/qc/v360.mp4`,
				},
			},
		});
		for (const resolve of [resolveVmafPreview, resolveBandingPreview]) {
			expect(resolve(job, at(360))).toMatchObject({
				key: "media/360p/150000/qc/v360.mp4",
			});
			expect(resolve(job, at(720))).toEqual({
				unavailableReason: "UNSUPPORTED_SOURCE",
			});
		}
	});
	it.each([
		"copies",
		"movie{cut}/copies",
	])("previews the pinned fixed Per-Title mirror %s with the captured literal variant", (mirrorPath) => {
		const f = perTitlePreviewFixture(true);
		if (!f.encodingJob.plan.qc) throw new Error("missing QC settings");
		f.encodingJob.plan.qc.mirrorPath = mirrorPath;
		const key = `${mirrorPath}/qc/v360.mp4`;
		f.result.provenance.distorted.key = key;
		const result = {
			...f.result,
			renditionRef: { renditionKey: "v360", perTitleVariant: "copies" },
		};
		const job = { ...f, params: { ...f.params, banding: true } };
		for (const resolve of [resolveVmafPreview, resolveBandingPreview]) {
			expect(resolve(job, result)).toMatchObject({ key });
			expect(
				resolve(job, {
					...result,
					renditionRef: { renditionKey: "v360", perTitleVariant: "wrong" },
				}),
			).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
			expect(
				resolve(job, {
					...result,
					provenance: {
						distorted: {
							...f.result.provenance.distorted,
							key: "other/qc/v360.mp4",
						},
					},
				}),
			).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		}
	});
	it.each([
		"movie{cut}",
		"movie{uuid}",
		"movie{height}",
		"movie{",
	])("uses exact literal brace paths for standard preview of %s", (mirrorPath) => {
		const f = fixture();
		if (!f.encodingJob.plan.qc) throw new Error("missing QC settings");
		f.encodingJob.plan.qc.mirrorPath = mirrorPath;
		const job = { ...f, params: { ...f.params, banding: true } };
		for (const resolve of [resolveVmafPreview, resolveBandingPreview]) {
			const key = `${mirrorPath}/qc/v360.mp4`;
			f.result.provenance.distorted.key = key;
			expect(resolve(job, f.result)).toMatchObject({ key });
			f.result.provenance.distorted.key = "other/qc/v360.mp4";
			expect(
				resolve(job, {
					...f.result,
					renditionRef: { renditionKey: "v360", perTitleVariant: "other" },
				}),
			).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		}
	});

	it("accepts canonical and historical captured variants for multi-segment per-title paths", () => {
		const f = perTitlePreviewFixture();
		const destination = f.encodingJob.plan.muxings[0]?.destination;
		if (!destination) throw new Error("Missing fixture destination");
		destination.path = "runs/run-1/{height}/{bitrate}_{uuid}";
		const target = enumerateQcTargets(f.encodingJob.plan)[0];
		if (!target) throw new Error("Missing fixture target");
		const [captured] = perTitleRungsFromSnapshot(
			{
				capturedAt: "2026-09-16T00:00:00Z",
				streams: [
					{
						streamId: "rung-720",
						mode: "PER_TITLE_RESULT",
						templateRendition: "v360",
						params: {},
						muxings: [
							{
								muxingId: "qc-mirror",
								muxingType: "MP4",
								outputs: [
									{
										outputId: "origin",
										outputPath: "runs/run-1/720/1000_abcd/qc/",
									},
								],
								drm: [],
							},
						],
					},
				],
				scan: {
					streamsListed: 1,
					templatesListed: 1,
					templatesDeclared: 1,
					resultsCaptured: 1,
					muxingsListed: 1,
					complete: true,
					codecConfigErrors: 0,
					unattributed: 0,
				},
			},
			{ ...target, providerOutputId: "origin" },
		);
		if (!captured || "missing" in captured)
			throw new Error("Missing captured rung");
		expect(captured.variant).toBe("720/1000_abcd");
		f.result.provenance.distorted.key = captured.key;
		for (const perTitleVariant of [captured.variant, "720"]) {
			const result = {
				...f.result,
				renditionRef: { renditionKey: "v360", perTitleVariant },
			};
			expect(resolveVmafPreview(f, result)).toHaveProperty("key", captured.key);
			expect(
				resolveVmafPreview(f, {
					...result,
					provenance: {
						distorted: {
							...result.provenance.distorted,
							bucket: "other-bucket",
						},
					},
				}),
			).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
			expect(
				resolveVmafPreview(f, {
					...result,
					provenance: {
						distorted: {
							...result.provenance.distorted,
							key: captured.key.replace("run-1", "run-2"),
						},
					},
				}),
			).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		}
		for (const perTitleVariant of [
			undefined,
			"1000_abcd",
			"720/other",
			"other/1000_abcd",
		]) {
			expect(
				resolveVmafPreview(f, {
					...f.result,
					renditionRef: { renditionKey: "v360", perTitleVariant },
				}),
			).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		}
	});
	it("matches each per-title template segment and the recorded variant", () => {
		const f = perTitlePreviewFixture();
		const destination = f.encodingJob.plan.muxings[0]?.destination;
		if (!destination) throw new Error("Missing fixture destination");
		destination.path = "runs/run-1/{height}_{bitrate}_{uuid}";
		f.result.provenance.distorted.key = "runs/run-1/720_1000_abcd/qc/v360.mp4";
		const r = {
			...f.result,
			renditionRef: { renditionKey: "v360", perTitleVariant: "720_1000_abcd" },
		};
		expect(resolveVmafPreview(f, r)).toHaveProperty(
			"key",
			r.provenance.distorted.key,
		);
		expect(
			resolveVmafPreview(f, {
				...r,
				renditionRef: { ...r.renditionRef, perTitleVariant: "other" },
			}),
		).toEqual({ unavailableReason: "UNSUPPORTED_SOURCE" });
		r.provenance.distorted.key = "runs/run-2/720_1000_abcd/qc/v360.mp4";
		expect(resolveVmafPreview(f, r)).toEqual({
			unavailableReason: "UNSUPPORTED_SOURCE",
		});
	});
});
describe("VMAF preview transfer (small, fake storage streams)", () => {
	function setup(size = 10) {
		const f = fixture();
		f.result.provenance.distorted.bytes = size;
		f.result.provenance.distorted.identity.size = size;
		const target = resolveVmafPreview(f, f.result);
		if ("unavailableReason" in target) throw Error("fixture unavailable");
		const getObject = vi
			.fn()
			.mockResolvedValue(Readable.from([Buffer.from("0123456789")]));
		const dispose = vi.fn();
		browser.mockResolvedValue({ getObject, dispose });
		return { target, getObject, dispose };
	}
	it("serves full small media with no-store and exact pinned identity", async () => {
		const { target, getObject, dispose } = setup();
		const response = await serveVmafPreview(
			ctx,
			new Request("http://test"),
			target,
		);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("0123456789");
		expect(response.headers.get("Cache-Control")).toContain("no-store");
		expect(response.headers.get("Content-Type")).toBe("video/mp4");
		expect(getObject).toHaveBeenCalledWith({
			bucket: target.bucket,
			key: target.key,
			expect: target.expect,
			range: { start: 0, end: 9 },
		});
		expect(dispose).toHaveBeenCalledOnce();
	});
	it.each([
		"bytes=3-5",
		"bytes=-3",
		"bytes=7-",
	])("serves one bounded range %s", async (range) => {
		const { target, getObject } = setup();
		getObject.mockResolvedValue(Readable.from([Buffer.from("abc")]));
		const response = await serveVmafPreview(
			ctx,
			new Request("http://test", { headers: { range } }),
			target,
		);
		expect(response.status).toBe(206);
		expect(await response.text()).toBe("abc");
		expect(response.headers.get("Content-Range")).toBe(
			`bytes ${range === "bytes=3-5" ? "3-5" : "7-9"}/10`,
		);
	});
	it.each([
		"bytes=99-",
		"bytes=4-1",
		"bytes=0-1,4-5",
		"bytes=-0",
		"not-a-range",
	])("rejects malformed/unsatisfiable %s before credential access", async (range) => {
		const { target } = setup();
		const response = await serveVmafPreview(
			ctx,
			new Request("http://test", { headers: { range } }),
			target,
		);
		expect(response.status).toBe(416);
		expect(response.headers.get("Content-Range")).toBe("bytes */10");
		expect(browser).not.toHaveBeenCalled();
	});
	it("caps an open range to 4 MiB and refuses unbounded large no-Range reads", async () => {
		const { target, getObject } = setup(9_000_000);
		expect(
			(await serveVmafPreview(ctx, new Request("http://test"), target)).status,
		).toBe(416);
		getObject.mockResolvedValue(Readable.from([Buffer.alloc(4 * 1024 * 1024)]));
		const res = await serveVmafPreview(
			ctx,
			new Request("http://test", { headers: { range: "bytes=0-" } }),
			target,
		);
		expect(res.status).toBe(206);
		expect(res.headers.get("Content-Length")).toBe("4194304");
	});
	it("rejects changed objects without leaking provider paths or retrying unpinned", async () => {
		const { target, getObject, dispose } = setup();
		getObject.mockRejectedValue(
			new ObjectVersionMismatchError("secret-bucket", "secret-key", {
				etag: "private",
			}),
		);
		const res = await serveVmafPreview(ctx, new Request("http://test"), target);
		expect(res.status).toBe(409);
		expect(await res.text()).not.toMatch(/secret|private/);
		expect(getObject).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
	});
	it.each([
		"request",
		"stream",
	])("reports a missing object during %s without leaking storage locators", async (phase) => {
		const { target, getObject, dispose } = setup();
		const error = Object.assign(new Error("secret-bucket/secret-key"), {
			name: "NoSuchKey",
			$metadata: { httpStatusCode: 404 },
		});
		if (phase === "request") getObject.mockRejectedValue(error);
		else
			getObject.mockResolvedValue(
				Readable.from(
					(async function* () {
						yield Buffer.from("0");
						throw error;
					})(),
				),
			);
		const response = await serveVmafPreview(
			ctx,
			new Request("http://test"),
			target,
		);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({
			error: "Media file not found",
			details: { code: "MEDIA_FILE_NOT_FOUND" },
		});
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(dispose).toHaveBeenCalledOnce();
	});
	it.each([
		401, 403,
	])("keeps authorization failure distinct from a missing object (%s)", async (status) => {
		const { target, getObject } = setup();
		getObject.mockRejectedValue({
			name: "AccessDenied",
			$metadata: { httpStatusCode: status },
			message: "private-bucket private-key secret",
		});
		const response = await serveVmafPreview(
			ctx,
			new Request("http://test"),
			target,
		);
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({
			error: "Media storage access denied",
			details: { code: "MEDIA_STORAGE_ACCESS_DENIED" },
		});
	});
	it.each(["short", "overlong"])("rejects %s transfers", async (kind) => {
		const { target, getObject, dispose } = setup();
		getObject.mockResolvedValue(
			Readable.from([Buffer.alloc(kind === "short" ? 9 : 11)]),
		);
		expect(
			(await serveVmafPreview(ctx, new Request("http://test"), target)).status,
		).toBe(502);
		expect(dispose).toHaveBeenCalledOnce();
	});
	it("aborts stalled reads and disposes their stream", async () => {
		const { target, getObject, dispose } = setup();
		const source = new Readable({ read() {} });
		getObject.mockResolvedValue(source);
		const controller = new AbortController();
		const pending = serveVmafPreview(
			ctx,
			new Request("http://test", { signal: controller.signal }),
			target,
		);
		await new Promise((resolve) => setImmediate(resolve));
		controller.abort();
		expect((await pending).status).toBe(408);
		expect(source.destroyed).toBe(true);
		expect(dispose).toHaveBeenCalledOnce();
	});
	it("times out stalled reads at 15 seconds", async () => {
		vi.useFakeTimers();
		try {
			const { target, getObject, dispose } = setup();
			const source = new Readable({ read() {} });
			getObject.mockResolvedValue(source);
			const pending = serveVmafPreview(ctx, new Request("http://test"), target);
			await vi.advanceTimersByTimeAsync(15_000);
			expect((await pending).status).toBe(408);
			expect(source.destroyed).toBe(true);
			expect(dispose).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
	it("disposes a credential browser that arrives after cancellation without reading media", async () => {
		const { target, getObject, dispose } = setup();
		let arrive:
			| ((value: {
					getObject: typeof getObject;
					dispose: typeof dispose;
			  }) => void)
			| undefined;
		browser.mockReturnValue(
			new Promise((resolve) => {
				arrive = resolve;
			}),
		);
		const controller = new AbortController();
		const pending = serveVmafPreview(
			ctx,
			new Request("http://test", { signal: controller.signal }),
			target,
		);
		controller.abort();
		expect((await pending).status).toBe(408);
		arrive?.({ getObject, dispose });
		await new Promise((resolve) => setImmediate(resolve));
		expect(dispose).toHaveBeenCalledOnce();
		expect(getObject).not.toHaveBeenCalled();
	});
	it("never retries an unsupported pin as a current-object read", async () => {
		const { target, getObject, dispose } = setup();
		getObject.mockRejectedValue(
			new VersionExpectationUnsupportedError(
				"private",
				"secret",
				target.expect,
				"internal",
			),
		);
		const res = await serveVmafPreview(ctx, new Request("http://test"), target);
		expect(res.status).toBe(502);
		expect(await res.text()).not.toMatch(/private|secret|internal/);
		expect(getObject).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
	});
});
