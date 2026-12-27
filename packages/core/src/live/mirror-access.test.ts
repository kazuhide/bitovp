import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { liveChannelPlanSchema } from "./schema";
import { validateLiveChannel } from "./validate";

function fixture() {
	const plan = liveChannelPlanSchema.parse(
		JSON.parse(
			readFileSync(
				join(__dirname, "__fixtures__/live-rtmp-simple.plan.json"),
				"utf8",
			),
		),
	);
	const origin = plan.outputs[0];
	if (origin?.kind !== "S3") throw new Error("fixture");
	plan.outputs.push({
		...origin,
		key: "c",
		bucket: "private-copy",
		credentialId: "00000000-0000-4000-8000-000000000003",
	});
	plan.deliveryMirrors = [{ outputKey: "c", acl: "PRIVATE" }];
	for (const site of [...plan.muxings, ...plan.liveManifests])
		if (site.destination) site.destination.acl = "PUBLIC_READ";
	return plan;
}
it.each([
	"PUBLIC_READ",
	undefined,
] as const)("refuses direct HLS %s on a private mirror even though the self mirror was filtered", (acl) => {
	const plan = fixture();
	const hls = plan.liveManifests.find((x) => x.kind === "HLS");
	if (!hls) throw new Error("fixture");
	hls.destination = { ...hls.destination, outputKey: "c", acl };
	expect(validateLiveChannel(plan)).toContainEqual(
		expect.objectContaining({
			code: "LIVE_MIRROR_PRIVATE_CONFLICT",
			level: "error",
			message: expect.stringContaining(`manifest:${hls.key}`),
		}),
	);
	hls.destination.acl = "PRIVATE";
	expect(validateLiveChannel(plan).filter((i) => i.level === "error")).toEqual(
		[],
	);
});
it.each([
	"S3",
	"GENERIC_S3",
] as const)("rejects a %s alias of the same physical S3 files with a different key and credential", (kind) => {
	const plan = fixture();
	const primary = plan.outputs[0];
	if (primary?.kind !== "S3") throw new Error("fixture");
	plan.outputs[0] = { ...primary, kind, bucket: "private-copy" };
	expect(validateLiveChannel(plan)).toContainEqual(
		expect.objectContaining({
			code: "LIVE_MIRROR_ACL_OVERLAP",
			level: "error",
		}),
	);
});
it("allows a private copy of a public channel on separate storage", () => {
	expect(
		validateLiveChannel(fixture()).filter((i) => i.level === "error"),
	).toEqual([]);
});
