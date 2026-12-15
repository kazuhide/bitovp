import { normalizeSceneAnalysis } from "@bitovp/core";
import { fireEvent, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { aisaCopy } from "@/lib/aisa-copy";
import { renderLocalized } from "@/test/render";
import { AisaInsights } from "./aisa-insights";

it.each([
	"en",
	"ja",
] as const)("shows sampled crops automatically only while the file geometry is available (%s)", (locale) => {
	const copy = aisaCopy[locale];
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
		<AisaInsights document={document} filePreview previewKey="preview-a" />,
		locale,
	);
	const details = screen.getByText(copy.title).closest("details");
	if (!details) throw new Error("Missing details element");
	details.open = true;
	fireEvent(details, new Event("toggle"));
	const cropRatio = () => screen.queryByRole("combobox", { name: copy.ratio });
	const diagram = () =>
		screen.queryByRole("img", {
			name: copy.framingDiagram.replace("{ratio}", "9:16"),
		});
	expect(cropRatio()).toBeNull();
	expect(screen.getByText(copy.geometryPending)).toBeVisible();
	view.rerender(
		<AisaInsights
			document={document}
			filePreview
			geometry={geometry}
			previewKey="preview-a"
		/>,
	);
	expect(cropRatio()).toHaveValue("9:16");
	expect(diagram()).toBeVisible();
	expect(
		screen.getByRole("button", { description: copy.sampleHint }),
	).toBeVisible();
	expect(screen.getByText(copy.sampleHint)).not.toBeVisible();
	for (const fileUnavailable of ["failed", "absent"] as const) {
		view.rerender(
			<AisaInsights
				document={document}
				filePreview
				fileUnavailable={fileUnavailable}
				geometry={geometry}
				previewKey="preview-a"
			/>,
		);
		expect(cropRatio()).toBeNull();
		expect(diagram()).toBeNull();
		expect(
			screen.getByText(
				fileUnavailable === "failed" ? copy.previewFailed : copy.noFile,
			),
		).toBeVisible();
	}
	view.rerender(
		<AisaInsights document={document} filePreview previewKey="preview-b" />,
	);
	expect(cropRatio()).toBeNull();
	expect(diagram()).toBeNull();
	expect(screen.getByText(copy.geometryPending)).toBeVisible();
});
