import type { EncodingPlan, LiveChannelPlan } from "@bitovp/core";
import {
	locateVodInputTimelineTime,
	type VodInputImagePrepareInput,
	type VodInputTimelineDocument,
	type VodInputTimelineSource,
	type VodInputTimelineSourceFacts,
} from "@bitovp/core/vod-input-timeline";
import {
	DEMO_BUCKET,
	DEMO_GENERIC_S3_ID,
	DEMO_STORAGE_ID,
	DEMO_VOD_SAMPLE_KEY,
} from "./fixtures";
import type { DemoRuntime } from "./runtime";

export const DEMO_VOD_SAMPLES = [
	{
		key: "samples/bbb-10s-1080p.mp4",
		kind: "VIDEO",
		size: 3_200_000,
		durationMs: 10_000,
		scene: "harbor",
	},
	{
		key: "samples/studio-broll-8s-1080p.mp4",
		kind: "VIDEO",
		size: 2_560_000,
		durationMs: 8_000,
		scene: "studio",
	},
	{
		key: "samples/narration-ja-10s.wav",
		kind: "AUDIO",
		size: 1_920_044,
		durationMs: 10_000,
		scene: "narration",
	},
	{
		key: "samples/title-card-1080p.png",
		kind: "IMAGE",
		size: 96_000,
		// A probe can describe the single frame. IMAGE_PREPARE supplies
		// the chosen display duration and a silent stereo track.
		durationMs: 42,
		scene: "title",
	},
] as const;

export const additionalStorageIds = Array.from(
	{ length: 16 },
	(_, index) =>
		`de000000-0000-4000-8001-${String(index + 1).padStart(12, "0")}`,
);
// The catalog is bounded, but only registered connections can be opened.
export function availableDemoStorage(runtime: DemoRuntime, id: string) {
	if (id === DEMO_STORAGE_ID || id === DEMO_GENERIC_S3_ID) return true;
	return (
		additionalStorageIds.includes(id) &&
		runtime
			.read<{ id: string; provider: string }[]>("credentials", [])
			.some((row) => row.id === id && row.provider === "GENERIC_S3")
	);
}

// Only the extra storage slots have a registration lifecycle in the demo.
// Other built-in plans can use fixture IDs outside the storage browser.
export function demoPlanStorageAvailable(
	runtime: DemoRuntime,
	plan: EncodingPlan | LiveChannelPlan,
) {
	const endpoints =
		"inputs" in plan ? [...plan.inputs, ...plan.outputs] : plan.outputs;
	return endpoints.every(
		(endpoint) =>
			!("credentialId" in endpoint) ||
			!additionalStorageIds.includes(endpoint.credentialId.toLowerCase()) ||
			(endpoint.kind === "GENERIC_S3" &&
				availableDemoStorage(runtime, endpoint.credentialId)),
	);
}

export function isDemoStorage(location: {
	credentialId: string;
	bucket: string;
}) {
	return (
		location.bucket === DEMO_BUCKET &&
		[DEMO_STORAGE_ID, DEMO_GENERIC_S3_ID, ...additionalStorageIds].includes(
			location.credentialId,
		)
	);
}

export function demoSample(source: Omit<VodInputTimelineSource, "key">) {
	if (!isDemoStorage(source)) return;
	return source.objectKey === DEMO_VOD_SAMPLE_KEY
		? DEMO_VOD_SAMPLES[0]
		: DEMO_VOD_SAMPLES.find((sample) => sample.key === source.objectKey);
}

function facts(
	key: string,
	kind: "VIDEO" | "AUDIO" | "IMAGE",
	durationMs: number,
	size: number,
	etag: string,
	width = 1920,
	height = 1080,
): VodInputTimelineSourceFacts {
	return {
		key,
		durationMs,
		video:
			kind === "AUDIO"
				? null
				: {
						streamIndex: 0,
						width,
						height,
						durationMs,
						frameRate: { num: 24, den: 1 },
						displayAspectRatio: { num: 16, den: 9 },
						colorSpace: "bt709",
						colorPrimaries: "bt709",
						colorTransfer: "bt709",
						pixelFormat: "yuv420p",
					},
		audio:
			kind === "IMAGE"
				? null
				: {
						streamIndex: kind === "AUDIO" ? 0 : 1,
						sampleRate: 48_000,
						channels: 2,
						durationMs,
					},
		identity: { size, etag },
	};
}

export function sampleFacts(source: VodInputTimelineSource) {
	const sample = demoSample(source);
	if (!sample) return;
	return facts(
		source.key,
		sample.kind,
		sample.durationMs,
		sample.size,
		`demo-${sample.scene}`,
	);
}

export function preparedMedia(
	id: string,
	output: VodInputImagePrepareInput["output"],
	durationMs: number,
	sha256: string,
	filler?: { width: number; height: number },
) {
	const key = `prepared_${id.replaceAll("-", "")}`;
	const prefix = output.prefix.replace(/\/+$/, "");
	const objectKey = [prefix, "demo-prepared", `${id}.mp4`]
		.filter(Boolean)
		.join("/");
	return {
		source: {
			key,
			credentialId: output.credentialId,
			bucket: output.bucket,
			objectKey,
		},
		facts: facts(
			key,
			"VIDEO",
			durationMs,
			Math.ceil(durationMs * (filler ? 16 : 320)),
			`demo-${id}`,
			filler?.width,
			filler?.height,
		),
		durationMs,
		sha256,
	};
}

// Pages carries only cuts and catalog references. Keep this outside the
// production task wire shape so the actual wizard validates every receipt.
export function illustrateTimeline(
	document: VodInputTimelineDocument,
	sources: VodInputTimelineSourceFacts[],
) {
	return {
		document,
		sources: sources.map(({ key, identity }) => ({
			key,
			// Besides the catalog, the only accepted input is a prepared title.
			scene:
				DEMO_VOD_SAMPLES.find(
					(sample) => identity.etag === `demo-${sample.scene}`,
				)?.scene ?? ("title" as const),
		})),
	};
}
export type DemoIllustration = ReturnType<typeof illustrateTimeline>;

export function frameAt(
	{ document, sources }: DemoIllustration,
	positionMs: number,
) {
	function track(kind: "video" | "audio") {
		const point = locateVodInputTimelineTime(document, positionMs, kind);
		if (!point) return;
		const scene = sources.find(
			(item) => item.key === point.clip.sourceKey,
		)?.scene;
		const sample = DEMO_VOD_SAMPLES.find((item) => item.scene === scene);
		if (!sample) return;
		return {
			name: sample.key.slice("samples/".length),
			scene,
			sourceMs: point.sourceMs,
		};
	}
	return {
		video: track("video"),
		audio: document.audioEnabled ? track("audio") : undefined,
	};
}
