import { spawnSync } from "node:child_process";
import { STATIC_INGEST_URL } from "@bitovp/core";
import { describe, expect, it } from "vitest";
import { rtmpServerUrl } from "./ingest-coordinates";
import {
	type Signal,
	sendDestination,
	sendHost,
	type Target,
	testSendCommand,
	testSignal,
} from "./test-send-commands";

const ip = "192.0.2.10";
const signal: Signal = {
	width: 1920,
	height: 1080,
	videoKbps: 5000,
	pattern: "testsrc2",
	seconds: 300,
	fps: 30,
};
const fixed: Target = { kind: "rtmps-static" };
const listener: Target = { kind: "srt", ip, port: 2088, encryption: "none" };

describe("external destinations", () => {
	it.each([
		"192.0.2.10",
		"2001:db8::1",
		"[2001:db8::1]",
	])("shares the OBS address for %s", (ip) => {
		const host = ip.includes(":") ? "[2001:db8::1]" : ip;
		expect(sendHost(ip)).toBe(host);
		expect(sendDestination({ kind: "rtmp", ip, app: "a.b_C-1" })?.url).toBe(
			`${rtmpServerUrl(ip, "a.b_C-1")}/<STREAM_KEY>`,
		);
		expect(sendDestination({ ...listener, ip })?.url).toBe(
			`srt://${host}:2088?mode=caller`,
		);
	});
	it("always uses the canonical fixed /live server", () => {
		expect(sendDestination(fixed)).toEqual({
			url: `${STATIC_INGEST_URL}/<STREAM_KEY>`,
			needs: "stream-key",
		});
	});
	it.each([
		"localhost",
		"01.0.0.1",
		"[192.0.2.1]",
		"192.0.2.1\n",
		"192.0.2.1:1234",
		"example.org/path",
		"[fe80::1%eth0]",
		"[::1",
		"::1]",
		"[[::1]]",
	])("rejects %j as a host", (value) => {
		expect(sendHost(value)).toBeNull();
	});
	it.each([
		"",
		".",
		"..",
		"a/b",
		"a b",
		"α",
		"a%20b",
		"a\n",
		"a\t",
		"live?key",
		"a'b",
	])("rejects %j as an app", (app) => {
		expect(rtmpServerUrl(ip, app)).toBeNull();
		expect(
			testSendCommand({ kind: "rtmp", ip, app }, signal, "bash"),
		).toMatchObject({ state: "invalid" });
	});
	it.each([2087, 2092, 2088.5, Number.NaN])("checks port %d", (port) => {
		expect(sendDestination({ ...listener, port })).toBeNull();
	});
	it.each([
		0,
		1.5,
		Infinity,
		2147484,
		Number.MAX_SAFE_INTEGER,
	])("checks latency %d", (latencyMs) => {
		expect(sendDestination({ ...listener, latencyMs })).toBeNull();
	});
	it("uses the selected transport, units and encryption", () => {
		expect(sendDestination({ ...listener, latencyMs: 200 })).toEqual({
			url: "srt://192.0.2.10:2088?mode=caller&latency=200000",
			needs: "none",
		});
		for (const [encryption, length] of [
			["aes128", 16],
			["aes256", 32],
		] as const) {
			const target = { ...listener, encryption, port: 2091, latencyMs: 501 };
			const url =
				"srt://192.0.2.10:2091?mode=caller&latency=501000&passphrase=<PASSPHRASE>&pbkeylen=" +
				length;
			expect(sendDestination(target)).toEqual({ url, needs: "passphrase" });
			expect(testSendCommand(target, signal, "zsh")).toMatchObject({
				state: "ready",
				needs: "passphrase",
				ffmpegTemplate: expect.stringContaining(`-f mpegts '${url}'`),
			});
		}
	});
});

describe("bounded local signal", () => {
	it("takes one largest video row and breaks ties by its bitrate", () => {
		expect(
			testSignal([
				{ width: 1280, height: 720, rate: 25, bitrate: 8_000_000 },
				{ width: 3840, height: 2160, rate: 24, bitrate: 4_000_000 },
				{ width: 3840, height: 2160, rate: 60, bitrate: 7_000_000 },
			]),
		).toEqual({ ...signal, fps: 60, videoKbps: 6000 });
		expect(
			testSignal([{ width: 1281, height: 721, bitrate: 1_000_000 }]),
		).toEqual({ ...signal, width: 1280, height: 720, videoKbps: 2500 });
		expect(
			testSignal([{ width: 1080, height: 1920, rate: 25, bitrate: 3_000_700 }]),
		).toEqual({
			...signal,
			width: 606,
			height: 1080,
			fps: 25,
			videoKbps: 3001,
		});
	});
	it("does not silently correct an unknown frame rate, dimensions or invalid pattern", () => {
		expect(testSignal([])).toBeNull();
		for (const rate of [null, 0, 29.97, NaN, Infinity])
			expect(
				testSignal([{ width: 200, height: 100, rate, bitrate: 4000000 }]),
			).toBeNull();
		for (const patch of [
			{ fps: 0 },
			{ fps: 29.97 },
			{ seconds: 0 },
			{ width: 1999 },
			{ height: 721 },
			{ pattern: "unsupported" },
			{ videoKbps: 6001 },
		])
			expect(
				testSendCommand(fixed, { ...signal, ...patch } as Signal, "bash"),
			).toMatchObject({ state: "unsupported" });
	});
	it("paces both sources, bounds the signal, and leaves a placeholder only", () => {
		for (const [seconds, pattern, fps] of [
			[120, "smptebars", 25],
			[300, "testsrc2", 30],
			[720, "testsrc", 60],
		] as const) {
			const result = testSendCommand(
				fixed,
				{ ...signal, seconds, pattern, fps },
				"bash",
			);
			if (result.state !== "ready") throw new Error("expected signal");
			expect(result.ffmpegTemplate.match(/-re /g)).toHaveLength(2);
			expect(result.ffmpegTemplate).toContain(
				`${pattern}=size=1920x1080:rate=${fps}`,
			);
			expect(result.ffmpegTemplate).toContain(`-t ${seconds} -c:v libx264`);
			expect(result.ffmpegTemplate).toContain(
				"-g " +
					2 * fps +
					" -keyint_min " +
					2 * fps +
					" -sc_threshold 0 -b:v 5000k",
			);
			expect(result.ffmpegTemplate).toContain(
				"-c:a aac -b:a 128k -ar 48000 -ac 2 -f flv '" +
					STATIC_INGEST_URL +
					"/<STREAM_KEY>'",
			);
		}
	});
	it("uses masked PowerShell prompts and gives cmd no executable template", () => {
		for (const shell of ["powershell", "powershell71"] as const) {
			const result = testSendCommand(fixed, signal, shell);
			if (result.state !== "ready") throw new Error("expected signal");
			expect(result.terminalCommand).toContain(
				shell === "powershell" ? "-AsSecureString" : "-MaskInput",
			);
			expect(result.terminalCommand).toContain("& ffmpeg @ffArgs");
			expect(result.terminalCommand).toContain("finally");
			expect(result.terminalCommand).not.toContain("<STREAM_KEY>");
		}
		expect(testSendCommand(fixed, signal, "cmd")).toEqual({
			state: "unsupported",
			reasonKey: "liveSend.cmd",
		});
		expect(testSendCommand(listener, signal, "bash")).not.toHaveProperty(
			"terminalCommand",
		);
	});
	// No network, binary or actual stream key: the shell function consumes
	// arguments locally. Hosts without the alternate shell still run the
	// structural assertions.
	it.each([
		"bash",
		"zsh",
	] as const)("passes precisely one destination to the %s argument array", (shell) => {
		const command = testSendCommand(
			{ ...listener, encryption: "aes128" },
			signal,
			shell,
		);
		if (command.state !== "ready" || !command.terminalCommand)
			throw new Error("expected script");
		expect(command.terminalCommand).toContain("IFS= read -r -s secret");
		expect(command.terminalCommand).toContain(
			"trap 'unset secret extra ffArgs' EXIT",
		);
		expect(command.terminalCommand).not.toContain("<PASSPHRASE>");
		if (
			process.platform === "win32" ||
			spawnSync(shell, ["--version"]).status !== 0
		)
			return;
		const script = `ffmpeg() { printf "%s\\n" "$@"; }\n${command.terminalCommand}`;
		const run = (input: string) =>
			spawnSync(shell, ["-f", "-c", script], {
				input,
				encoding: "utf8",
				timeout: 2500,
				env: { PATH: "/usr/bin:/bin", NODE_ENV: "test" },
			});
		const ok = run("example.TEST-1_2\n");
		expect(ok.status, ok.stderr).toBe(0);
		expect(ok.stdout.trim().split("\n").slice(-2)).toEqual([
			"mpegts",
			"srt://192.0.2.10:2088?mode=caller&passphrase=example.TEST-1_2&pbkeylen=16",
		]);
		for (const input of [
			"\n",
			"\nextra\n",
			"..\n",
			"two lines\n",
			"one\ntwo\n",
			"<PASSPHRASE>\n",
		]) {
			const rejected = run(input);
			expect(rejected.status).not.toBe(0);
			expect(rejected.stdout).not.toContain("-hide_banner");
		}
	});
});
