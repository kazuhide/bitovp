import { localGpuAllows } from "@bitovp/core/local-gpu";
import {
	favoriteReferenceKey,
	getCloudTimelineRequirements,
	getVodInputTimelineDurationMs,
	resolveVodInputTimeline,
	type VodInputFavoriteWire,
	type VodInputPreviewResult,
	type VodInputPreviewTask,
	type VodInputTimelineSource,
	validateVodInputPreview,
	validateVodInputTimeline,
	vodInputFavoriteCreateSchema,
	vodInputFavoritesResponseSchema,
	vodInputPreviewSubmissionSchema,
	vodInputPreviewTaskSchema,
	vodInputTimelineHasSubframeVideo,
} from "@bitovp/core/vod-input-timeline";
import { DEMO_STORAGE_ID } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";
import {
	type DemoIllustration,
	demoSample,
	illustrateTimeline,
	isDemoStorage,
	preparedMedia,
	sampleFacts,
} from "./vod-input-samples";

const previewPath = "/api/vod/input-previews";
const favoritesPath = "/api/vod/input-favorites";
const hour = 3_600_000;
const limitPerKind = 16;
type Stored = { task: VodInputPreviewTask; illustration?: DemoIllustration };

async function hash(value: unknown) {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	return Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");
}

export function createDemoVodInputRoutes({
	json,
	readBody,
	now,
	runtime,
}: DemoRouteOptions) {
	function failure(status: number, code: string) {
		return json({ error: code, details: { code } }, status);
	}
	const invalidSource = () => failure(422, "SOURCE_NOT_READY");
	const missing = () => failure(404, "PREVIEW_NOT_FOUND");
	const history = () =>
		runtime
			.read<Stored[]>("vodInputs", [])
			.filter(({ task }) => Date.parse(task.expiresAt) > now());
	function save(entry: Stored) {
		// Keep probes and prepared stills usable through repeated preview edits.
		let count = 0;
		const keep = history().filter(
			({ task }) =>
				task.id !== entry.task.id &&
				(task.kind !== entry.task.kind || ++count < limitPerKind),
		);
		runtime.write("vodInputs", [entry, ...keep]);
	}
	function snapshot(task: VodInputPreviewTask): VodInputPreviewTask {
		if (task.kind === "PROBE" || task.status === "CANCELED") return task;
		const step = runtime.stage(Date.parse(task.createdAt));
		if (step === 2) return task;
		const { result: _, ...identity } = task;
		return {
			...identity,
			status: step === 0 ? "PENDING" : "RUNNING",
			stage: step === 0 ? "QUEUED" : "RUNNING",
		};
	}
	function probeFacts(source: VodInputTimelineSource, jobs: Stored[]) {
		const sample = sampleFacts(source);
		if (sample) return sample;
		// The editor immediately probes the new MP4 after placing a still.
		// A matching-looking output path is not sufficient evidence.
		for (const { task } of jobs) {
			const clip = task.result?.prepared;
			if (
				clip &&
				snapshot(task).status === "SUCCEEDED" &&
				favoriteReferenceKey(source) === favoriteReferenceKey(clip.source)
			)
				return { ...clip.facts, key: source.key };
		}
	}

	async function submit(request: Request) {
		const parsed = vodInputPreviewSubmissionSchema.safeParse(
			await readBody(request),
		);
		if (!parsed.success) return failure(400, "INVALID_PREVIEW_REQUEST");
		const input = parsed.data;
		const gpu = runtime.gpu();
		if (!localGpuAllows(input.kind, gpu))
			return failure(409, "LOCAL_GPU_DISABLED");
		if ("output" in input && !isDemoStorage(input.output))
			return failure(422, "IMAGE_OUTPUT_UNSUPPORTED");
		const image =
			input.kind === "IMAGE_PREPARE" ? sampleFacts(input.source) : undefined;
		if (
			input.kind === "IMAGE_PREPARE" &&
			(!image || demoSample(input.source)?.kind !== "IMAGE")
		)
			return invalidSource();
		const requestHash = await hash(
			image ? { ...input, sourceIdentity: image.identity } : input,
		);
		const id = crypto.randomUUID();
		const timestamp = now();
		let expiresAt = timestamp + (input.kind === "PREVIEW" ? 2 : 24) * hour;
		const jobs = history();
		let result: VodInputPreviewResult;
		let illustration: DemoIllustration | undefined;
		if (input.kind === "PROBE") {
			const sources = [];
			for (const source of input.sources) {
				const facts = probeFacts(source, jobs);
				if (!facts) return invalidSource();
				sources.push(facts);
			}
			result = { sources };
		} else if (input.kind === "IMAGE_PREPARE") {
			const { source, facts, sha256 } = preparedMedia(
				id,
				input.output,
				input.durationMs,
				requestHash,
			);
			result = {
				prepared: {
					source,
					facts,
					sha256,
					requestedDurationMs: input.durationMs,
				},
			};
		} else {
			const probe = jobs.find(
				({ task }) => task.id === input.probeId && task.kind === "PROBE",
			)?.task;
			const facts = probe?.result?.sources;
			if (!probe || !facts) return missing();
			expiresAt = Math.min(expiresAt, Date.parse(probe.expiresAt));
			const issues =
				input.kind === "PREVIEW"
					? validateVodInputPreview(input, facts)
					: validateVodInputTimeline(input.document, facts, {
							requireVideo: true,
						});
			if (issues[0]) return failure(422, issues[0].code);
			const durationMs = getVodInputTimelineDurationMs(input.document);
			const range = input.kind === "PREVIEW" ? input.range : undefined;
			if (range && range.startMs + range.durationMs > durationMs)
				return failure(422, "PREVIEW_RANGE_INVALID");
			const mainKey = resolveVodInputTimeline(
				input.document,
			).mainVideoSourceKey;
			const rate = range
				? { num: 30, den: 1 }
				: facts.find((s) => s.key === mainKey)?.video?.frameRate;
			if (rate && vodInputTimelineHasSubframeVideo(input.document, rate, range))
				return failure(422, "TIMELINE_INTERVAL_TOO_SHORT");
			if (input.kind === "PREVIEW") {
				illustration = illustrateTimeline(input.document, facts);
				result = {
					preview: {
						...input.range,
						size: input.range.durationMs * 100,
						sha256: requestHash,
					},
				};
			} else if (input.mode === "CLOUD_CONCATENATION") {
				const spec = getCloudTimelineRequirements(input.document, facts);
				if (!spec) return failure(422, "TIMELINE_CLOUD_UNSUPPORTED");
				result = {
					cloudConcatenation: spec.fillerDurationMs
						? {
								filler: preparedMedia(
									id,
									input.output,
									spec.fillerDurationMs,
									requestHash,
									spec,
								),
							}
						: {},
				};
			} else {
				result = {
					preparation: {
						...preparedMedia(id, input.output, durationMs, requestHash),
						profile: gpu
							? "H264_CRF12_AAC320_SDR8_V1"
							: "AV1_CPU_AAC320_SDR8_V1",
					},
				};
			}
		}
		const task = vodInputPreviewTaskSchema.parse({
			id,
			kind: input.kind,
			status: "SUCCEEDED",
			stage: "READY",
			requestHash,
			createdAt: new Date(timestamp).toISOString(),
			expiresAt: new Date(expiresAt).toISOString(),
			result,
		});
		save({ task, illustration });
		if (input.kind !== "PROBE") runtime.notify("vod");
		return json({ task: snapshot(task) }, input.kind === "PROBE" ? 200 : 202);
	}

	function favorites() {
		return vodInputFavoritesResponseSchema.parse({
			favorites: runtime.read<VodInputFavoriteWire[]>("vodFavorites", []),
		}).favorites;
	}

	async function pin(request: Request) {
		const parsed = vodInputFavoriteCreateSchema.safeParse(
			await readBody(request),
		);
		if (!parsed.success) return failure(400, "INVALID_FAVORITE");
		const sample = demoSample(parsed.data);
		if (sample?.kind !== parsed.data.kind) return invalidSource();
		const list = favorites();
		const stored = list.find(
			(item) =>
				favoriteReferenceKey(item) === favoriteReferenceKey(parsed.data),
		);
		if (stored) return json({ favorite: stored }, 201);
		const favorite: VodInputFavoriteWire = {
			...parsed.data,
			id: crypto.randomUUID(),
			availability: "AVAILABLE",
			inputKind:
				parsed.data.credentialId === DEMO_STORAGE_ID ? "S3" : "GENERIC_S3",
		};
		runtime.write("vodFavorites", [...list, favorite]);
		return json({ favorite }, 201);
	}

	return {
		async route(request: Request, url: URL): Promise<Response | undefined> {
			const path = url.pathname.replace(/\/$/, "");
			const method = request.method;
			if (path === previewPath && method === "POST") return submit(request);
			const match =
				/^\/api\/vod\/input-previews\/([^/]+)(\/illustration)?$/.exec(path);
			if (match && (method === "GET" || method === "DELETE")) {
				const entry = history().find(({ task }) => task.id === match[1]);
				if (!entry) return missing();
				const task = snapshot(entry.task);
				if (match[2]) {
					if (
						method !== "GET" ||
						!entry.illustration ||
						task.status !== "SUCCEEDED"
					)
						return missing();
					if (!localGpuAllows("PREVIEW", runtime.gpu()))
						return failure(409, "LOCAL_GPU_DISABLED");
					return json(entry.illustration);
				}
				if (
					method === "DELETE" &&
					(task.status === "PENDING" || task.status === "RUNNING")
				) {
					task.status = "CANCELED";
					task.stage = "CANCELED";
					save({ task });
				}
				return json({ task });
			}
			if (path === favoritesPath && method === "GET")
				return json({ favorites: favorites() });
			if (path === favoritesPath && method === "POST") return pin(request);
			if (method === "DELETE" && path.startsWith(`${favoritesPath}/`)) {
				const list = favorites();
				const next = list.filter(
					(item) => path !== `${favoritesPath}/${item.id}`,
				);
				if (next.length === list.length)
					return failure(404, "FAVORITE_UNAVAILABLE");
				runtime.write("vodFavorites", next);
				return new Response(null, {
					status: 204,
					headers: {
						"cache-control": "no-store",
						"x-bitovp-demo": "simulated",
					},
				});
			}
			return undefined;
		},
		reset() {
			runtime.write("vodInputs", []);
			runtime.write("vodFavorites", []);
		},
	};
}
