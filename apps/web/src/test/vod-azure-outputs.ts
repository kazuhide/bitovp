import { encodingPlanSchema } from "@bitovp/core";
import { samplePresetPlan } from "@bitovp/core/presets";

export const hdCredential = "11111111-1111-4111-8111-111111111111";
export const sdCredential = "22222222-2222-4222-8222-222222222222";
export const accountId = "33333333-3333-4333-8333-333333333333";
export const presetId = "44444444-4444-4444-8444-444444444444";
export const updatedAt = "2026-12-13T15:30:00.000Z";

export function azureCredentials(sdAccount: string) {
	return [
		[hdCredential, "hdaccount"],
		[sdCredential, sdAccount],
	].map(([id, accountName]) => ({
		id,
		provider: "AZURE_BLOB",
		label: id,
		config: { accountName },
	}));
}

/** A delivery can collide either with another delivery or with its QC mirror. */
export function azurePlan(mode: "qc" | "delivery") {
	const base = encodingPlanSchema.parse(
		samplePresetPlan("fixed-bitrate-hls-on-aws"),
	);
	return encodingPlanSchema.parse({
		...base,
		bitmovin: { ...base.bitmovin, accountId },
		inputs: [
			{
				key: "main",
				kind: "S3",
				bucket: "input",
				credentialId: "55555555-5555-4555-8555-555555555555",
			},
		],
		ingest: base.ingest.filter(({ key }) => key === "video"),
		renditions: base.renditions.filter(({ codec }) => codec === "H264"),
		outputs: [
			{
				key: "hd",
				kind: "AZURE",
				credentialId: hdCredential,
				container: "media",
			},
			{
				key: "sd",
				kind: "AZURE",
				credentialId: sdCredential,
				container: "media",
			},
		],
		muxings: [
			{
				key: "hd",
				kind: "MP4",
				streamKey: "v540",
				filename: "master.mp4",
				destination: { outputKey: "hd", path: "video" },
			},
			{
				key: "sd",
				kind: "MP4",
				streamKey: "v360",
				filename: mode === "qc" ? "v540.mp4" : "master.mp4",
				destination: {
					outputKey: "sd",
					path: mode === "qc" ? "video/qc" : "video",
				},
			},
		],
		manifests: [],
		...(mode === "qc" && { qc: { vmaf: true } }),
	});
}

/** A watch submission can have just one Azure output or a pinned Azure input
 * and no Azure output at all. Both must keep their original account. */
export function singleAzurePlan(side: "input" | "output" = "output") {
	const plan = azurePlan("delivery");
	const target = {
		kind: "AZURE" as const,
		credentialId: sdCredential,
		expectedAccountName: "sdaccount",
		container: "media",
	};
	return encodingPlanSchema.parse({
		...plan,
		inputs: side === "input" ? [{ key: "main", ...target }] : plan.inputs,
		outputs: [
			side === "output"
				? { key: "sd", ...target }
				: {
						key: "sd",
						kind: "S3",
						credentialId: hdCredential,
						bucket: "media",
					},
		],
		renditions: plan.renditions.filter((r) => r.key === "v360"),
		muxings: plan.muxings.filter((m) => m.key === "sd"),
	});
}
