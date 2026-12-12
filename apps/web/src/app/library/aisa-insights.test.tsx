import { normalizeSceneAnalysis } from "@bitovp/core";
import { fireEvent, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { aisaCopy } from "@/lib/aisa-copy";
import { renderLocalized } from "@/test/render";
import { AisaInsights } from "./aisa-insights";

it("displays crops only with the player's current framing confirmation", () => {
	const document = normalizeSceneAnalysis({
		metadata: { version: "1.211.0" },
		duration: 10,
		scenes: [
			{
				id: "226867e7-359f-40b8-a663-467702253515",
				startInSeconds: 0,
				endInSeconds: 10,
				type: "MAIN_CONTENT",
				shots: [
					{
						startInSeconds: 0,
						endInSeconds: 4,
						mainSubjects: [
							{
								classification: "Person",
								description: "",
								appearanceTimeInSeconds: 0.1,
								centerX: 50,
								centerY: 50,
								box2d: [200, 450, 800, 550],
							},
						],
					},
				],
			},
		],
	});
	const geometry = { width: 1920, height: 1080 };
	const view = renderLocalized(
		<AisaInsights
			document={document}
			filePreview
			geometry={{ ...geometry, aisaFramingConfirmed: false }}
			previewKey="preview-a"
		/>,
	);
	const details = screen.getByText(aisaCopy.en.title).closest("details");
	if (!details) throw new Error("Missing details element");
	details.open = true;
	fireEvent(details, new Event("toggle"));
	const cropRatio = () =>
		screen.queryByRole("combobox", { name: aisaCopy.en.ratio });
	expect(cropRatio()).toBeNull();
	view.rerender(
		<AisaInsights
			document={document}
			filePreview
			geometry={{ ...geometry, aisaFramingConfirmed: true }}
			previewKey="preview-a"
		/>,
	);
	expect(cropRatio()).toBeInTheDocument();
	view.rerender(
		<AisaInsights
			document={document}
			filePreview
			geometry={{ ...geometry, aisaFramingConfirmed: false }}
			previewKey="preview-b"
		/>,
	);
	expect(cropRatio()).toBeNull();
});
