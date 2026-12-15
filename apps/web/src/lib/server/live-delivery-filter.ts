import type { Prisma } from "@bitovp/db";
import type { LiveDeliveryFilter } from "@/lib/live-delivery";

// Apply to the stored plan before pagination. No credentials, paths or
// plans are added to the list projection. An external relay is not probed.
export function deliveryWhere(
	filter: LiveDeliveryFilter,
): Prisma.LiveChannelWhereInput {
	const has = (field: string, entry: Prisma.InputJsonObject) => ({
		plan: { path: [field], array_contains: [entry] },
	});
	switch (filter) {
		case "manifests":
			return {
				OR: [
					has("liveManifests", { kind: "HLS" }),
					has("liveManifests", { kind: "DASH" }),
				],
			};
		case "v1":
			return {
				AND: [
					has("outputs", { kind: "GENERIC_S3" }),
					has("liveManifests", { kind: "HLS", manifestName: "channel.m3u8" }),
					has("muxings", { kind: "TS", segmentNaming: "video-%number%.ts" }),
				],
			};
		case "ingest":
			return has("outputs", { kind: "LIVE_MEDIA_INGEST" });
		case "msl5":
			return has("outputs", { kind: "AKAMAI_MSL", mslVersion: "MSL5" });
		case "moq":
			return has("outputs", { kind: "MOQ" });
	}
}
