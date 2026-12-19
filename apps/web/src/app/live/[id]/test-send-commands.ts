import { SRT_LISTENER_PORTS, STATIC_INGEST_URL } from "@bitovp/core";
import { z } from "zod";
import type { MessageKey } from "@/lib/i18n";

export type Target =
	| { kind: "rtmp"; ip: string; app: string }
	| { kind: "rtmps-static" }
	| {
			kind: "srt";
			ip: string;
			port: number;
			latencyMs?: number;
			encryption: "none" | "aes128" | "aes256";
	  };

export type Signal = {
	width: number;
	height: number;
	fps: number;
	videoKbps: number;
	pattern: "testsrc2" | "testsrc" | "smptebars";
	seconds: 120 | 300 | 720;
};

export type Shell = "bash" | "zsh" | "powershell" | "powershell71" | "cmd";
type VideoRow = {
	width?: number;
	height: number | null;
	rate?: number | null;
	bitrate: number | null;
};
type Rejected = {
	state: "invalid" | "unsupported" | "pending";
	reasonKey: MessageKey;
};
type Destination = { url: string; needs: "stream-key" | "passphrase" | "none" };
export type SendHelp =
	| Rejected
	| {
			state: "ready";
			ffmpegTemplate: string;
			terminalCommand?: string;
			needs: Destination["needs"];
	  };

const ipLiteral = z.union([z.ipv4(), z.ipv6()]);
/** URL hosts are literals. In particular, never parse a URL supplied by a plan. */
export function sendHost(ip: string): string | null {
	if (typeof ip !== "string") return null;
	const bare =
		ip.startsWith("[") && ip.endsWith("]") && ip.includes(":")
			? ip.slice(1, -1)
			: ip;
	if (/[^a-fA-F0-9.:]/.test(bare) || !ipLiteral.safeParse(bare).success)
		return null;
	return bare.includes(":") ? `[${bare}]` : bare;
}

function positive(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

/** Keep all four media parameters on the same rendition. No audio sample rate here. */
export function testSignal(rows: readonly VideoRow[]): Signal | null {
	let largest:
		| {
				area: number;
				width: number;
				height: number;
				rate?: number | null;
				bitrate: number;
		  }
		| undefined;
	for (const { width, height, rate, bitrate } of rows) {
		if (!positive(width) || !positive(height) || !positive(bitrate))
			return null;
		const area = width * height;
		if (!Number.isSafeInteger(area)) return null;
		if (
			!largest ||
			area > largest.area ||
			(area === largest.area && bitrate > largest.bitrate)
		)
			largest = { area, width, height, rate, bitrate };
	}
	if (!largest) return null;
	const fps = largest.rate === undefined ? 30 : largest.rate;
	const scale = Math.min(1, 1920 / largest.width, 1080 / largest.height);
	const width = 2 * Math.floor((largest.width * scale) / 2);
	const height = 2 * Math.floor((largest.height * scale) / 2);
	if (!positive(fps) || fps > 120 || !width || !height) return null;
	return {
		width,
		height,
		fps,
		videoKbps: Math.min(
			6000,
			Math.max(2500, Math.round(largest.bitrate / 1000)),
		),
		seconds: 300,
		pattern: "testsrc2",
	};
}

function validSignal(s: Signal) {
	return (
		positive(s.width) &&
		s.width <= 1920 &&
		s.width % 2 === 0 &&
		positive(s.height) &&
		s.height <= 1080 &&
		s.height % 2 === 0 &&
		positive(s.fps) &&
		s.fps <= 120 &&
		positive(s.videoKbps) &&
		s.videoKbps >= 2500 &&
		s.videoKbps <= 6000 &&
		["testsrc2", "testsrc", "smptebars"].includes(s.pattern) &&
		[120, 300, 720].includes(s.seconds)
	);
}

/** Keep the OBS server and command generator on the same validation path. */
export function rtmpServerUrl(
	encoderIp: string | null,
	applicationName = "live",
): string | null {
	const host = encoderIp && sendHost(encoderIp);
	if (
		!host ||
		typeof applicationName !== "string" ||
		!applicationName ||
		/[^A-Za-z0-9._-]/.test(applicationName) ||
		applicationName === "." ||
		applicationName === ".."
	)
		return null;
	return `rtmp://${host}/${applicationName}`;
}
export function sendDestination(target: Target): Destination | null {
	if (target.kind === "rtmps-static")
		return { url: `${STATIC_INGEST_URL}/<STREAM_KEY>`, needs: "stream-key" };
	if (target.kind === "rtmp") {
		const server = rtmpServerUrl(target.ip, target.app);
		return server
			? { url: `${server}/<STREAM_KEY>`, needs: "stream-key" }
			: null;
	}
	const host = sendHost(target.ip);
	if (!host) return null;
	if (
		target.kind !== "srt" ||
		!SRT_LISTENER_PORTS.some((port) => port === target.port)
	)
		return null;
	let url = `srt://${host}:${target.port}?mode=caller`;
	if (target.latencyMs !== undefined) {
		if (!positive(target.latencyMs) || target.latencyMs * 1000 > 2147483647)
			return null;
		url += `&latency=${target.latencyMs * 1000}`;
	}
	if (target.encryption === "none") return { url, needs: "none" };
	if (target.encryption !== "aes128" && target.encryption !== "aes256")
		return null;
	return {
		url:
			url +
			"&passphrase=<PASSPHRASE>&pbkeylen=" +
			(target.encryption === "aes128" ? 16 : 32),
		needs: "passphrase",
	};
}

const quote = (arg: string) => `'${arg}'`;

/** The terminal receives a fixed script with no secret. Read one masked line
 * there, validate it, and append the destination as one final argument.
 * No eval, clipboard access, or application-side command execution. */
function terminalCommand(args: string[], dest: Destination, shell: Shell) {
	const phrase = dest.needs === "passphrase";
	const [left = "", right = ""] = dest.url.split(
		phrase ? "<PASSPHRASE>" : "<STREAM_KEY>",
	);
	const prompt = phrase ? "SRT passphrase" : "Stream key";
	if (shell === "bash" || shell === "zsh") {
		return [
			"(",
			"set +x",
			"export LC_ALL=C",
			"trap 'unset secret extra ffArgs' EXIT",
			"trap 'exit 1' HUP INT TERM",
			`printf '%s ' ${quote(prompt)}`,
			"IFS= read -r -s secret || exit 1",
			"printf '\\n'",
			"extra=''",
			'if IFS= read -r -s -t 1 extra || [ -n "$extra" ]; then exit 1; fi',
			"case \"$secret\" in ''|.|..|*[!A-Za-z0-9._-]*) exit 1 ;; esac",
			"ffArgs=(" +
				args.map(quote).join(" ") +
				" " +
				quote(left) +
				'"$secret"' +
				quote(right) +
				")",
			`ffmpeg "\${ffArgs[@]}"`,
			")",
		].join("\n");
	}
	return [
		"& {",
		"$secure = $null",
		"try {",
		...(shell === "powershell71"
			? [`$secret = Read-Host ${quote(prompt)} -MaskInput`]
			: [
					`$secure = Read-Host ${quote(prompt)} -AsSecureString`,
					"$secret = ([System.Management.Automation.PSCredential]::new('sender', $secure)).GetNetworkCredential().Password",
				]),
		"if ($secret -cnotmatch '\\A(?!\\.{1,2}\\z)[A-Za-z0-9._-]+\\z') { return }",
		`$destination = ${quote(left)} + $secret + ${quote(right)}`,
		`$ffArgs = @(${args.map(quote).join(", ")}, $destination)`,
		"& ffmpeg @ffArgs",
		"} finally {",
		"$secret = $destination = $ffArgs = $null",
		"if ($null -ne $secure) { $secure.Dispose() }",
		"}",
		"}",
	].join("\n");
}

export function testSendCommand(
	target: Target,
	signal: Signal | null,
	shell: Shell,
): SendHelp {
	if (!["bash", "zsh", "powershell", "powershell71"].includes(shell))
		return { state: "unsupported", reasonKey: "liveSend.cmd" };
	const dest = sendDestination(target);
	if (!dest) return { state: "invalid", reasonKey: "liveSend.invalid" };
	if (!signal || !validSignal(signal))
		return { state: "unsupported", reasonKey: "liveSend.signalUnknown" };
	const { width, height, fps, pattern, videoKbps, seconds } = signal;
	const gop = String(fps * 2);
	const args = [
		"-hide_banner",
		"-re",
		"-f",
		"lavfi",
		"-i",
		`${pattern}=size=${width}x${height}:rate=${fps}`,
		"-re",
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=1000:sample_rate=48000",
		"-map",
		"0:v:0",
		"-map",
		"1:a:0",
		"-t",
		String(seconds),
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-tune",
		"zerolatency",
		"-pix_fmt",
		"yuv420p",
		"-g",
		gop,
		"-keyint_min",
		gop,
		"-sc_threshold",
		"0",
		"-b:v",
		`${videoKbps}k`,
		"-c:a",
		"aac",
		"-b:a",
		"128k",
		"-ar",
		"48000",
		"-ac",
		"2",
		"-f",
		target.kind === "srt" ? "mpegts" : "flv",
	];
	return {
		state: "ready",
		needs: dest.needs,
		ffmpegTemplate: ["ffmpeg", ...args, quote(dest.url)].join(" "),
		...(dest.needs !== "none"
			? { terminalCommand: terminalCommand(args, dest, shell) }
			: {}),
	};
}
