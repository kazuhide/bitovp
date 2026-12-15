import { z } from "zod";

// Paths are diagnostic data. Never carry a signed URL, userinfo or query
// through a provider field meant for a segment name.
const path = z
	.string()
	.max(1024)
	.regex(
		/^\/?[\p{L}\p{M}\p{N}_. +~-]+(?:\/[\p{L}\p{M}\p{N}_. +~-]+)*\.[a-zA-Z0-9]{1,12}$/u,
	)
	.refine(
		(value) => !value.split("/").some((part) => part === "." || part === ".."),
	);
const outlier = z.object({
	segmentNumber: z.int().nonnegative().optional().catch(undefined),
	encodingReferenceMuxingId: z.uuid().optional().catch(undefined),
	durationMs: z.number().nonnegative(),
	segmentOutputPath: path.optional().catch(undefined),
	uploadStartTime: z.iso
		.datetime({ offset: true })
		.transform((value) => new Date(value).toISOString())
		.optional()
		.catch(undefined),
});
export type LiveUploadOutlier = z.infer<typeof outlier>;
const segments = z.object({
	output: z.object({
		segments: z.object({ uploadOutliers: z.array(z.unknown()) }),
	}),
});

/** Do not collapse uploads of one muxing and segment to different outputs. */
export function liveUploadOutliers(sample: unknown): LiveUploadOutlier[] {
	const values =
		segments.safeParse(sample).data?.output.segments.uploadOutliers;
	if (!values) return [];
	return values.flatMap((value) => {
		const row = outlier.safeParse(value);
		return row.success ? [row.data] : [];
	});
}
