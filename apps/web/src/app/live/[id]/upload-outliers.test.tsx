import { liveUploadOutliers } from "@bitovp/core";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderLocalized } from "@/test/render";
import { UploadOutliers } from "./upload-outliers";

it("retains multi-output timing and does not infer success from an empty sample", () => {
	const shared = {
		segmentNumber: 0,
		encodingReferenceMuxingId: "00000000-0000-4000-8000-000000000011",
		durationMs: 1510,
		uploadStartTime: "2026-12-15T12:34:56.123Z",
	};
	const uploads = liveUploadOutliers({
		output: {
			segments: {
				uploadOutliers: ["a", "b"].map((dir) => ({
					...shared,
					segmentOutputPath: dir + "/seg_0.m4s",
				})),
			},
		},
	});
	renderLocalized(
		<>
			<UploadOutliers uploads={uploads} />
			<UploadOutliers uploads={[]} />
		</>,
		"en",
	);
	expect(screen.getByText("Slow uploads (2)")).toBeInTheDocument();
	for (const path of ["a/seg_0.m4s", "b/seg_0.m4s"])
		expect(screen.getByText(path)).toBeInTheDocument();
	expect(screen.getAllByText(shared.uploadStartTime)).toHaveLength(2);
	expect(screen.getAllByText(/1510 ms/)).toHaveLength(2);
	expect(screen.queryByText("Slow uploads (0)")).toBeNull();
});
