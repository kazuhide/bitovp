import { z } from "zod";
import type { OutputJob, OutputLink } from "@/app/vod/compare/output-selection";

export {
	outputFormats,
	outputSides,
	parseOutputJobIds,
} from "@/app/vod/compare/output-selection";

// Only the Pages comparison screen sees these inert selectors. Job details
// and API responses never contain a playable URL or a link to cloud storage.
const manifest = z.object({
	key: z.string(),
	kind: z.enum(["HLS", "DASH"]),
	name: z.string(),
});
export function outputLinks(job?: OutputJob): OutputLink[] {
	if (job?.status !== "FINISHED") return [];
	const plan = z
		.object({ manifests: z.array(z.unknown()) })
		.safeParse(job.plan);
	if (!plan.success) return [];
	return plan.data.manifests.flatMap((value) => {
		const result = manifest.safeParse(value);
		if (!result.success) return [];
		const { key, kind, name } = result.data;
		return [
			{
				key,
				kind,
				label: name,
				url: "#demo-stills",
				path: "",
				via: "none" as const,
			},
		];
	});
}
