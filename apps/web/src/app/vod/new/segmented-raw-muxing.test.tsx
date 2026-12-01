import { encodingPlanSchema, validatePlan } from "@bitovp/core";
import { tryImportPresetIntoWizard } from "@bitovp/core/wizard";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it } from "vitest";
import {
	readWizardDraft,
	restoreVodWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { renderLocalized } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { MuxingsSection } from "./muxings-section";

const credentialId = "00000000-0000-4000-8000-000000000001";
const initial: WizardState = {
	...DEFAULT_WIZARD_STATE,
	name: "Raw AAC delivery",
	videos: [],
	inputFiles: DEFAULT_WIZARD_STATE.inputFiles.map((input) => ({
		...input,
		credentialId,
		bucket: "raw-audio-source",
		path: "source.mp4",
	})),
	output: {
		...DEFAULT_WIZARD_STATE.output,
		credentialId,
		bucket: "raw-audio-delivery",
		basePath: "delivery/",
	},
	manifests: { hls: false, dash: false },
	timing: "POST_ENCODING",
};

it.each([
	"signal_%number%.aac",
	"segment_%number%.m4s",
] as const)("authors, saves and copies a Segmented RAW AAC muxing with %s", async (segmentNaming) => {
	let latest = initial;
	function Editor() {
		const [state, setState] = useState(initial);
		return (
			<MuxingsSection
				state={state}
				credentials={[]}
				onPatch={(patch) => {
					latest = { ...state, ...patch };
					setState(latest);
				}}
			/>
		);
	}
	renderLocalized(<Editor />);
	const user = userEvent.setup();
	await user.selectOptions(screen.getByLabelText("Container"), "SEGMENTED_RAW");
	await user.type(screen.getByLabelText("Name"), "AAC signal segments");
	await user.type(screen.getByLabelText("Segment length (s)"), "3.5");
	await user.type(screen.getByLabelText("Segment naming"), segmentNaming);
	await user.type(screen.getByLabelText("Destination path"), "review/");
	const plan = encodingPlanSchema.parse(buildPlan(latest));
	expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
		[],
	);
	expect(plan.muxings).toEqual([
		{
			key: "a128",
			kind: "SEGMENTED_RAW",
			streamKey: "a128",
			name: "AAC signal segments",
			segmentLength: 3.5,
			segmentNaming,
			destination: {
				outputKey: "origin",
				path: "delivery/review/",
				acl: "PUBLIC_READ",
			},
		},
	]);
	const copy = tryImportPresetIntoWizard(plan);
	if (!copy.ok) throw new Error(copy.reasonKey);
	const draftKey = "segmented-raw-audio-test";
	try {
		expect(writeWizardDraft(draftKey, "vod", copy.state, 1)).toBeTruthy();
		const draft = readWizardDraft(draftKey, "vod");
		if (!draft) throw new Error("Missing RAW draft");
		const restored = restoreVodWizardDraft(initial, draft);
		const reopened = buildPlan({
			...restored,
			inputFiles: restored.inputFiles.map((input) => ({
				...input,
				credentialId,
			})),
			output: { ...restored.output, credentialId },
		});
		expect(encodingPlanSchema.parse(reopened)).toEqual(plan);
	} finally {
		localStorage.removeItem(draftKey);
	}
});

it("does not offer Segmented RAW as a container for non-AAC renditions", () => {
	renderLocalized(
		<MuxingsSection
			state={{ ...initial, audios: [{ codec: "AC3", bitrate: 192_000 }] }}
			credentials={[]}
			onPatch={() => {}}
		/>,
	);
	expect(screen.queryByRole("option", { name: /segmented raw/i })).toBeNull();
});
