import { effectiveLivePlanForRun, type LiveChannelPlan } from "@bitovp/core";

export const LIVE_DELIVERY_FILTERS = [
	"manifests",
	"v1",
	"ingest",
	"msl5",
	"moq",
] as const;
export type LiveDeliveryFilter = (typeof LIVE_DELIVERY_FILTERS)[number];

export function liveDeliveryFilter(value: unknown) {
	return LIVE_DELIVERY_FILTERS.find((candidate) => value === candidate);
}

/** Candidate search only. Read the effective plan for exact run paths. */
type Term = {
	field: "outputs" | "liveManifests" | "muxings" | "renditions";
	entry: Record<string, string>;
};
export function deliveryTerms(filter: LiveDeliveryFilter): {
	match: "some" | "every";
	terms: Term[];
} {
	switch (filter) {
		case "manifests":
			return {
				match: "some",
				terms: ["HLS", "DASH"].map((kind) => ({
					field: "liveManifests",
					entry: { kind },
				})),
			};
		case "v1":
			return {
				match: "every",
				terms: [
					{ field: "outputs", entry: { kind: "GENERIC_S3" } },
					{
						field: "liveManifests",
						entry: { kind: "HLS", manifestName: "channel.m3u8" },
					},
					{
						field: "muxings",
						entry: { kind: "TS", segmentNaming: "video-%number%.ts" },
					},
					{
						field: "renditions",
						entry: { codec: "H264", hlsVariantUri: "video.m3u8" },
					},
					{ field: "renditions", entry: { codec: "AAC" } },
				],
			};
		case "msl5":
			return {
				match: "every",
				terms: [
					{
						field: "outputs",
						entry: { kind: "AKAMAI_MSL", mslVersion: "MSL5" },
					},
				],
			};
		case "ingest":
		case "moq":
			return {
				match: "every",
				terms: [
					{
						field: "outputs",
						entry: { kind: filter === "ingest" ? "LIVE_MEDIA_INGEST" : "MOQ" },
					},
				],
			};
	}
}

/** The prefix copied by the operator must match this run, including re-airs.
 * This identifies the dedicated HLS layout, not the health of an external relay. */
export function relaySourcePrefix(
	plan: LiveChannelPlan,
	run?: { id: string; seq: number; outputPrefix: string } | null,
): string | null {
	if (!plan.outputs.some((o) => o.kind === "GENERIC_S3") || plan.drm?.length)
		return null;
	const current = run ? effectiveLivePlanForRun(plan, run) : plan;
	if (!current) return null;
	const manifests = current.liveManifests.filter(
		(m) =>
			m.kind === "HLS" &&
			m.manifestName === "channel.m3u8" &&
			current.outputs.some(
				(o) => o.key === m.destination.outputKey && o.kind === "GENERIC_S3",
			),
	);
	const [manifest] = manifests;
	if (!manifest || manifests.length !== 1) return null;
	const tracks = current.muxings.filter(
		(m) =>
			m.kind === "TS" &&
			m.destination?.outputKey === manifest.destination.outputKey,
	);
	if (tracks.length !== 1) return null;
	const [mux] = tracks;
	const video = current.renditions.find((r) => r.key === mux?.streamKey);
	const prefix = manifest?.destination.path;
	if (
		manifest?.kind !== "HLS" ||
		manifest.manifestName !== "channel.m3u8" ||
		!prefix ||
		prefix.length > 800 ||
		!prefix
			.split("/")
			.every((part) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part)) ||
		mux?.kind !== "TS" ||
		mux.segmentNaming !== "video-%number%.ts" ||
		mux.segmentNamingTemplate ||
		!mux.destination ||
		![prefix, `${prefix}/`].includes(mux.destination.path) ||
		video?.codec !== "H264" ||
		video.hlsVariantUri !== "video.m3u8" ||
		mux.additionalStreamKeys?.length !== 1 ||
		!current.renditions.some(
			(r) => r.key === mux.additionalStreamKeys?.[0] && r.codec === "AAC",
		)
	)
		return null;
	return prefix;
}
