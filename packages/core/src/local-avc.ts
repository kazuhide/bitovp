/** CPU-only is an explicit opt-out. Invalid configuration is rejected at boot. */
export function isLocalGpuEnabled(
	env: { BITOVP_LOCAL_GPU_ENABLED?: string } | NodeJS.ProcessEnv = process.env,
): boolean {
	return (
		env.BITOVP_LOCAL_GPU_ENABLED !== "false" &&
		env.BITOVP_LOCAL_GPU_ENABLED !== "0"
	);
}

export const FILE_QC_GPU_REMEDIATION_KINDS = [
	"INVERSE_TELECINE",
	"HARD_TELECINE",
	"PILLARBOX_SCALE_PAD",
	"NORMALIZE_INTERMEDIATE_CODEC",
] as const;

export function isGpuRemediationRecipe(
	kind: string,
): kind is (typeof FILE_QC_GPU_REMEDIATION_KINDS)[number] {
	return FILE_QC_GPU_REMEDIATION_KINDS.some((recipe) => recipe === kind);
}

/** Local 8-bit 4:2:0 AVC. Only the operator selects a hardware device.
 * A failed encoder must fail the job instead of changing its processing path. */
export const AVC_ENCODERS = [
	"h264_nvenc",
	"h264_vaapi",
	"h264_videotoolbox",
] as const;
export type AvcHardware =
	| { encoder: "h264_nvenc" | "h264_videotoolbox" }
	| { encoder: "h264_vaapi"; device: string };

type AvcEnv = {
	BITOVP_AVC_ENCODER?: string;
	BITOVP_VAAPI_DEVICE?: string;
};

function isRenderNode(device: string | undefined): device is string {
	return (
		typeof device === "string" && /^\/dev\/dri\/renderD[0-9]+$/.test(device)
	);
}

export function resolveAvcHardware(
	env: AvcEnv = {
		BITOVP_AVC_ENCODER: process.env.BITOVP_AVC_ENCODER,
		BITOVP_VAAPI_DEVICE: process.env.BITOVP_VAAPI_DEVICE,
	},
	platform: string = process.platform,
): AvcHardware {
	const encoder =
		env.BITOVP_AVC_ENCODER ||
		(platform === "darwin" ? "h264_videotoolbox" : "h264_nvenc");
	const device = env.BITOVP_VAAPI_DEVICE;
	if (encoder === "h264_vaapi") {
		if (!isRenderNode(device))
			throw new Error(
				"h264_vaapi requires BITOVP_VAAPI_DEVICE=/dev/dri/renderD<number>",
			);
		return { encoder, device };
	}
	if (encoder !== "h264_nvenc" && encoder !== "h264_videotoolbox")
		throw new Error("Unsupported BITOVP_AVC_ENCODER");
	if (device)
		throw new Error(
			"BITOVP_VAAPI_DEVICE requires BITOVP_AVC_ENCODER=h264_vaapi",
		);
	return { encoder };
}

/** Insert once before any inputs, only for commands that encode video. */
export function avcDeviceArgs(hardware: AvcHardware): string[] {
	if (hardware.encoder === "h264_vaapi") {
		if (!isRenderNode(hardware.device)) throw new Error("Invalid VAAPI device");
		return ["-vaapi_device", hardware.device];
	}
	if (!AVC_ENCODERS.includes(hardware.encoder))
		throw new Error("Unsupported AVC encoder");
	return [];
}

type AvcPurpose =
	| { kind: "live"; profile?: string }
	| { kind: "slate"; gop: number }
	| { kind: "preview" | "preparation" | "editing" };

// Backend controls use independent scales. Keep preview and live on explicit
// VBV budgets. Offline quality targets must be qualified per device.
const quality = {
	slate: { cq: "22", qp: "22", videotoolbox: "72" },
	editing: { cq: "18", qp: "18", videotoolbox: "82" },
	preparation: { cq: "12", qp: "12", videotoolbox: "92" },
};

function rateControl(purpose: AvcPurpose, hardware: AvcHardware): string[] {
	const rate =
		purpose.kind === "live"
			? ["-b:v", "4500k", "-maxrate", "5000k", "-bufsize", "10000k"]
			: ["-b:v", "900k", "-maxrate", "1200k", "-bufsize", "2400k"];
	const target =
		purpose.kind === "live" || purpose.kind === "preview"
			? undefined
			: quality[purpose.kind];
	const live = purpose.kind === "live";
	switch (hardware.encoder) {
		case "h264_nvenc":
			return [
				"-preset",
				"p4",
				"-tune",
				live ? "ll" : "hq",
				"-rc",
				"vbr",
				"-rc-lookahead",
				"0",
				"-no-scenecut",
				"1",
				"-forced-idr",
				"1",
				...(live ? ["-zerolatency", "1", "-delay", "0"] : []),
				...(target ? ["-cq", target.cq, "-b:v", "0"] : rate),
			];
		case "h264_vaapi":
			return [
				"-idr_interval",
				"0",
				...(live ? ["-async_depth", "1"] : []),
				...(target
					? ["-rc_mode", "CQP", "-qp", target.qp]
					: ["-rc_mode", "VBR", ...rate]),
			];
		case "h264_videotoolbox":
			return [
				"-allow_sw",
				"0",
				...(live ? ["-realtime", "1"] : []),
				...(target ? ["-q:v", target.videotoolbox, "-b:v", "0"] : rate),
			];
	}
}

/** The upload must follow the last CPU filter. Apply the same colour tags to
 * the frames and the muxer only for already qualified or converted BT.709. */
export function planLocalAvc(
	purpose: AvcPurpose,
	hardware: AvcHardware = resolveAvcHardware(),
) {
	const vaapi = hardware.encoder === "h264_vaapi";
	const bt709 = purpose.kind === "preparation" || purpose.kind === "editing";
	const gop = purpose.kind === "slate" ? purpose.gop : 60;
	if (!Number.isSafeInteger(gop) || gop < 1) throw new Error("Invalid AVC GOP");
	const profile = purpose.kind === "live" ? purpose.profile : "high";
	if (profile !== undefined && !["baseline", "main", "high"].includes(profile))
		throw new Error("The local AVC encoder cannot pin this profile");
	return {
		globalArgs: avcDeviceArgs(hardware),
		filter(chain = "") {
			return [
				chain,
				...(vaapi ? ["format=nv12"] : []),
				...(bt709
					? ["setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709"]
					: []),
				...(vaapi ? ["hwupload"] : []),
			]
				.filter(Boolean)
				.join(",");
		},
		codecArgs: [
			"-c:v",
			hardware.encoder,
			...rateControl(purpose, hardware),
			"-pix_fmt",
			vaapi ? "vaapi" : "yuv420p",
			"-bf",
			"0",
			// NVENC reserves 0 for all-intra and requires inter GOPs > 1.
			"-g",
			hardware.encoder === "h264_nvenc" && gop === 1 ? "0" : String(gop),
			...(purpose.kind === "slate" ? ["-flags", "+cgop"] : []),
			...(profile
				? [
						"-profile:v",
						vaapi && profile === "baseline" ? "constrained_baseline" : profile,
					]
				: []),
			...(bt709
				? [
						"-color_primaries",
						"bt709",
						"-color_trc",
						"bt709",
						"-colorspace",
						"bt709",
					]
				: []),
		],
	};
}
