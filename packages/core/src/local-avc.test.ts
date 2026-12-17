import { describe, expect, it } from "vitest";
import { loadEnv } from "./env";
import {
	AVC_ENCODERS,
	avcDeviceArgs,
	FILE_QC_GPU_REMEDIATION_KINDS,
	isGpuRemediationRecipe,
	isLocalGpuEnabled,
	planLocalAvc,
	resolveAvcHardware,
} from "./local-avc";

const device = "/dev/dri/renderD129";
const vaapi = { encoder: "h264_vaapi", device } as const;
const nvenc = { encoder: "h264_nvenc" } as const;
const mac = { encoder: "h264_videotoolbox" } as const;

describe("local AVC hardware configuration", () => {
	it("selects a single hardware implementation per worker", () => {
		expect(resolveAvcHardware({}, "linux")).toEqual(nvenc);
		expect(resolveAvcHardware({}, "darwin")).toEqual(mac);
		const env = loadEnv({
			BITOVP_AVC_ENCODER: vaapi.encoder,
			BITOVP_VAAPI_DEVICE: device,
		});
		expect(resolveAvcHardware(env)).toEqual(vaapi);
		expect(avcDeviceArgs(vaapi)).toEqual(["-vaapi_device", device]);
		expect(avcDeviceArgs(nvenc)).toEqual([]);
		expect(avcDeviceArgs(mac)).toEqual([]);
	});
	it("refuses unsupported backends and missing or ambiguous device assignments", () => {
		for (const env of [
			{ BITOVP_AVC_ENCODER: "software" },
			{ BITOVP_AVC_ENCODER: "h264_vaapi" },
			{
				BITOVP_AVC_ENCODER: "h264_vaapi",
				BITOVP_VAAPI_DEVICE: "/dev/dri/card1",
			},
			{
				BITOVP_AVC_ENCODER: "h264_vaapi",
				BITOVP_VAAPI_DEVICE: `${device}/../card1`,
			},
			{ BITOVP_AVC_ENCODER: "h264_nvenc", BITOVP_VAAPI_DEVICE: device },
			{ BITOVP_VAAPI_DEVICE: device },
		]) {
			expect(() => loadEnv(env)).toThrow(/BITOVP_/);
			expect(() => resolveAvcHardware(env)).toThrow(/BITOVP_/);
		}
		expect(() =>
			planLocalAvc({ kind: "live" }, { ...vaapi, device: "bad" }),
		).toThrow(/device/);
	});
});

describe("local AVC command policy", () => {
	it.each(
		AVC_ENCODERS,
	)("reserves bitrate and avoids B-frame latency on %s", (encoder) => {
		const hardware = encoder === vaapi.encoder ? vaapi : { encoder };
		const live = planLocalAvc({ kind: "live", profile: "main" }, hardware);
		const preview = planLocalAvc({ kind: "preview" }, hardware);
		expect(live.codecArgs.join(" ")).toContain("-bf 0 -g 60 -profile:v main");
		expect(live.codecArgs.join(" ")).toContain(
			"-b:v 4500k -maxrate 5000k -bufsize 10000k",
		);
		expect(preview.codecArgs.join(" ")).toContain(
			"-b:v 900k -maxrate 1200k -bufsize 2400k",
		);
		expect(live.codecArgs.filter((arg) => arg.startsWith("h264_"))).toEqual([
			encoder,
		]);
		expect(preview.filter("scale=640:360")).not.toContain("bt709");
	});
	it("preserves the CPU filter graph and sets colour tags before VAAPI upload", () => {
		const avc = planLocalAvc({ kind: "editing" }, vaapi);
		expect(avc.filter("scale=1280:720,setsar=1")).toBe(
			"scale=1280:720,setsar=1,format=nv12,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,hwupload",
		);
		expect(avc.codecArgs.join(" ")).toContain(
			"-rc_mode CQP -qp 18 -pix_fmt vaapi",
		);
		expect(avc.codecArgs.join(" ")).toContain(
			"-color_primaries bt709 -color_trc bt709 -colorspace bt709",
		);
		expect(planLocalAvc({ kind: "live" }, vaapi).codecArgs.join(" ")).toContain(
			"-async_depth 1",
		);
	});
	it("distinguishes high quality preparation from editing and disables software fallback", () => {
		const avc = planLocalAvc({ kind: "preparation" }, nvenc);
		expect(avc.codecArgs.join(" ")).toContain("-cq 12 -b:v 0");
		expect(avc.filter("fps=24")).toContain("fps=24,setparams=");
		expect(
			planLocalAvc({ kind: "editing" }, nvenc).codecArgs.join(" "),
		).toContain("-cq 18");
		expect(planLocalAvc({ kind: "live" }, mac).codecArgs.join(" ")).toContain(
			"-allow_sw 0 -realtime 1",
		);
		expect(
			planLocalAvc({ kind: "editing" }, mac).codecArgs.join(" "),
		).toContain("-allow_sw 0 -q:v");
	});
	it("validates geometry-dependent controls and closes slate GOPs", () => {
		expect(
			planLocalAvc({ kind: "slate", gop: 48 }, vaapi).codecArgs.join(" "),
		).toContain("-g 48 -flags +cgop");
		expect(
			planLocalAvc({ kind: "slate", gop: 1 }, nvenc).codecArgs.join(" "),
		).toContain("-g 0 -flags +cgop");
		expect(() => planLocalAvc({ kind: "slate", gop: 0 }, nvenc)).toThrow(/GOP/);
		expect(() =>
			planLocalAvc({ kind: "live", profile: "high422" }, nvenc),
		).toThrow(/profile/);
	});
});

it("only explicit false or 0 disables the GPU and exactly four remediation recipes require it", () => {
	for (const value of [undefined, "", "1", "true", "false", "0"])
		expect(isLocalGpuEnabled({ BITOVP_LOCAL_GPU_ENABLED: value })).toBe(
			value !== "false" && value !== "0",
		);
	expect(FILE_QC_GPU_REMEDIATION_KINDS).toHaveLength(4);
	for (const kind of [
		"INVERSE_TELECINE",
		"HARD_TELECINE",
		"PILLARBOX_SCALE_PAD",
		"NORMALIZE_INTERMEDIATE_CODEC",
	])
		expect(isGpuRemediationRecipe(kind)).toBe(true);
	for (const kind of [
		"LOUDNESS_2PASS_NORMALIZE",
		"REMUX_TIMECODE",
		"REMUX_AUDIO_PASSTHROUGH",
	])
		expect(isGpuRemediationRecipe(kind)).toBe(false);
});
