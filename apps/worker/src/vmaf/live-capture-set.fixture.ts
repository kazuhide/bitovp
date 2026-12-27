import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	enumerateLiveCaptureTargets,
	historicalLiveChannelPlanSchema,
} from "@bitovp/core";
import type { GetObjectInput, ObjectStorageBrowser } from "@bitovp/storage";
import { onTestFinished } from "vitest";
import {
	type CaptureDeps,
	type CapturedClip,
	captureRenditionSet,
} from "./live-capture";

export const NOW = Date.parse("2026-06-18T12:00:00Z");
export const requestedAt = "2026-06-18T11:59:55Z";
const credential = { provider: "AWS_S3", config: {}, secret: {} };
export function fixture(
	kind: "FMP4" | "TS" = "FMP4",
	protocol: "HLS" | "DASH" = "HLS",
	keys = ["a", "b"],
) {
	const jobDir = mkdtempSync(join(tmpdir(), "live-capture-set-"));
	onTestFinished(() => rmSync(jobDir, { recursive: true, force: true }));
	const init = kind === "FMP4";
	const ext = init ? "m4s" : "ts";
	const plan = historicalLiveChannelPlanSchema.parse({
		planVersion: 1,
		name: "ladder",
		bitmovin: { cloudRegion: "AUTO", encoderVersion: "STABLE" },
		liveInput: { key: "main", kind: "RTMP" },
		outputs: [
			{
				key: "origin",
				kind: "S3",
				bucket: "out",
				credentialId: "00000000-0000-4000-8000-000000000001",
				name: "output",
			},
		],
		ingest: [{ key: "v", inputPath: "live", position: 0 }],
		renditions: keys.map((key, i) => ({
			key,
			codec: "H264",
			ingestKey: "v",
			height: 360 * (i + 1),
			bitrate: 500000 * (i + 1),
		})),
		muxings: keys.map((key) => ({
			key,
			kind,
			streamKey: key,
			segmentLength: 1,
			segmentNaming: `s%number%.${ext}`,
			...(init ? { initSegmentName: "init.mp4" } : {}),
			destination: { outputKey: "origin", path: `out/${key}` },
		})),
		liveManifests: [
			{
				key: "manifest",
				kind: protocol,
				destination: { outputKey: "origin", path: "out" },
			},
		],
		start: { streamKey: "abcde" },
	});
	const events: string[] = [];
	const gets: GetObjectInput[] = [];
	const data = new Map<string, Buffer>();
	const versions = new Map<string, string>();
	const listedTimes = new Map<string, string | undefined>();
	const pts = new Map<string, (number | undefined)[]>();
	for (const [i, key] of keys.entries()) {
		if (init) data.set(`out/${key}/init.mp4`, Buffer.alloc(10));
		let playlist = "#EXTM3U\n";
		if (init) playlist += `#EXT-X-MAP:URI="${key}/init.mp4"\n`;
		for (let j = 0; j < 3; j++) {
			const path = `${key}/s${j}.${ext}`;
			data.set(`out/${path}`, Buffer.alloc(10, 4 * i + j + 1));
			listedTimes.set(
				`out/${path}`,
				new Date(NOW - (3 - j) * 1000).toISOString(),
			);
			playlist += `#EXTINF:1,\n${path}\n`;
		}
		data.set(`out/video_${500000 * (i + 1)}.m3u8`, Buffer.from(playlist));
		pts.set(key, [0, 1, 2]);
	}
	data.set("out/stream.mpd", Buffer.from('<MPD><Period id="initial"/></MPD>'));
	const identity = (key: string) => ({
		key,
		size: data.get(key)?.length ?? 0,
		etag: `"${versions.get(key) ?? "frozen"}"`,
		versionId: versions.get(key) ?? "frozen",
		lastModified: listedTimes.has(key)
			? listedTimes.get(key)
			: new Date(NOW - 30000).toISOString(),
	});
	const hooks: { head?: (key: string) => void; get?: (key: string) => void } =
		{};
	const browser: ObjectStorageBrowser = {
		listBuckets: async () => [],
		listObjects: async ({ prefix, includeEtag }) => {
			events.push(`LIST ${prefix}`);
			return {
				prefixes: [],
				objects: [...data.keys()]
					.filter((k) => k.startsWith(prefix ?? ""))
					.map((key) => {
						const { etag, size, lastModified } = identity(key);
						return {
							key,
							size,
							lastModified,
							...(includeEtag ? { etag } : {}),
						};
					}),
			};
		},
		headObject: async ({ key }) => {
			events.push(`HEAD ${key}`);
			hooks.head?.(key);
			return identity(key);
		},
		getObject: async (input) => {
			events.push(`GET ${input.key}`);
			gets.push(input);
			hooks.get?.(input.key);
			const body = data.get(input.key);
			if (!body) throw Error("missing fixture object");
			return Readable.from([body]);
		},
	};
	const deps: CaptureDeps = {
		makeBrowser: () => browser,
		resolveCredential: async () => credential,
		probe: {
			ffprobePath: "ffprobe",
			runner: {
				run: async (_bin, argv) => {
					const key = keys.find((k) =>
						argv.at(-1)?.endsWith(`/cap-${k}.${init ? "mp4" : "ts"}`),
					);
					if (!key) throw Error("unexpected capture path");
					const frames = pts.get(key)?.map((value, i) => ({
						pts_time: value?.toString(),
						duration_time: "1",
						pkt_pos: String(10 * (i + Number(init))),
					}));
					return { code: 0, stdout: JSON.stringify({ frames }), stderr: "" };
				},
			},
		},
	};
	const capture = (attempt?: { runStartedAt: number; connectedAt: number }) =>
		captureRenditionSet({
			deps,
			plan,
			targets: enumerateLiveCaptureTargets(plan),
			attempt,
			jobDir,
			requestedAt,
			now: NOW,
			windowSeconds: 10,
			fallbackCount: 5,
		});
	return {
		plan,
		jobDir,
		capture,
		data,
		deps,
		browser,
		versions,
		events,
		gets,
		hooks,
		listedTimes,
		pts,
	};
}

export function clipOf(set: Map<string, CapturedClip | Error>, key: string) {
	const clip = set.get(key);
	if (!clip || clip instanceof Error) throw clip ?? Error("missing clip");
	return clip;
}
