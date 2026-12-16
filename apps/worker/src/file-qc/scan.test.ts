import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scanFileQcSignals } from "./scan";
import { normalizeFileQcStructure } from "./structure";

it.each([
	["CFR", "24/1", true, true],
	["CFR", "24/1", false, false],
	["CFR", "25/1", true, false],
	["VFR", "24/1", true, false],
	[null, "24/1", true, false],
] as const)("uses the observed clock for eligible %s intake streams (%s, enabled %s)", async (mode, nominal, checkIntakeCadence, expected) => {
	const structure = normalizeFileQcStructure(
		{
			format: { format_name: "matroska" },
			streams: [
				{
					index: 3,
					codec_type: "video",
					avg_frame_rate: "24/1",
					r_frame_rate: nominal,
				},
			],
		},
		{ media: { track: [{ "@type": "Video", FrameRate_Mode: mode }] } },
	);
	const { timeline } = await scanFileQcSignals({
		inputPath: join(tmpdir(), "master.mkv"),
		scratchDir: tmpdir(),
		structure,
		captureTimeline: true,
		checkIntakeCadence,
		ffmpegVersion: "fixture",
		supervisedRunner: {
			spawn() {
				throw new Error("unexpected spawn");
			},
			async run(_bin, args, options) {
				const tag = /activeareadetect@(v0_[0-9a-f]+)/.exec(args.join(" "))?.[1];
				options?.onStderrChunk?.(
					Buffer.from(
						`[activeareadetect@${tag} @ 0x111] [info] active=unknown reason=signal\n` +
							`[tpad@${tag} @ 0x222] [info] Decoded video frame end: pts=167 tb=1/1000\n`,
					),
				);
				options?.onStdoutChunk?.(
					Buffer.from("out_time_us=167000\nprogress=end\n"),
				);
				options?.extraOutput?.onChunk(
					Buffer.from("0 1/1000 0\n1 1/1000 42\n2 1/1000 83\n3 1/1000 125\n"),
				);
				options?.extraOutput?.onEnd();
				return { code: 0, stdout: "", stderr: "" };
			},
		},
	});
	expect(timeline).toMatchObject({
		streamIndex: 3,
		frameCount: 4,
		cadenceTicks: null,
	});
	expect(Boolean(timeline?.quantizedCadence)).toBe(expected);
});

it("keeps matched probe conflicts out of the v2 probe and degrades only the disputed shadow track", async () => {
	const probe = (channels: number) =>
		normalizeFileQcStructure(
			{
				format: { format_name: "mov" },
				streams: [
					{
						index: 1,
						id: "2",
						codec_name: "pcm_s24le",
						codec_type: "audio",
						channel_layout: "stereo",
						channels: 2,
						sample_rate: "48000",
					},
				],
			},
			{
				media: {
					track: [
						{
							"@type": "Audio",
							ID: "2",
							Format: "PCM",
							Channels: String(channels),
						},
					],
				},
			},
		);
	expect(probe(6)).toStrictEqual(probe(2));
	for (const [channels, nativeOption] of [
		[2, true],
		[6, true],
		[6, false],
		[6, null],
	] as const) {
		let graph = "";
		const probes: string[][] = [];
		let scans = 0;
		const result = await scanFileQcSignals({
			inputPath: join(tmpdir(), "stereo.mov"),
			structure: probe(channels),
			scratchDir: tmpdir(),
			ffmpegVersion: "n9.1-0-g74e4393595-fileqc17-lgpl1",
			rules: { shadow: true, loudness: false },
			supervisedRunner: {
				spawn() {
					throw Error("unexpected spawn");
				},
				async run(_bin, args, options) {
					if (args.includes("filter=audioqc")) {
						probes.push(args);
						if (nativeOption === null) throw Error("option probe unavailable");
						return {
							code: 0,
							stdout: nativeOption
								? "  channel_conflict  <boolean>    ..F.A...... probe mismatch"
								: "audioqc AVOptions:",
							stderr: "",
						};
					}
					scans++;
					options?.onStdoutChunk?.(
						Buffer.from("out_time_us=1000000\nprogress=end\n"),
					);
					graph = args.join(" ");
					return { code: 0, stdout: "", stderr: "" };
				},
			},
		});
		expect(probes).toHaveLength(channels === 2 ? 0 : 1);
		expect(probes.flat()).not.toContain("-i");
		expect(scans).toBe(1);
		expect(graph.includes("audioqc@a9000")).toBe(
			channels === 2 || nativeOption === true,
		);
		expect(graph.includes(":channel_conflict=1")).toBe(
			channels !== 2 && nativeOption === true,
		);
		expect(graph).toContain("silencedetect@a0");
		if (!nativeOption) {
			expect(graph).not.toContain("ashadow0");
			expect((await result.buildShadow?.())?.receiptsJson).toMatchObject({
				streams: [
					{
						streamIndex: 1,
						status: "INVALID_OR_INCOMPLETE",
						reason: "unknown_layout",
						allDigitalZero: "UNKNOWN",
					},
				],
			});
		}
	}
});
it("redacts the normalized input path from FFmpeg errors", async () => {
	const root = await mkdtemp(join(tmpdir(), "file-qc-scan-"));
	try {
		const executable = join(root, "ffmpeg-stub");
		await writeFile(
			executable,
			`#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-i" ]; then
    printf '[in#0 @ 0x1] [error] Error opening input %s\\n' "$2" >&2
    exit 1
  fi
  shift
done
exit 2
`,
			{ mode: 0o700 },
		);
		const structure = normalizeFileQcStructure(
			{
				format: { format_name: "matroska" },
				streams: [{ index: 0, codec_type: "video" }],
			},
			null,
		);
		const result = await scanFileQcSignals({
			inputPath: `${root}/./master.mkv`,
			scratchDir: root,
			structure,
			ffmpegPath: executable,
			ffmpegVersion: "fixture",
		});
		expect(result.exitCode).toBe(1);
		expect(JSON.stringify(result.analysis)).toContain(
			"Error opening input [LOCAL_MEDIA]",
		);
		expect(JSON.stringify(result.analysis)).not.toContain(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
