import { createStoragePresetSchema } from "@bitovp/core";
import { z } from "zod";
import { toInspectionDto } from "@/app/storage/inspect-shared";
import { DEMO_BUCKET, DEMO_VOD_SAMPLE_KEY } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";
import { DEMO_OUTPUT_ID, demoLocations } from "./storage-locations";
import {
	availableDemoStorage,
	DEMO_VOD_SAMPLES,
	isDemoStorage,
} from "./vod-input-samples";

const files = [
	...DEMO_VOD_SAMPLES,
	{
		key: "samples/demo-slate.jpg",
		size: 96_000,
		kind: "IMAGE",
		durationMs: 42,
	},
	{
		key: "samples/demo-slate.ts",
		size: 3_200_000,
		kind: "VIDEO",
		durationMs: 10_000,
	},
] as const;

const target = z.strictObject({
	credentialId: z.uuid(),
	bucket: z.string(),
	objectKey: z.string(),
	objectSize: z.number().int().nonnegative().optional(),
	verifyAudioCopy: z.boolean().optional(),
});
type Inspection = {
	id: string;
	created: number;
	target: z.infer<typeof target>;
};
const iso = (time: number) => new Date(time).toISOString();
const sample = (key: string) =>
	key === DEMO_VOD_SAMPLE_KEY ? files[0] : files.find((f) => f.key === key);

function list(params: URLSearchParams, now: number) {
	const prefix = params.get("prefix") ?? "";
	const term = params.get("search")?.trim().toLowerCase();
	const ext = params.get("ext")?.trim().toLowerCase().replace(/^\./, "");
	const recursive = !!(term || ext);
	const keys: string[] = files.map((f) => f.key);
	if (prefix === DEMO_VOD_SAMPLE_KEY) keys.push(prefix);
	const matches = keys.filter((key) => key.startsWith(prefix));
	const prefixes = new Set<string>();
	if (!recursive) {
		for (const key of [...matches, "encodings/", "live/studio/"]) {
			if (!key.startsWith(prefix)) continue;
			const slash = key.indexOf("/", prefix.length);
			if (slash >= 0) prefixes.add(key.slice(0, slash + 1));
		}
	}
	return {
		prefixes: [...prefixes].sort(),
		objects: matches
			.filter((key) =>
				recursive
					? (!term || key.toLowerCase().includes(term)) &&
						(!ext || key.toLowerCase().endsWith(`.${ext}`))
					: !key.slice(prefix.length).includes("/"),
			)
			.map((key) => ({
				key,
				size: sample(key)?.size,
				lastModified: iso(now - 86400000),
			})),
		...(recursive && {
			scan: {
				scannedObjects: matches.length,
				scannedPages: 1,
				scanLimitReached: false,
				matchLimitReached: false,
				complete: true,
			},
		}),
	};
}

// Only catalog metadata enters a result. No media bytes, signed URLs or
// customer credentials exist in the site.
function probe(file: (typeof files)[number]) {
	const wav = file.kind === "AUDIO";
	const image = file.kind === "IMAGE";
	const ts = file.key.endsWith(".ts");
	const streams = [
		...(wav
			? []
			: [
					{
						index: 0,
						codec_type: "video",
						codec_name: image
							? file.key.endsWith(".png")
								? "png"
								: "mjpeg"
							: "h264",
						width: 1920,
						height: 1080,
						r_frame_rate: "24/1",
					},
				]),
		...(image
			? []
			: [
					{
						index: wav ? 0 : 1,
						codec_type: "audio",
						codec_name: wav ? "pcm_s16le" : "aac",
						channels: 2,
						channel_layout: "stereo",
						sample_rate: "48000",
						bit_rate: wav ? "1536000" : "128000",
					},
				]),
	];
	return {
		format: {
			format_name: image ? "image2" : wav ? "wav" : ts ? "mpegts" : "mp4",
			duration: String(file.durationMs / 1000),
			nb_streams: streams.length,
		},
		streams,
	};
}

export function createDemoStorageRoutes({
	json,
	runtime,
	readBody,
	containsSecret,
	now,
}: DemoRouteOptions & { containsSecret: (value: unknown) => boolean }) {
	const fail = (error: string, status = 422) => json({ error }, status);
	function dto({ id, target, created }: Inspection) {
		const stage = runtime.stage(created);
		const file = sample(target.objectKey);
		const completed = stage === 2 && file;
		return toInspectionDto({
			id,
			...target,
			status: (["PENDING", "RUNNING", "FINISHED"] as const)[stage],
			createdAt: new Date(created),
			updatedAt: new Date(created + ([0, 800, 1800] as const)[stage]),
			probe: completed ? probe(file) : null,
			bytesRead: completed ? file.size : null,
			sourceIdentity: completed
				? { size: file.size, versionId: "demo-v1" }
				: null,
			error: null,
		});
	}
	return {
		reset() {
			/* All state belongs to runtime. */
		},
		async route(request: Request, url: URL) {
			const { pathname, searchParams: params } = url;
			const method = request.method;
			const browse = pathname.match(
				/^\/api\/credentials\/([^/]+)\/storage\/(buckets|objects)$/,
			);
			if (browse && method === "GET") {
				const buckets = browse[2] === "buckets";
				// Leave non-browsable provider requests to the standard unsupported route.
				if (
					!isDemoStorage({ credentialId: browse[1] ?? "", bucket: DEMO_BUCKET })
				)
					return;
				if (
					!availableDemoStorage(runtime, browse[1] ?? "") ||
					(!buckets && params.get("bucket") !== DEMO_BUCKET)
				)
					return fail("DEMO_STORAGE_NOT_FOUND", 404);
				return json(buckets ? { buckets: [DEMO_BUCKET] } : list(params, now()));
			}
			const preset = pathname.match(/^\/api\/storage-presets(?:\/([^/]+))?$/);
			if (preset) {
				const id = preset[1];
				const body = method === "POST" ? await readBody(request) : undefined;
				const locations = demoLocations(runtime);
				if (!id && method === "GET") return json(locations);
				if (!id && method === "POST") {
					const parsed = createStoragePresetSchema.safeParse(body);
					if (
						!parsed.success ||
						!isDemoStorage(parsed.data) ||
						!availableDemoStorage(runtime, parsed.data.credentialId) ||
						containsSecret(parsed.data) ||
						!parsed.data.label.trim() ||
						parsed.data.prefix.length > 1024
					)
						return fail("INVALID_STORAGE_PRESET");
					if (
						locations.length >= 25 ||
						locations.some((l) => l.label === parsed.data.label)
					)
						return fail("STORAGE_PRESET_CONFLICT", 409);
					const time = iso(now());
					const row = {
						...parsed.data,
						id: crypto.randomUUID(),
						createdAt: time,
						updatedAt: time,
					};
					runtime.write("locations", [...locations, row]);
					return json(row, 201);
				}
				if (id && method === "DELETE") {
					if (!locations.some((l) => l.id === id))
						return fail("STORAGE_PRESET_NOT_FOUND", 404);
					const watch = runtime.read<
						{ outputLocationPresetId?: string | null }[]
					>("watch", [{ outputLocationPresetId: DEMO_OUTPUT_ID }]);
					if (watch.some((w) => w.outputLocationPresetId === id))
						return fail("STORAGE_PRESET_IN_USE", 409);
					runtime.write(
						"locations",
						locations.filter((l) => l.id !== id),
					);
					return json({ id });
				}
				return;
			}
			const inspection = pathname.match(
				/^\/api\/storage-inspections(?:\/([^/]+))?$/,
			);
			if (!inspection) return;
			const id = inspection[1];
			if (id && method === "GET") {
				const row = runtime
					.read<Inspection[]>("inspections", [])
					.find((row) => row.id === id);
				return row && availableDemoStorage(runtime, row.target.credentialId)
					? json(dto(row))
					: fail("INSPECTION_NOT_FOUND", 404);
			}
			if (id || (method !== "GET" && method !== "POST")) return;
			const parsed = target.safeParse(
				method === "POST"
					? await readBody(request)
					: {
							credentialId: params.get("credentialId"),
							bucket: params.get("bucket"),
							objectKey: params.get("objectKey"),
						},
			);
			if (
				!parsed.success ||
				!isDemoStorage(parsed.data) ||
				!availableDemoStorage(runtime, parsed.data.credentialId) ||
				!sample(parsed.data.objectKey)
			)
				return fail("DEMO_SAMPLE_NOT_FOUND", 404);
			const rows = runtime.read<Inspection[]>("inspections", []);
			if (method === "POST") {
				const row = {
					id: crypto.randomUUID(),
					target: parsed.data,
					created: now(),
				};
				runtime.write("inspections", [row, ...rows].slice(0, 60));
				return json(dto(row), 202);
			}
			const recent = rows
				.filter(
					({ target }) =>
						target.credentialId === parsed.data.credentialId &&
						target.bucket === parsed.data.bucket &&
						target.objectKey === parsed.data.objectKey,
				)
				.slice(0, 20)
				.map(dto);
			return json({
				latest: recent[0] ?? null,
				...(params.get("history") === "1" && {
					history: recent.map(({ id, status, createdAt, bytesRead }) => ({
						id,
						status,
						createdAt,
						bytesRead,
					})),
				}),
			});
		},
	};
}
