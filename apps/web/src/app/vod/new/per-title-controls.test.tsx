import { compilePlan, encodingPlanSchema } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { renderWithQuery } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { EncodingOptionsSection, LadderSection } from "./wizard-sections";

const initialState: WizardState = {
	...DEFAULT_WIZARD_STATE,
	name: "Per-Title controls test",
	inputFiles: [
		{
			key: "main",
			inputKey: "main",
			kind: "S3",
			credentialId: "00000000-0000-4000-8000-000000000001",
			bucket: "input",
			path: "video.mp4",
			name: "Input",
		},
	],
	output: {
		...DEFAULT_WIZARD_STATE.output,
		credentialId: "00000000-0000-4000-8000-000000000002",
		bucket: "output",
	},
};

function Harness({ initial }: { initial: WizardState }) {
	const [state, setState] = useState(initial);
	const onPatch = (patch: Partial<WizardState>) =>
		setState((previous) => ({ ...previous, ...patch }));
	return (
		<>
			<LadderSection
				state={state}
				credentials={[]}
				onPatch={onPatch}
				hevcV2Available
			/>
			<EncodingOptionsSection state={state} onPatch={onPatch} />
			<output data-testid="plan">{JSON.stringify(buildPlan(state))}</output>
		</>
	);
}

function renderedPlan() {
	return JSON.parse(screen.getByTestId("plan").textContent ?? "{}");
}

// Label queries walk every descendant. Restrict edits to the real disclosure
// the user opened while retaining the mounted ladder and plan compiler.
function openSettings(summary: string, queries = within(document.body)) {
	const heading = queries.getByText(summary, { selector: "summary" });
	fireEvent.click(heading);
	const panel = heading.closest("details");
	if (!panel) throw new Error(`Missing settings panel for ${summary}`);
	return within(panel);
}

const codecNames = { h264: "H.264", h265: "H.265", vp9: "VP9", av1: "AV1" };

describe("Per-Title authoring through the VOD wizard", () => {
	it("shows just the active codecs in the ladder and keeps imported unused configuration editable", () => {
		renderWithQuery(
			<Harness
				initial={{
					...initialState,
					videos: [
						{
							codec: "H264",
							height: 720,
							bitrate: null,
							extras: { mode: "PER_TITLE_TEMPLATE" },
						},
						{ codec: "AV1", height: 360, bitrate: 400_000 },
					],
					startOptions: {
						perTitle: {
							h264: { autoRepresentations: true },
							vp9: { minBitrate: 300_000 },
						},
					},
				}}
			/>,
		);
		const active = openSettings("Per-Title configuration");
		expect(active.getByText("H.264 (on)")).toBeInTheDocument();
		expect(active.queryByText("AV1")).not.toBeInTheDocument();
		expect(active.queryByText("VP9 (on)")).not.toBeInTheDocument();
		const saved = openSettings("Saved Per-Title configuration");
		expect(saved.getByText("VP9 (on)")).toBeInTheDocument();
		expect(saved.queryByText("H.264 (on)")).not.toBeInTheDocument();
		expect(renderedPlan().perTitle.vp9Configuration.minBitrate).toBe(300_000);
	});

	it("omits settings until a Standard ladder selects Per-Title", () => {
		renderWithQuery(<Harness initial={initialState} />);
		expect(
			screen.queryByText("Per-Title configuration"),
		).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("radio", { name: "Per-Title" }));
		const settings = openSettings("Per-Title configuration");
		expect(settings.getByText("H.264 (on)")).toBeInTheDocument();
		expect(settings.queryByText("H.265")).not.toBeInTheDocument();
		expect(
			screen.queryByText("Saved Per-Title configuration"),
		).not.toBeInTheDocument();
	});

	it.each([
		"h264",
		"h265",
		"vp9",
		"av1",
	] as const)("edits and clears %s minBitrateStepSize in the START request", (codec) => {
		renderWithQuery(
			<Harness
				initial={{
					...initialState,
					videos: [
						{
							codec: codec.toUpperCase() as "H264" | "H265" | "VP9" | "AV1",
							height: 1080,
							bitrate: null,
							extras: { mode: "PER_TITLE_TEMPLATE" },
						},
					],
					startOptions: {
						perTitle: {
							[codec]: { maxBitrateStepSize: 2, autoRepresentations: true },
						},
					},
				}}
			/>,
		);
		const settings = openSettings(
			`${codecNames[codec]} (on)`,
			openSettings("Per-Title configuration"),
		);
		const minimum = settings.getByLabelText("Min bitrate step size");
		expect(minimum).toHaveValue(null);
		fireEvent.change(minimum, { target: { value: "1.5" } });
		expect(minimum).toHaveValue(1.5);
		const plan = encodingPlanSchema.parse(renderedPlan());
		const start = compilePlan(plan).find(
			(step) => step.kind === "START_ENCODING",
		);
		expect(start?.payload).toMatchObject({
			perTitle: {
				[`${codec}Configuration`]: {
					minBitrateStepSize: 1.5,
					maxBitrateStepSize: 2,
				},
			},
		});
		fireEvent.change(minimum, { target: { value: "" } });
		const cleared = compilePlan(encodingPlanSchema.parse(renderedPlan())).find(
			(step) => step.kind === "START_ENCODING",
		);
		expect(JSON.stringify(cleared?.payload)).not.toContain(
			"minBitrateStepSize",
		);
	});

	it("selects a fixed-resolution template and emits it to CREATE_STREAM", () => {
		renderWithQuery(
			<Harness
				initial={{
					...initialState,
					videos: [{ height: 1080, bitrate: 6_000_000 }],
				}}
			/>,
		);
		const mode = screen.getByLabelText("Stream mode");
		expect(
			Array.from((mode as HTMLSelectElement).options).find(
				(option) => option.value === "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			),
		).toBeEnabled();
		fireEvent.change(mode, {
			target: { value: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION" },
		});
		expect(mode).toHaveValue("PER_TITLE_TEMPLATE_FIXED_RESOLUTION");
		const plan = renderedPlan();
		expect(plan.renditions[0]).toMatchObject({
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
			height: 1080,
			bitrate: null,
		});
		expect(plan.perTitle.h264Configuration.autoRepresentations).toEqual({});
		expect(plan.generation.timing).toBe("POST_ENCODING");
		const stream = compilePlan(encodingPlanSchema.parse(plan)).find(
			(step) => step.kind === "CREATE_STREAM",
		);
		expect(stream?.payload).toMatchObject({
			mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
		});
	});

	it.each([
		"h264",
		"h265",
		"vp9",
		"av1",
	] as const)("sets %s fixedResolutionAndBitrateConfiguration and emits it to START_ENCODING", (codec) => {
		renderWithQuery(
			<Harness
				initial={{
					...initialState,
					videos: [
						{
							codec: codec.toUpperCase() as "H264" | "H265" | "VP9" | "AV1",
							height: 1080,
							bitrate: null,
							extras: {
								mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
								perTitleSettings: {
									minBitrate: 6_000_000,
									maxBitrate: 6_000_000,
								},
							},
						},
					],
					startOptions: {
						perTitle: {
							[codec]: { minBitrate: 100_000, autoRepresentations: true },
						},
					},
				}}
			/>,
		);
		const settings = openSettings(
			`${codecNames[codec]} (on)`,
			openSettings("Per-Title configuration"),
		);
		const fixedSection = settings
			.getByText("Fixed-resolution and bitrate rules")
			.closest("section");
		if (!fixedSection) throw new Error("Missing fixed-resolution settings");
		const fixed = within(fixedSection);
		fireEvent.change(fixed.getByLabelText("Forced rendition above highest"), {
			target: { value: "0" },
		});
		fireEvent.change(fixed.getByLabelText("Forced rendition factor"), {
			target: { value: "1.5" },
		});
		const mode = fixed.getByLabelText("Forced rendition mode");
		expect(
			Array.from((mode as HTMLSelectElement).options, (option) => option.value),
		).toEqual(["", "LAST_CALCULATED_BITRATE", "MINIMUM", "MAXIMUM", "AVERAGE"]);
		fireEvent.change(mode, { target: { value: "MAXIMUM" } });
		const configuration = {
			forcedRenditionAboveHighestFixedRepresentation: 0,
			forcedRenditionAboveHighestFixedRepresentationFactor: 1.5,
			forcedRenditionAboveHighestFixedRepresentationCalculationMode: "MAXIMUM",
		};
		const plan = renderedPlan();
		expect(plan.perTitle[`${codec}Configuration`]).toMatchObject({
			minBitrate: 100_000,
			autoRepresentations: {},
			fixedResolutionAndBitrateConfiguration: configuration,
		});
		const start = compilePlan(encodingPlanSchema.parse(plan)).find(
			(step) => step.kind === "START_ENCODING",
		);
		expect(start?.payload).toMatchObject({
			perTitle: {
				[`${codec}Configuration`]: {
					fixedResolutionAndBitrateConfiguration: configuration,
				},
			},
		});
	});
});

it("authors native HEVCv2 target QP and compiles all template settings after import", () => {
	renderWithQuery(
		<Harness
			initial={{
				...initialState,
				encoderVersion: "LATEST",
				timing: "POST_ENCODING",
				internal: { hevcV2: { bcfVersion: "v2.325.0-461-g85df7fd6c6" } },
				videos: [
					{
						codec: "H265V2",
						height: 1080,
						bitrate: null,
						extras: {
							mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
							perTitleSettings: { minBitrate: 5000000, maxBitrate: 5000000 },
						},
					},
				],
				startOptions: {
					perTitle: {
						h265: { autoRepresentations: true, minBitrateStepSize: 1.25 },
					},
				},
			}}
		/>,
	);
	expect(screen.getByRole("radio", { name: "Per-Title" })).toBeEnabled();
	expect(screen.getByLabelText("Stream mode")).toBeEnabled();
	const settings = openSettings(
		"HEVCv2 (on)",
		openSettings("Per-Title configuration"),
	);
	expect(screen.queryByLabelText("Target quality CRF")).toBeNull();
	expect(screen.queryByLabelText("Codec bufsize factor")).toBeNull();
	fireEvent.change(settings.getByLabelText("Target quality QP"), {
		target: { value: "20" },
	});
	const ops = compilePlan(encodingPlanSchema.parse(renderedPlan()));
	expect(
		ops.find((step) => step.kind === "START_ENCODING")?.payload.perTitle,
	).toEqual({
		h265V2Configuration: {
			targetQualityQp: 20,
			minBitrateStepSize: 1.25,
			autoRepresentations: {},
		},
	});
	expect(
		ops.find((step) => step.kind === "CREATE_STREAM")?.payload,
	).toMatchObject({
		mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION_AND_BITRATE",
		perTitleSettings: {
			fixedResolutionAndBitrateSettings: {
				minBitrate: 5000000,
				maxBitrate: 5000000,
			},
		},
	});
});
