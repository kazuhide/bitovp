import {
	compilePlan,
	DEFAULT_VMAF_MODEL,
	encodingPlanSchema,
} from "@bitovp/core";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FeatureFlagsProvider } from "@/lib/feature-flags/context";
import { renderWithQuery } from "@/test/render";

/**
 * The VMAF controls are flag-gated. Keep the flag on for VMAF-specific tests.
 */
function render(
	node: React.ReactElement,
	locale: "en" | "ja" = "en",
	qcVmaf = true,
) {
	return renderWithQuery(
		<FeatureFlagsProvider flags={{ qcVmaf }}>{node}</FeatureFlagsProvider>,
		locale,
	);
}

import {
	buildPlan,
	DEFAULT_WIZARD_QC,
	defaultWizardAudioFile,
	type WizardState,
} from "./build-plan";
import { evaluateWizardState, PlanPreview } from "./plan-preview";
import { EncodingOptionsSection, ManifestSection } from "./wizard-sections";

/**
 * The VOD wizard's "Quality control"
 * section in the Encoding-options step that drives plan.qc. These guard:
 *  - the toggle renders and reveals model + PSNR only when VMAF is on,
 *  - it patches the wizard's qc state with the Per-Title/AISA prune shape,
 *  - the Review-step plan-JSON preview (compiled ops + plan doc) reflects qc.
 */

const baseState: WizardState = {
	name: "qc-ui",
	accountId: "00000000-0000-4000-8000-00000000000a",
	cloudRegion: "AWS_AP_NORTHEAST_1",
	encoderVersion: "STABLE",
	inputFiles: [
		{
			key: "main",
			inputKey: "main",
			kind: "S3" as const,
			credentialId: "00000000-0000-4000-8000-000000000001",
			bucket: "in",
			path: "src.mkv",
			name: "S3 Input",
		},
	],
	additionalOutputs: [],
	output: {
		credentialId: "00000000-0000-4000-8000-000000000002",
		kind: "S3",
		bucket: "out",
		basePath: "output/qc-ui/",
		publicRead: true,
		name: "S3 Output",
	},
	videos: [
		{ height: 360, bitrate: 300_000 },
		{ height: 540, bitrate: 600_000 },
	],
	audios: [{ bitrate: 64_000, rate: 44_100 }],
	audioGuard: false,
	manifests: { hls: true, dash: false },
	timing: "POST_ENCODING",
};

describe("EncodingOptionsSection — encoder PSNR", () => {
	const label = "Compute PSNR during encoding";

	it("enables encoder PSNR with VMAF off and registers each fixed video stream once", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection state={baseState} onPatch={onPatch} />,
			"en",
			false,
		);
		fireEvent.click(
			screen.getByText("Quality control", { selector: "summary" }),
		);
		expect(screen.queryByLabelText("Run VMAF QC after encoding")).toBeNull();
		expect(
			screen.getByText("AI Scene Analysis", { selector: "summary" }),
		).toBeInTheDocument();
		fireEvent.click(screen.getByLabelText(label));
		expect(onPatch.mock.lastCall?.[0]).toEqual({ encoderPsnr: true });
		const plan = encodingPlanSchema.parse(
			buildPlan({
				...baseState,
				...onPatch.mock.lastCall?.[0],
				videos: [...baseState.videos, { height: 720, bitrate: 3_000_000 }],
			}),
		);
		expect(plan.qc).toBeUndefined();
		const streams = plan.renditions
			.filter((rendition) => rendition.codec === "H264")
			.map((rendition) => `stream:${rendition.key}`);
		expect(streams).toHaveLength(3);
		const first = plan.renditions.find(
			(rendition) => rendition.codec === "H264",
		);
		if (!first) throw new Error("Missing fixed video rendition");
		for (const withExplicitPsnr of [false, true]) {
			const ops = compilePlan(
				withExplicitPsnr
					? {
							...plan,
							supplements: [
								{ kind: "PSNR", key: "explicit-psnr", renditionKey: first.key },
							],
						}
					: plan,
			);
			expect(
				ops
					.filter(
						(op) =>
							op.kind === "CREATE_STREAM" &&
							op.payload.createQualityMetaData === true,
					)
					.map((op) => op.step)
					.sort(),
			).toEqual([...streams].sort());
			const registrations = ops.filter(
				(op) => op.kind === "CREATE_ENCODING_SUPPLEMENT",
			);
			expect(registrations.map((op) => op.refs.streamId).sort()).toEqual(
				[...streams].sort(),
			);
			const start = ops.findIndex((op) => op.kind === "START_ENCODING");
			expect(start).toBeGreaterThan(-1);
			expect(registrations.every((op) => ops.indexOf(op) < start)).toBe(true);
		}
	});

	it("displays mixed legacy settings and applies a job-level override only when changed", () => {
		const state: WizardState = {
			...baseState,
			videos: [
				{
					height: 360,
					bitrate: 300_000,
					extras: { createQualityMetaData: true },
				},
				{
					height: 540,
					bitrate: 600_000,
					extras: { createQualityMetaData: false },
				},
				{ height: 720, bitrate: 3_000_000 },
			],
		};
		const onPatch = vi.fn();
		const { rerender } = render(
			<EncodingOptionsSection state={state} onPatch={onPatch} />,
		);
		expect(screen.getByLabelText(label)).toBePartiallyChecked();
		expect(onPatch).not.toHaveBeenCalled();
		const [enabled, disabled, unspecified] = buildPlan(state).renditions;
		expect(enabled).toHaveProperty("createQualityMetaData", true);
		expect(disabled).toHaveProperty("createQualityMetaData", false);
		expect(unspecified).not.toHaveProperty("createQualityMetaData");

		fireEvent.click(screen.getByLabelText(label));
		expect(onPatch.mock.lastCall?.[0]).toEqual({ encoderPsnr: true });
		rerender(
			<EncodingOptionsSection
				state={{ ...state, encoderPsnr: true }}
				onPatch={onPatch}
			/>,
		);
		expect(screen.getByLabelText(label)).toBeChecked();
		fireEvent.click(screen.getByLabelText(label));
		expect(onPatch.mock.lastCall?.[0]).toEqual({ encoderPsnr: false });
		for (const rendition of buildPlan({
			...state,
			...onPatch.mock.lastCall?.[0],
		}).renditions) {
			expect(rendition).not.toHaveProperty("createQualityMetaData");
		}
	});

	it.each([
		{ mode: "audio-only", patch: { audioFile: defaultWizardAudioFile } },
		{
			mode: "QC-only",
			patch: { qc: { ...DEFAULT_WIZARD_QC, vmaf: true, only: true } },
		},
		{
			mode: "Per-Title",
			patch: {
				videos: [
					{
						height: 720,
						bitrate: null,
						extras: { mode: "PER_TITLE_TEMPLATE" },
					},
				],
			},
		},
		{
			mode: "H.262",
			patch: { videos: [{ height: 1080, bitrate: 50_000_000, codec: "H262" }] },
		},
	] satisfies {
		mode: string;
		patch: Partial<WizardState>;
	}[])("omits the option and metadata for $mode output", ({ patch }) => {
		const state: WizardState = { ...baseState, ...patch, encoderPsnr: true };
		render(<EncodingOptionsSection state={state} onPatch={vi.fn()} />);
		expect(screen.queryByLabelText(label)).toBeNull();
		for (const rendition of buildPlan(state).renditions) {
			expect(rendition).not.toHaveProperty("createQualityMetaData");
		}
	});
});

describe("EncodingOptionsSection — Quality control", () => {
	it("enables model-free banding on local CPU without creating a delivery rule", () => {
		const onPatch = vi.fn();
		render(<EncodingOptionsSection state={baseState} onPatch={onPatch} />);
		fireEvent.click(
			screen.getByLabelText("Run banding detection after encoding"),
		);
		expect(onPatch.mock.calls.at(-1)?.[0].qc).toMatchObject({
			vmaf: false,
			psnr: false,
			banding: true,
			execution: { backend: "LOCAL", localMode: "CPU" },
		});
		expect(onPatch.mock.calls.at(-1)?.[0].qc).not.toHaveProperty("gate");
	});

	it("shows execution and score-only gates for Banding without VMAF model or PSNR controls", () => {
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: {
						vmaf: false,
						psnr: false,
						model: "",
						banding: true,
						execution: { backend: "LOCAL", localMode: "CPU" },
					},
				}}
				onPatch={vi.fn()}
			/>,
		);
		expect(screen.getByLabelText("Run on")).toBeInTheDocument();
		expect(screen.queryByLabelText("VMAF model")).not.toBeInTheDocument();
		expect(
			screen.queryByLabelText("Also compute PSNR"),
		).not.toBeInTheDocument();
		expect(screen.getByText("Add gate rule")).toBeInTheDocument();
	});

	it("starts an explicit CAMBI rule with a per-rendition upper bound and WARN severity", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: {
						vmaf: true,
						psnr: false,
						model: DEFAULT_VMAF_MODEL,
						banding: true,
						gate: {
							rules: [{ metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 }],
							onFail: "MARK_ONLY",
						},
					},
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Metric 1"), {
			target: { value: "CAMBI_MAX" },
		});
		expect(onPatch.mock.calls.at(-1)?.[0].qc.gate.rules[0]).toEqual({
			metric: "CAMBI_MAX",
			scope: "PER_RENDITION",
			lte: 5,
			severity: "WARN",
		});
	});

	it("edits CAMBI failure bounds without a gte and keeps its scope per rendition", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: {
						vmaf: false,
						psnr: false,
						model: "",
						banding: true,
						gate: {
							rules: [
								{
									metric: "CAMBI_MAX",
									scope: "PER_RENDITION",
									lte: 5,
									severity: "WARN",
								},
							],
							onFail: "MARK_ONLY",
						},
					},
				}}
				onPatch={onPatch}
			/>,
		);
		expect(screen.getByLabelText("Scope 1")).toBeDisabled();
		fireEvent.change(screen.getByLabelText("Severity 1"), {
			target: { value: "FAIL" },
		});
		expect(onPatch.mock.calls.at(-1)?.[0].qc.gate.rules[0]).toEqual({
			metric: "CAMBI_MAX",
			scope: "PER_RENDITION",
			lte: 5,
			severity: "FAIL",
		});
		fireEvent.change(screen.getByLabelText("Maximum CAMBI (≤)"), {
			target: { value: "10" },
		});
		expect(onPatch.mock.calls.at(-1)?.[0].qc.gate.rules[0]).toEqual({
			metric: "CAMBI_MAX",
			scope: "PER_RENDITION",
			lte: 10,
			severity: "WARN",
		});
	});
	it("renders the VMAF toggle, hiding model + PSNR until it is on", () => {
		render(<EncodingOptionsSection state={baseState} onPatch={vi.fn()} />);
		expect(
			screen.getByLabelText("Run VMAF QC after encoding"),
		).toBeInTheDocument();
		// Off by default ⇒ no model select, no PSNR toggle yet.
		expect(screen.queryByLabelText("VMAF model")).not.toBeInTheDocument();
		expect(
			screen.queryByLabelText("Also compute PSNR"),
		).not.toBeInTheDocument();
	});

	it("enabling VMAF defaults to local CPU with the default model and PSNR off", () => {
		const onPatch = vi.fn();
		render(<EncodingOptionsSection state={baseState} onPatch={onPatch} />);
		fireEvent.click(screen.getByLabelText("Run VMAF QC after encoding"));
		expect(onPatch).toHaveBeenCalledWith({
			qc: {
				vmaf: true,
				model: DEFAULT_VMAF_MODEL,
				psnr: false,
				execution: { backend: "LOCAL", localMode: "CPU" },
			},
		});
	});

	it("reveals the model select and PSNR toggle once VMAF is on", () => {
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
				}}
				onPatch={vi.fn()}
			/>,
		);
		const model = screen.getByLabelText("VMAF model") as HTMLSelectElement;
		expect(model).toBeInTheDocument();
		// The bundled models are offered: the v0.6.1 built-ins + ALL EIGHT VMAF v1
		// (vmaf_v1.0.16_*) models loaded by file from the Docker worker. Four of the
		// eight were added on 2026-08-11 after every bundled model was measured
		// scoring through the product ;
		// before that only vmaf_v1.0.16_3d0h had ever produced a score. The `float_`
		// variants are deliberately absent — ~4.4x the scoring time for ~0.02 of
		// score. `vmaf-models.test.ts` separately checks each entry against the
		// image's own model manifest.
		expect([...model.options].map((o) => o.value)).toEqual([
			"vmaf_v0.6.1",
			"vmaf_v0.6.1neg",
			"vmaf_4k_v0.6.1",
			"vmaf_v1.0.16_1d5h_2160",
			"vmaf_v1.0.16_3d0h",
			"vmaf_v1.0.16_3d0h_2160",
			"vmaf_v1.0.16_5d0h",
			"vmaf_v1.0.16_hfr_1d5h_2160",
			"vmaf_v1.0.16_hfr_3d0h",
			"vmaf_v1.0.16_hfr_3d0h_2160",
			"vmaf_v1.0.16_hfr_5d0h",
		]);
		expect(screen.getByLabelText("Also compute PSNR")).toBeInTheDocument();
	});

	it("selecting a model patches qc.model", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.change(screen.getByLabelText("VMAF model"), {
			target: { value: "vmaf_4k_v0.6.1" },
		});
		expect(onPatch).toHaveBeenCalledWith({
			qc: { vmaf: true, model: "vmaf_4k_v0.6.1", psnr: false },
		});
	});

	it("toggling PSNR patches qc.psnr", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.click(screen.getByLabelText("Also compute PSNR"));
		expect(onPatch).toHaveBeenCalledWith({
			qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: true },
		});
	});

	it("turning VMAF off clears PSNR too (clean default, no psnr-only state)", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: true },
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.click(screen.getByLabelText("Run VMAF QC after encoding"));
		expect(onPatch).toHaveBeenCalledWith({
			qc: { vmaf: false, model: DEFAULT_VMAF_MODEL, psnr: false },
		});
	});

	it("hides the 'VMAF only' toggle until VMAF is on", () => {
		render(<EncodingOptionsSection state={baseState} onPatch={vi.fn()} />);
		expect(
			screen.queryByLabelText("VMAF only (skip delivery outputs)"),
		).not.toBeInTheDocument();
	});

	it("reveals the 'VMAF only' toggle once VMAF is on", () => {
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
				}}
				onPatch={vi.fn()}
			/>,
		);
		expect(
			screen.getByLabelText("VMAF only (skip delivery outputs)"),
		).toBeInTheDocument();
	});

	it("toggling 'VMAF only' patches qc.only", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.click(screen.getByLabelText("VMAF only (skip delivery outputs)"));
		expect(onPatch).toHaveBeenCalledWith({
			qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false, only: true },
		});
	});
});

describe("EncodingOptionsSection — where the measured copies go", () => {
	const measured: WizardState = {
		...baseState,
		qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
	};
	const own = () =>
		screen.getByRole("checkbox", {
			name: "Write the measured copies to one folder",
		});

	it("leaves them beside each rendition until one folder is asked for", () => {
		const onPatch = vi.fn();
		render(<EncodingOptionsSection state={measured} onPatch={onPatch} />);
		expect(own()).not.toBeChecked();
		expect(
			screen.queryByLabelText("Folder for the measured copies"),
		).not.toBeInTheDocument();
		fireEvent.click(own());
		// "" is the base output path itself.
		expect(onPatch).toHaveBeenCalledWith({
			qc: { ...measured.qc, mirrorPath: "" },
		});
	});

	it("takes the folder, and goes back to beside each rendition", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...measured,
					qc: { ...measured.qc, mirrorPath: "checks/" } as WizardState["qc"],
				}}
				onPatch={onPatch}
			/>,
		);
		expect(own()).toBeChecked();
		const folder = screen.getByLabelText("Folder for the measured copies");
		expect(folder).toHaveValue("checks/");
		fireEvent.change(folder, { target: { value: "qc-run-2/" } });
		expect(onPatch).toHaveBeenLastCalledWith({
			qc: { ...measured.qc, mirrorPath: "qc-run-2/" },
		});
		fireEvent.click(own());
		expect(onPatch).toHaveBeenLastCalledWith({
			qc: { ...measured.qc, mirrorPath: undefined },
		});
	});

	it("is not offered while nothing is measured", () => {
		render(<EncodingOptionsSection state={baseState} onPatch={vi.fn()} />);
		expect(
			screen.queryByRole("checkbox", {
				name: "Write the measured copies to one folder",
			}),
		).not.toBeInTheDocument();
	});

	it.each([
		["Run VMAF QC after encoding", { vmaf: true }],
		["Run banding detection after encoding", { banding: true }],
	])("starts in the job's folder when %j is the first measure switched on in the file flow", (label, measure) => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={baseState}
				onPatch={onPatch}
				jobFolder="clip/"
			/>,
		);
		fireEvent.click(screen.getByLabelText(label));
		expect(onPatch).toHaveBeenCalledWith({
			qc: expect.objectContaining({ ...measure, mirrorPath: "clip/" }),
		});
	});

	it("is left as it is when a second measure is switched on", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={measured}
				onPatch={onPatch}
				jobFolder="clip/"
			/>,
		);
		fireEvent.click(
			screen.getByLabelText("Run banding detection after encoding"),
		);
		expect(onPatch.mock.lastCall?.[0].qc).not.toHaveProperty("mirrorPath");
	});

	// Switched off again with a folder typed: the folder is the one typed.
	it("is left as it is when a folder was already chosen", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: {
						vmaf: false,
						model: DEFAULT_VMAF_MODEL,
						psnr: false,
						mirrorPath: "",
					},
				}}
				onPatch={onPatch}
				jobFolder="clip/"
			/>,
		);
		fireEvent.click(screen.getByLabelText("Run VMAF QC after encoding"));
		expect(onPatch.mock.lastCall?.[0].qc.mirrorPath).toBe("");
	});

	it("is one field in the file flow's simple view, where empty is the destination folder", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...measured,
					qc: { ...measured.qc, mirrorPath: "clip/" } as WizardState["qc"],
				}}
				onPatch={onPatch}
				fileView
				jobFolder="clip/"
			/>,
		);
		expect(
			screen.queryByRole("checkbox", {
				name: "Write the measured copies to one folder",
			}),
		).not.toBeInTheDocument();
		const folder = screen.getByLabelText("Folder for the measured copies");
		expect(folder).toHaveValue("clip/");
		fireEvent.change(folder, { target: { value: "" } });
		expect(onPatch).toHaveBeenLastCalledWith({
			qc: { ...measured.qc, mirrorPath: undefined },
		});
	});
});

describe("EncodingOptionsSection — a measurement method only a loaded plan brings", () => {
	const loaded: WizardState = {
		...baseState,
		qc: {
			vmaf: true,
			model: DEFAULT_VMAF_MODEL,
			psnr: false,
			measurementMethod: "FRAME_INDEX_BT709_10BIT",
		},
	};

	it("is not offered by the wizard", () => {
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
				}}
				onPatch={vi.fn()}
			/>,
		);
		expect(
			screen.queryByLabelText("Measurement method"),
		).not.toBeInTheDocument();
	});

	it.each([
		false,
		true,
	])("is shown when the plan has one, and can be taken out (file view: %s)", (fileView) => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={loaded}
				onPatch={onPatch}
				fileView={fileView}
			/>,
		);
		const method = screen.getByLabelText("Measurement method");
		expect(method).toHaveValue("FRAME_INDEX_BT709_10BIT");
		fireEvent.change(method, { target: { value: "" } });
		expect(onPatch).toHaveBeenCalledWith({
			qc: { ...loaded.qc, measurementMethod: undefined },
		});
	});
});

describe("EncodingOptionsSection — what a job that only measures sets aside", () => {
	const analysed = (qc: WizardState["qc"]): WizardState => ({
		...baseState,
		startOptions: { aiSceneAnalysis: { filename: "analysis.json", path: "" } },
		qc,
	});

	it.each([
		[
			"VMAF only (skip delivery outputs)",
			{ vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false, only: true },
			false,
		],
		[
			"QC only (skip delivery outputs)",
			{
				vmaf: true,
				model: DEFAULT_VMAF_MODEL,
				psnr: false,
				banding: true,
				only: true,
			},
			false,
		],
		[
			"VMAF only (do not write the files)",
			{ vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false, only: true },
			true,
		],
		[
			"QC only (do not write the files)",
			{
				vmaf: false,
				model: DEFAULT_VMAF_MODEL,
				psnr: false,
				banding: true,
				only: true,
			},
			true,
		],
	] as const)("names the option %j that skips AI Scene Analysis", (option, qc, fileView) => {
		render(
			<EncodingOptionsSection
				state={analysed(qc)}
				onPatch={vi.fn()}
				fileView={fileView}
			/>,
		);
		// The option is called what its own checkbox is called in this view.
		expect(screen.getByRole("checkbox", { name: option })).toBeChecked();
		expect(
			screen.getByText(
				`“${option}” is on, so AI Scene Analysis is skipped. Turn that option off to use the settings saved here.`,
			),
		).toBeInTheDocument();
		expect(
			screen.getByRole("checkbox", {
				name: /Analyze within the main encoding/,
			}),
		).toBeDisabled();
	});
});

describe("ManifestSection — disabled under VMAF-only (qc.only)", () => {
	it("leaves the HLS/DASH manifest toggles enabled when qc.only is off", () => {
		render(<ManifestSection state={baseState} onPatch={vi.fn()} />);
		expect(
			screen.getByRole("checkbox", { name: "HLS (stream.m3u8)" }),
		).not.toBeDisabled();
		expect(
			screen.getByRole("checkbox", { name: "DASH (stream.mpd)" }),
		).not.toBeDisabled();
	});

	it("disables the manifest controls and shows a notice when qc.only is on", () => {
		render(
			<ManifestSection
				state={{
					...baseState,
					qc: {
						vmaf: true,
						model: DEFAULT_VMAF_MODEL,
						psnr: false,
						only: true,
					},
				}}
				onPatch={vi.fn()}
			/>,
		);
		// A native <fieldset disabled> disables every descendant control.
		expect(
			screen.getByRole("checkbox", { name: "HLS (stream.m3u8)" }),
		).toBeDisabled();
		expect(
			screen.getByRole("checkbox", { name: "DASH (stream.mpd)" }),
		).toBeDisabled();
		expect(screen.getByText(/VMAF only is on/i)).toBeInTheDocument();
	});
});

describe("plan preview reflects qc (Review step)", () => {
	it("adds a QC MP4 mirror op per video rendition when qc is on", () => {
		const off = evaluateWizardState(baseState);
		const on = evaluateWizardState({
			...baseState,
			qc: { vmaf: true, model: DEFAULT_VMAF_MODEL, psnr: false },
		});
		if (!off.ok || !on.ok) {
			throw new Error("expected valid plans");
		}
		// Two video renditions ⇒ two extra qc-muxing ops with qc on.
		expect(on.opCount).toBe(off.opCount + 2);
	});

	it("shows the qc block (model + psnr) in the Plan JSON preview", async () => {
		const { default: userEvent } = await import("@testing-library/user-event");
		const user = userEvent.setup();
		const on = evaluateWizardState({
			...baseState,
			qc: { vmaf: true, model: "vmaf_4k_v0.6.1", psnr: true },
		});
		render(<PlanPreview evaluation={on} />);
		await user.click(screen.getByRole("button", { name: "Plan JSON" }));
		const json = screen.getByTestId("plan-json").textContent ?? "";
		expect(json).toContain('"qc"');
		expect(json).toContain('"model": "vmaf_4k_v0.6.1"');
		expect(json).toContain('"psnr": true');
	});
});

/**
 * QC gate editor : the wizard's authoring surface for
 * plan.qc.gate — the last piece of row 86's recorded deferral. The pins:
 * zero rules = NO gate key (an empty gate cannot reach the schema), the
 * patch shape is the schema shape VERBATIM, target checkboxes drive
 * rule.renditions with empty-selection = absent, and the C29 hint appears
 * only under BLOCK_MANIFESTS.
 */
describe("EncodingOptionsSection — QC gate editor", () => {
	const DEFAULT_QC_FOR_TEST = {
		vmaf: true,
		model: DEFAULT_VMAF_MODEL,
		psnr: false,
	};
	const gateOnState: WizardState = {
		...baseState,
		qc: DEFAULT_QC_FOR_TEST,
	};

	it("adds a first rule with the schema-shaped patch (MARK_ONLY default)", () => {
		const onPatch = vi.fn();
		render(<EncodingOptionsSection state={gateOnState} onPatch={onPatch} />);
		fireEvent.click(screen.getByRole("button", { name: "Add gate rule" }));
		expect(onPatch).toHaveBeenCalledWith({
			qc: {
				vmaf: true,
				model: DEFAULT_VMAF_MODEL,
				psnr: false,
				gate: {
					rules: [{ metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 }],
					onFail: "MARK_ONLY",
				},
			},
		});
	});

	it("removing the last rule removes the WHOLE gate key", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...gateOnState,
					qc: {
						...(gateOnState.qc ?? DEFAULT_QC_FOR_TEST),
						gate: {
							rules: [{ metric: "VMAF_MEAN", scope: "OVERALL", gte: 80 }],
							onFail: "BLOCK_MANIFESTS",
						},
					},
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Remove gate rule 1" }));
		const patched = onPatch.mock.calls[0]?.[0] as {
			qc: { gate?: unknown };
		};
		expect(patched.qc.gate).toBeUndefined();
	});

	it("target checkboxes list the ladder's video keys; empty selection = renditions absent", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...gateOnState,
					qc: {
						...(gateOnState.qc ?? DEFAULT_QC_FOR_TEST),
						gate: {
							rules: [
								{
									metric: "VMAF_MIN",
									scope: "PER_RENDITION",
									gte: 60,
									renditions: ["v360"],
								},
							],
							onFail: "MARK_ONLY",
						},
					},
				}}
				onPatch={onPatch}
			/>,
		);
		// baseState's ladder is 360p/540p — unique heights keep the
		// fixture-identical key form (videoKeys docblock): v360 / v540.
		const v360 = screen.getByLabelText("v360") as HTMLInputElement;
		expect(v360.checked).toBe(true);
		expect((screen.getByLabelText("v540") as HTMLInputElement).checked).toBe(
			false,
		);
		// Unticking the only selected key drops `renditions` entirely.
		fireEvent.click(v360);
		const patched = onPatch.mock.calls[0]?.[0] as {
			qc: { gate: { rules: { renditions?: string[] }[] } };
		};
		expect(patched.qc.gate.rules[0]?.renditions).toBeUndefined();
	});

	it("clearing the threshold keeps the LAST VALID value — never snaps to 0 (review-204 I2)", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...gateOnState,
					qc: {
						...DEFAULT_QC_FOR_TEST,
						gate: {
							rules: [
								{
									metric: "VMAF_MEAN" as const,
									scope: "OVERALL" as const,
									gte: 85,
								},
							],
							onFail: "MARK_ONLY" as const,
						},
					},
				}}
				onPatch={onPatch}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Threshold"), {
			target: { value: "" },
		});
		// No patch at all: the state keeps 85 (the C29 gte-0 warning covers a
		// DELIBERATE zero typed as "0").
		expect(onPatch).not.toHaveBeenCalled();
		fireEvent.change(screen.getByLabelText("Threshold"), {
			target: { value: "90" },
		});
		expect(onPatch).toHaveBeenCalledTimes(1);
	});

	it("an ORPHANED target key renders as a checked box that can be unticked (review-204 N1)", () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...gateOnState,
					qc: {
						...DEFAULT_QC_FOR_TEST,
						gate: {
							rules: [
								{
									metric: "VMAF_MIN" as const,
									scope: "PER_RENDITION" as const,
									gte: 60,
									renditions: ["vGONE"],
								},
							],
							onFail: "MARK_ONLY" as const,
						},
					},
				}}
				onPatch={onPatch}
			/>,
		);
		const orphan = screen.getByLabelText("vGONE") as HTMLInputElement;
		expect(orphan.checked).toBe(true);
		fireEvent.click(orphan);
		const patched = onPatch.mock.calls[0]?.[0] as {
			qc: { gate: { rules: { renditions?: string[] }[] } };
		};
		expect(patched.qc.gate.rules[0]?.renditions).toBeUndefined();
	});

	it("PSNR_MEAN is disabled while qc.psnr is off (review-204 N5)", () => {
		render(
			<EncodingOptionsSection
				state={{
					...gateOnState,
					qc: {
						...DEFAULT_QC_FOR_TEST,
						gate: {
							rules: [
								{
									metric: "VMAF_MEAN" as const,
									scope: "OVERALL" as const,
									gte: 80,
								},
							],
							onFail: "MARK_ONLY" as const,
						},
					},
				}}
				onPatch={vi.fn()}
			/>,
		);
		const option = screen.getByRole("option", {
			name: /PSNR_MEAN \(enable PSNR first\)/,
		}) as HTMLOptionElement;
		expect(option.disabled).toBe(true);
	});

	it("the C29 hint renders only under BLOCK_MANIFESTS", () => {
		const withMode = (
			onFail: "MARK_ONLY" | "BLOCK_MANIFESTS",
		): WizardState => ({
			...gateOnState,
			qc: {
				...(gateOnState.qc ?? DEFAULT_QC_FOR_TEST),
				gate: {
					rules: [
						{
							metric: "VMAF_MEAN" as const,
							scope: "OVERALL" as const,
							gte: 80,
						},
					],
					onFail,
				},
			},
		});
		const { unmount } = render(
			<EncodingOptionsSection
				state={withMode("MARK_ONLY")}
				onPatch={vi.fn()}
			/>,
		);
		expect(screen.queryByText(/Blocking requires every manifest/)).toBeNull();
		unmount();
		render(
			<EncodingOptionsSection
				state={withMode("BLOCK_MANIFESTS")}
				onPatch={vi.fn()}
			/>,
		);
		expect(
			screen.getByText(/Blocking requires every manifest/),
		).toBeInTheDocument();
	});

	it("the Review-step plan JSON carries the authored gate verbatim", () => {
		const state: WizardState = {
			...gateOnState,
			qc: {
				...(gateOnState.qc ?? DEFAULT_QC_FOR_TEST),
				gate: {
					rules: [{ metric: "VMAF_HARMONIC_MEAN", scope: "OVERALL", gte: 88 }],
					onFail: "BLOCK_MANIFESTS",
				},
			},
		};
		const evaluated = evaluateWizardState(state);
		if (!evaluated.ok) {
			throw new Error(`plan invalid: ${evaluated.zodMessage}`);
		}
		expect(evaluated.plan.qc?.gate).toEqual({
			rules: [{ metric: "VMAF_HARMONIC_MEAN", scope: "OVERALL", gte: 88 }],
			onFail: "BLOCK_MANIFESTS",
		});
	});
	it("OFF with a plan that CARRIES qc offers an explicit removal — the 422 must not name a remedy the UI cannot perform (review-265 131-A4)", async () => {
		const onPatch = vi.fn();
		render(
			<EncodingOptionsSection
				state={{
					...baseState,
					qc: { vmaf: true, psnr: false, model: "vmaf_v0.6.1" },
				}}
				onPatch={onPatch}
			/>,
			"en",
			false,
		);
		expect(await screen.findByRole("alert")).toHaveTextContent(/turned off/i);
		fireEvent.click(
			screen.getByRole("button", { name: /Remove the QC block/i }),
		);
		expect(onPatch).toHaveBeenCalledWith({ qc: undefined });
	});
});
