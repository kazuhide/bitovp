import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	inspectFileQcRangeStructure,
	inspectFileQcStructure,
	normalizeFileQcStructure,
} from "./structure";

const execute = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (original) => {
	const { promisify } = await import("node:util");
	return {
		...(await original<typeof import("node:child_process")>()),
		execFile: Object.assign(vi.fn(), {
			[promisify.custom]: (...args: unknown[]) => {
				const result = execute(...args);
				if (result.child) return result;
				const child = new EventEmitter();
				const close = () => child.emit("close");
				void result.then(close, close);
				return Object.assign(result, { child });
			},
		}),
	};
});

afterEach(() => {
	execute.mockReset();
	vi.unstubAllEnvs();
});

const video = {
	index: 5,
	id: "0x1",
	codec_type: "video",
	codec_name: "hevc",
	field_order: "tb",
	avg_frame_rate: "48000/2002",
	r_frame_rate: "24000/1001",
	sample_aspect_ratio: "16:15",
	color_primaries: "bt709",
	nb_frames: "48",
	time_base: "1/24000",
	side_data_list: [
		{
			side_data_type: "Content light level metadata",
			max_content: 1000,
			max_average: 400,
		},
	],
};
const ffprobe = {
	streams: [
		{
			index: 7,
			id: "0x4",
			codec_type: "audio",
			codec_name: "pcm_s24le",
			channels: 2,
		},
		video,
		{
			index: 6,
			id: "0x3",
			codec_type: "audio",
			codec_name: "eac3",
			channels: 6,
		},
	],
	format: {
		format_name: "mov,mp4",
		duration: "2.002",
		filename: "/private/input.mov",
	},
	program_version: { version: "8.1.3" },
};
const mediaInfo = {
	creatingLibrary: { version: "23.04" },
	media: {
		track: [
			{ "@type": "General", Format: "MPEG-4" },
			{ "@type": "Audio", ID: "4", Format: "Dolby E" },
			{
				"@type": "Video",
				ID: "1",
				ScanOrder: "TFF",
				ScanOrder_Original: "BFF",
				ScanType_StoreMethod: "InterleavedFields",
				colour_primaries: "BT.2020",
				colour_primaries_Source: "Stream",
				colour_primaries_Original: "BT.709",
				colour_primaries_Original_Source: "Container",
				colour_range: "Limited",
				colour_range_Source: "Container / Stream",
			},
			{
				"@type": "Audio",
				ID: "3",
				Format_Commercial_IfAny: "Dolby Digital Plus with Dolby Atmos",
			},
			{
				"@type": "Other",
				TimeCode_FirstFrame: "01:00:00;00",
				TimeCode_Source: "Container",
			},
		],
	},
};

describe("File QC structural evidence", () => {
	it("joins tracks by their identities and keeps evidence from both tools", () => {
		const result = normalizeFileQcStructure(ffprobe, mediaInfo);
		expect(result.tools).toEqual({
			ffprobeVersion: "8.1.3",
			mediaInfoVersion: "23.04",
			mediaInfoAvailable: true,
		});
		expect(result.container).toMatchObject({
			formats: ["mov", "mp4"],
			durationMs: 2_002,
		});
		expect(result.video[0]).toMatchObject({
			index: 5,
			frameRate: { num: 24_000, den: 1_001 },
			standardFrameRate: true,
			declaredFrameCount: 48,
			sampleAspectRatio: { num: 16, den: 15 },
			ffprobeScanOrder: "BFF",
			containerScanOrder: "BFF",
			bitstreamScanOrder: "BFF",
			scanOrderMatchesContainer: true,
			color: {
				primaries: {
					ffprobe: "bt709",
					container: "BT.709",
					bitstream: "BT.2020",
					matches: false,
				},
				range: { container: "Limited", bitstream: "Limited", matches: true },
			},
			hdr: { contentLightLevel: { maxCll: 1000, maxFall: 400 } },
		});
		expect(result.audio).toMatchObject([
			{ index: 6, hasAtmos: true, isDolbyE: false, skipAudioAnalysis: false },
			{ index: 7, hasAtmos: false, isDolbyE: true, skipAudioAnalysis: true },
		]);
		expect(result.timecode.mediaInfoTracks).toEqual([
			{ first: "01:00:00;00", last: null, source: "Container" },
		]);
		expect(JSON.stringify(result)).not.toContain("/private/");
	});

	it("keeps missing evidence distinct from a nonstandard rate", () => {
		const source = {
			...ffprobe,
			streams: [{ ...video, avg_frame_rate: "2997/125" }],
		};
		const result = normalizeFileQcStructure(source, null);
		expect(result.tools.mediaInfoAvailable).toBe(false);
		expect(result.video[0]).toMatchObject({
			standardFrameRate: false,
			scanOrderMatchesContainer: null,
			bitstreamScanOrder: null,
		});
		const unknown = normalizeFileQcStructure(
			{
				...source,
				streams: [{ ...video, avg_frame_rate: "0/0" }],
			},
			null,
		);
		expect(unknown.video[0]?.standardFrameRate).toBeNull();
	});

	it("uses verified MOV presentation parity and withholds an ambiguous order", () => {
		function assess(fieldOrder: string, attributes: Record<string, string>) {
			return normalizeFileQcStructure(
				{
					...ffprobe,
					format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
					streams: [{ ...video, field_order: fieldOrder }],
				},
				{
					media: {
						track: [{ "@type": "Video", ID: "1", ...attributes }],
					},
				},
			).video[0];
		}
		expect(
			assess("bt", { ScanOrder: "BFF", ScanOrder_Original: "TFF" }),
		).toMatchObject({
			ffprobeScanOrder: "TFF",
			containerScanOrder: "TFF",
			bitstreamScanOrder: "TFF",
			scanOrderMatchesContainer: true,
		});
		expect(
			assess("tb", { ScanOrder: "TFF", ScanType_Original: "Progressive" }),
		).toMatchObject({
			containerScanOrder: "BFF",
			bitstreamScanOrder: "PROGRESSIVE",
			scanOrderMatchesContainer: false,
		});
		expect(assess("tb", { ScanOrder: "TFF" })).toMatchObject({
			ffprobeScanOrder: "BFF",
			containerScanOrder: null,
			bitstreamScanOrder: null,
			scanOrderMatchesContainer: null,
		});
		for (const fieldOrder of ["tt", "bb", "unknown", "bt"]) {
			expect(
				assess(fieldOrder, { ScanOrder: "TFF", ScanOrder_Original: "BFF" }),
			).toMatchObject({
				containerScanOrder: null,
				bitstreamScanOrder: "BFF",
				scanOrderMatchesContainer: null,
			});
		}
		expect(
			assess("progressive", {
				ScanType: "Progressive",
				ScanOrder_Original: "BFF",
			}),
		).toMatchObject({
			containerScanOrder: "PROGRESSIVE",
			bitstreamScanOrder: "BFF",
			scanOrderMatchesContainer: false,
		});
	});

	it("allows an unambiguous MXF order match when ffprobe has no stream ID", () => {
		const result = normalizeFileQcStructure(
			{
				...ffprobe,
				streams: [{ index: 1, codec_type: "audio", codec_name: "pcm_s24le" }],
			},
			{
				media: {
					track: [
						{ "@type": "Audio", ID: "3", StreamOrder: "1", Format: "Dolby E" },
					],
				},
			},
		);
		expect(result.audio[0]).toMatchObject({
			isDolbyE: true,
			skipAudioAnalysis: true,
		});
		expect(result.unresolvedDolbyE).toBe(false);
	});

	it("withholds audio analysis when Dolby E is present but its track cannot be resolved", () => {
		const result = normalizeFileQcStructure(ffprobe, {
			media: {
				track: [
					{ "@type": "Audio", ID: "80", StreamOrder: "7", Format: "Dolby E" },
					{ "@type": "Audio", ID: "3", Format: "E-AC-3" },
				],
			},
		});
		expect(result.unresolvedDolbyE).toBe(true);
		expect(result.audio).toMatchObject([
			{ index: 6, isDolbyE: false, skipAudioAnalysis: false },
			{ index: 7, isDolbyE: null, skipAudioAnalysis: true },
		]);
	});

	it("attributes paired Matroska field order and withholds unknown container provenance", () => {
		function assess(format: string, original: string | undefined) {
			return normalizeFileQcStructure(
				{ ...ffprobe, format: { format_name: format }, streams: [video] },
				{
					media: {
						track: [
							{
								"@type": "Video",
								ID: "1",
								ScanOrder: "TFF",
								ScanOrder_Original: original,
							},
						],
					},
				},
			).video[0];
		}
		for (const format of ["matroska,webm", "webm"]) {
			expect(assess(format, "BFF")).toMatchObject({
				containerScanOrder: "BFF",
				bitstreamScanOrder: "BFF",
				scanOrderMatchesContainer: true,
			});
		}
		const unattributed = {
			ffprobeScanOrder: "BFF",
			containerScanOrder: null,
			bitstreamScanOrder: null,
			scanOrderMatchesContainer: null,
		};
		expect(assess("matroska,webm", undefined)).toMatchObject(unattributed);
		expect(assess("avi", "BFF")).toMatchObject(unattributed);
	});

	it("maps MXF descriptor and original essence order and withholds ambiguous lone metadata", () => {
		const source = {
			...ffprobe,
			format: { format_name: "mxf" },
			streams: [{ ...video, field_order: "tt" }],
		};
		function assess(original: string | undefined) {
			return normalizeFileQcStructure(source, {
				media: {
					track: [
						{ "@type": "General", Format: "MXF" },
						{
							"@type": "Video",
							ID: "1",
							ScanOrder: "TFF",
							ScanOrder_Original: original,
						},
					],
				},
			}).video[0];
		}
		expect(assess("BFF")).toMatchObject({
			containerScanOrder: "TFF",
			bitstreamScanOrder: "BFF",
			scanOrderMatchesContainer: false,
		});
		expect(assess(undefined)).toMatchObject({
			containerScanOrder: null,
			bitstreamScanOrder: null,
			scanOrderMatchesContainer: null,
		});
	});

	it.each([
		"pcm_s24le",
		"s302m",
	])("withholds %s on blank or contradictory payload evidence", (codec) => {
		const probe = {
			...ffprobe,
			streams: [
				{ index: 7, id: "0x4", codec_type: "audio", codec_name: codec },
			],
		};
		function assess(format?: string, orphan = false) {
			return normalizeFileQcStructure(probe, {
				media: {
					track: [
						{ "@type": "Audio", ID: "4", Format: format },
						...(orphan
							? [{ "@type": "Audio", ID: "99", Format: "Dolby E / PCM" }]
							: []),
					],
				},
			});
		}
		for (const ambiguous of [undefined, "unknown", "AAC", "SMPTE ST 302"]) {
			expect(assess(ambiguous).audio[0]).toMatchObject({
				isDolbyE: null,
				skipAudioAnalysis: true,
			});
		}
		expect(assess("PCM").audio[0]).toMatchObject({
			isDolbyE: false,
			skipAudioAnalysis: false,
		});
		const contradictory = assess("PCM", true);
		expect(contradictory.unresolvedDolbyE).toBe(true);
		expect(contradictory.audio[0]).toMatchObject({
			isDolbyE: null,
			skipAudioAnalysis: true,
		});
	});

	it("treats Dolby E on a known compressed track as contradictory evidence", () => {
		const result = normalizeFileQcStructure(ffprobe, {
			media: {
				track: [
					{ "@type": "Audio", ID: "3", Format: "Dolby E" },
					{ "@type": "Audio", ID: "4", Format: "PCM" },
				],
			},
		});
		expect(result.unresolvedDolbyE).toBe(true);
		expect(result.audio).toMatchObject([
			{ index: 6, isDolbyE: true, skipAudioAnalysis: true },
			{ index: 7, isDolbyE: null, skipAudioAnalysis: true },
		]);
	});

	it("coalesces unknown bit depth and keeps an HDR minimum luminance of zero", () => {
		const source = {
			...ffprobe,
			streams: [
				{
					index: 7,
					id: "0x4",
					codec_type: "audio",
					codec_name: "aac",
					bits_per_sample: 0,
				},
				{
					index: 8,
					id: "0x5",
					codec_type: "audio",
					codec_name: "pcm_s24le",
					bits_per_raw_sample: "0",
					bits_per_sample: 24,
				},
				{
					index: 9,
					id: "0x6",
					codec_type: "audio",
					codec_name: "aac",
					bits_per_sample: 0,
				},
				{
					...video,
					side_data_list: [
						{
							side_data_type: "Mastering display metadata",
							min_luminance: "0/10000",
							max_luminance: "1000/1",
						},
					],
				},
			],
		};
		const report = normalizeFileQcStructure(source, {
			media: {
				track: [
					{ "@type": "Audio", ID: "4", Format: "AAC", BitDepth: "16" },
					{ "@type": "Audio", ID: "5", Format: "PCM", BitDepth: "16" },
					{ "@type": "Audio", ID: "6", Format: "AAC", BitDepth: "0" },
				],
			},
		});
		expect(report.audio.map((track) => track.bitDepth)).toEqual([16, 24, null]);
		expect(report.video[0]?.hdr.masteringDisplay).toMatchObject({
			minLuminance: { num: 0, den: 1 },
			maxLuminance: { num: 1000, den: 1 },
		});
	});

	it("rejects duplicate stream identities and nonlocal process inputs", async () => {
		expect(() =>
			normalizeFileQcStructure(
				{
					...ffprobe,
					streams: [video, video],
				},
				null,
			),
		).toThrow("Invalid ffprobe stream index");
		await expect(
			inspectFileQcStructure("https://media.invalid/input"),
		).rejects.toThrow("File QC requires an absolute local path");
	});
});

describe("File QC structural subprocess boundary", () => {
	const localPath = "/private/staging/input.mov";
	const ffprobePath = "/fixture/ffprobe";
	const probeJson = { stdout: JSON.stringify(ffprobe) };

	it.each([
		"ffprobe",
		"MediaInfo",
	] as const)("waits for the real %s child to close after caller cancellation", async (tool) => {
		const directory = await mkdtemp(join(tmpdir(), "file-qc-probe-close-"));
		const launcher = join(directory, "probe");
		const { execFile } =
			await vi.importActual<typeof import("node:child_process")>(
				"node:child_process",
			);
		const realExec = promisify(execFile);
		let markReady!: () => void;
		const ready = new Promise<void>((resolve) => {
			markReady = resolve;
		});
		let closed: Promise<void> | undefined;
		let closeSignal: NodeJS.Signals | null | undefined;
		if (tool === "MediaInfo") execute.mockResolvedValueOnce(probeJson);
		execute.mockImplementationOnce((binary, args, options) => {
			const result = realExec(binary, args, options);
			closed = new Promise<void>((resolve) => {
				result.child.once("close", (_code, signal) => {
					closeSignal = signal;
					resolve();
				});
			});
			result.child.stdout?.once("data", markReady);
			return result;
		});
		const controller = new AbortController();
		const reason = new Error("Fixture canceled");
		const signal = AbortSignal.any([
			controller.signal,
			AbortSignal.timeout(4_000),
		]);
		try {
			await writeFile(
				launcher,
				"#!/bin/sh\ntrap '' TERM\nprintf 'ready\\n'\nexec /bin/sleep 30\n",
				{
					mode: 0o700,
				},
			);
			const outcome = inspectFileQcStructure(localPath, {
				ffprobePath: tool === "ffprobe" ? launcher : ffprobePath,
				mediaInfoPath: launcher,
				signal,
			}).catch((error: unknown) => error);
			await Promise.race([
				ready,
				outcome.then(() => {
					throw new Error("The fixture probe closed before it was ready");
				}),
			]);
			controller.abort(reason);
			expect(await outcome).toBe(reason);
			expect(closeSignal).toBe("SIGKILL");
		} finally {
			controller.abort(reason);
			await closed;
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("requires a confirmed MOV or MP4 container only for bounded range inspection", async () => {
		const formats = "mov,mp4,m4a,3gp,3g2,mj2";
		const probe = (
			tags: Record<string, string>,
			general: Record<string, string>,
			quickTimePcm = false,
		) => {
			execute.mockResolvedValueOnce({
				stdout: JSON.stringify({
					...ffprobe,
					format: { ...ffprobe.format, format_name: formats, tags },
					streams: quickTimePcm
						? [
								{
									index: 0,
									id: "0x2",
									codec_type: "audio",
									codec_name: "pcm_s16le",
									codec_tag_string: "sowt",
								},
							]
						: [video],
				}),
			});
			return inspectFileQcRangeStructure(
				`http://127.0.0.1:1234/${"0".repeat(64)}/0`,
				{ ffprobePath },
				async () => ({
					...mediaInfo,
					media: {
						track: [
							{ "@type": "General", ...general },
							...(quickTimePcm
								? [
										{
											"@type": "Audio",
											ID: "2",
											Format: "PCM",
											CodecID: "sowt",
										},
									]
								: []),
						],
					},
				}),
			);
		};
		const threeGp = {
			Format: "MPEG-4",
			Format_Profile: "3GPP Media Release 6 Basic",
			CodecID: "3gp6",
			CodecID_Compatible: "3gp6/isom/iso2/avc1",
		};
		await expect(
			probe(
				{ major_brand: "3gp6", compatible_brands: "3gp6isomiso2avc1" },
				threeGp,
			),
		).rejects.toThrow("confirmed MOV or MP4");
		await expect(
			probe(
				{ major_brand: "qt  ", compatible_brands: "qt  " },
				{ Format: "MPEG-4", Format_Profile: "QuickTime", CodecID: "qt  " },
			),
		).resolves.toMatchObject({ container: { rangeFamily: "MOV" } });
		await expect(
			probe(
				{ major_brand: "iso6", compatible_brands: "iso6mp41" },
				{ Format: "iso6", CodecID: "iso6", CodecID_Compatible: "iso6/mp41" },
			),
		).resolves.toMatchObject({ container: { rangeFamily: "MP4" } });
		for (const [ffprobeBrands, mediaInfoBrands] of [
			["iso6mp413gp6", "iso6/mp41/3gp6"],
			["iso6mp413gp6", "iso6/mp41"],
			["iso6mp41", "iso6/mp41/3g2b"],
			["iso6mp41mjp2", "iso6/mp41/mjp2"],
			["iso6mp41zzzz", "iso6/mp41/zzzz"],
		] as const) {
			await expect(
				probe(
					{ major_brand: "iso6", compatible_brands: ffprobeBrands },
					{
						Format: "iso6",
						CodecID: "iso6",
						CodecID_Compatible: mediaInfoBrands,
					},
				),
			).rejects.toThrow("confirmed MOV or MP4");
		}
		await expect(
			probe(
				{ major_brand: "iso6", compatible_brands: "iso6cmfcav01mp41" },
				{
					Format: "iso6",
					CodecID: "iso6",
					CodecID_Compatible: "iso6/cmfc/av01/mp41",
				},
			),
		).resolves.toMatchObject({ container: { rangeFamily: "MP4" } });
		await expect(
			probe(
				{ major_brand: "mp42", compatible_brands: "mp423gp6isom" },
				{
					Format: "MPEG-4",
					Format_Profile: "Base Media / Version 2",
					CodecID: "mp42",
					CodecID_Compatible: "mp42/3gp6/isom",
				},
			),
		).resolves.toMatchObject({ container: { rangeFamily: "MP4" } });
		await expect(
			probe(
				{ major_brand: "isom", compatible_brands: "isommp41" },
				{ ...threeGp, CodecID: "isom" },
			),
		).rejects.toThrow("confirmed MOV or MP4");
		await expect(probe({}, { Format: "QuickTime" })).rejects.toThrow(
			"confirmed MOV or MP4",
		);
		await expect(
			probe({}, { Format: "QuickTime" }, true),
		).resolves.toMatchObject({ container: { rangeFamily: "MOV" } });
		expect(
			normalizeFileQcStructure(
				{ ...ffprobe, format: { format_name: formats } },
				{ media: { track: [{ "@type": "General", ...threeGp }] } },
			).container,
		).toMatchObject({ formats: formats.split(","), mediaInfoFormat: "MPEG-4" });
	});

	it.each([
		undefined,
		"/opt/file-qc/bin/bitovp-file-qc-mediainfo",
	])("waits for supported ffprobe evidence and confines MediaInfo at %s", async (mediaInfoPath) => {
		vi.stubEnv("MEDIAINFO_PATH", undefined);
		let finish!: (value: typeof probeJson) => void;
		const probe = new Promise<typeof probeJson>((resolve) => {
			finish = resolve;
		});
		execute
			.mockReturnValueOnce(probe)
			.mockResolvedValueOnce({ stdout: JSON.stringify(mediaInfo) });
		const pending = inspectFileQcStructure("/private/staging/./input.mov", {
			ffprobePath,
			mediaInfoPath,
		});
		expect(execute).toHaveBeenCalledTimes(1);
		const linux = process.platform === "linux";
		expect(execute).toHaveBeenNthCalledWith(
			1,
			linux ? "/usr/bin/prlimit" : ffprobePath,
			expect.arrayContaining([
				"-threads",
				"1",
				"-format_whitelist",
				"-protocol_whitelist",
				"file",
				"-show_programs",
				"-show_stream_groups",
				localPath,
			]),
			expect.anything(),
		);
		if (linux) {
			expect(execute.mock.calls[0]?.[1].slice(0, 3)).toEqual([
				"--as=402653184",
				"--",
				ffprobePath,
			]);
		}
		finish(probeJson);
		await expect(pending).resolves.toMatchObject({
			tools: { mediaInfoAvailable: true },
		});
		expect(execute).toHaveBeenNthCalledWith(
			2,
			mediaInfoPath ?? "/usr/local/bin/bitovp-file-qc-mediainfo",
			["--Output=JSON", "--Full", localPath],
			expect.objectContaining({ env: {} }),
		);
	});

	it("finds a legacy MediaInfo command on PATH without passing worker settings", async () => {
		const directory = await mkdtemp(join(tmpdir(), "file-qc-path-"));
		const command = "bitovp-file-qc-mediainfo";
		const { execFile } =
			await vi.importActual<typeof import("node:child_process")>(
				"node:child_process",
			);
		try {
			await writeFile(
				join(directory, command),
				`#!/bin/sh\ntest -z "$FILE_QC_TEST_ONLY" || exit 1\nprintf '%s' '${JSON.stringify(mediaInfo)}'\n`,
				{ mode: 0o700 },
			);
			vi.stubEnv("FILE_QC_TEST_ONLY", "worker");
			vi.stubEnv("PATH", directory);
			vi.stubEnv("MEDIAINFO_PATH", command);
			execute
				.mockResolvedValueOnce(probeJson)
				.mockImplementationOnce(promisify(execFile));
			await expect(
				inspectFileQcStructure(localPath, { ffprobePath }),
			).resolves.toMatchObject({
				tools: { mediaInfoAvailable: true },
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("does not invoke MediaInfo for unsupported or failed ffprobe evidence", async () => {
		execute.mockResolvedValueOnce({
			stdout: JSON.stringify({ streams: [], format: { format_name: "hls" } }),
		});
		await expect(
			inspectFileQcStructure(localPath, { ffprobePath }),
		).rejects.toThrow("supported single-file container");
		expect(execute).toHaveBeenCalledTimes(1);
		execute.mockRejectedValueOnce(new Error("private process diagnostic"));
		await expect(
			inspectFileQcStructure(localPath, { ffprobePath }),
		).rejects.toThrow("ffprobe did not produce usable structural evidence");
		expect(execute).toHaveBeenCalledTimes(2);
	});

	it("keeps media metadata names from altering the signal log", async () => {
		for (const section of [
			{ format: { ...ffprobe.format, tags: { "two\nlines": "metadata" } } },
			{ streams: [{ ...video, tags: { language: "en\nUS" } }] },
			{ chapters: [{ tags: { "two\rlines": "metadata" } }] },
			{ programs: [{ tags: { name: "two\nlines" } }] },
			{ stream_groups: [{ tags: { "two\nlines": "metadata" } }] },
			{
				stream_groups: [
					{
						components: [
							{
								subcomponents: [
									{ type: "IAMF Annotations", "two\nlines": "metadata" },
								],
							},
						],
					},
				],
			},
			{
				stream_groups: [
					{
						components: [
							{
								subcomponents: [
									{
										pieces: [
											{
												subpieces: [
													{
														type: "IAMF Annotations",
														"two\rlines": "metadata",
													},
												],
											},
										],
									},
								],
							},
						],
					},
				],
			},
		]) {
			execute.mockResolvedValueOnce({
				stdout: JSON.stringify({ ...ffprobe, ...section }),
			});
			await expect(
				inspectFileQcStructure(localPath, { ffprobePath }),
			).rejects.toThrow(
				"File QC cannot analyze control characters in media metadata names",
			);
		}
		expect(execute).toHaveBeenCalledTimes(7);
		execute
			.mockResolvedValueOnce({
				stdout: JSON.stringify({
					...ffprobe,
					format: {
						...ffprobe.format,
						tags: { comment: "paragraph one\nparagraph two" },
					},
				}),
			})
			.mockResolvedValueOnce({ stdout: JSON.stringify(mediaInfo) });
		await expect(
			inspectFileQcStructure(localPath, { ffprobePath }),
		).resolves.toMatchObject({
			tools: { mediaInfoAvailable: true },
		});
	});

	it("withholds missing launcher evidence and fails closed when confinement fails", async () => {
		const mediaInfoPath = "/fixture/trusted-media-wrapper";
		execute
			.mockResolvedValueOnce(probeJson)
			.mockRejectedValueOnce(
				Object.assign(new Error("fixture missed"), { code: "ENOENT" }),
			);
		await expect(
			inspectFileQcStructure(localPath, { ffprobePath, mediaInfoPath }),
		).resolves.toMatchObject({ tools: { mediaInfoAvailable: false } });
		execute
			.mockResolvedValueOnce(probeJson)
			.mockRejectedValueOnce(new Error("private confinement diagnostic"));
		await expect(
			inspectFileQcStructure(localPath, { ffprobePath, mediaInfoPath }),
		).rejects.toThrow("MediaInfo did not produce usable structural evidence");
		expect(execute).toHaveBeenCalledTimes(4);
	});
});
