import type {
	VodInputFavoriteWire,
	VodInputPreviewSubmission,
} from "@bitovp/core/vod-input-timeline";
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DocumentOrganizationContext } from "@/components/providers";
import { projectWizardDraft } from "@/lib/wizard-draft";
import { renderWithQuery } from "@/test/render";
import { readVodPlanJson } from "@/test/vod-plan-preview";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { FILE_OUTPUT_DEFAULT_STATE } from "./file-output";
import {
	clipA,
	clipB,
	cloudFacts,
	cloudFiller,
	cloudTask,
	credentialId,
	facts,
	organizationId,
	previewTask,
	sequenceId,
	taskB,
} from "./input-timeline/test-fixtures";
import { VodWizard } from "./wizard";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<object>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
// Only the browser's draft offer is replaced. Wizard, Editor, task validation,
// readiness callback, buildPlan and the Start/Update template gates remain real.
let seed: WizardState;
vi.mock("@/lib/wizard-draft-hook", async () => {
	const { useState } = await import("react");
	return {
		useWizardDraft: ({
			onRestore,
		}: {
			onRestore: (draft: unknown) => void;
		}) => {
			const [available, setAvailable] = useState(true);
			return {
				available,
				restore: () => {
					onRestore({ value: projectWizardDraft("vod", seed), step: 1 });
					setAvailable(false);
				},
				discard: vi.fn(),
				afterSubmission: vi.fn(),
			};
		},
	};
});

const accountId = "30000000-0000-4000-8000-000000000001";
const templateId = "30000000-0000-4000-8000-000000000004";
const favorite = (kind: "IMAGE" | "AUDIO"): VodInputFavoriteWire => ({
	id:
		kind === "IMAGE"
			? "30000000-0000-4000-8000-000000000002"
			: "30000000-0000-4000-8000-000000000003",
	credentialId,
	bucket: "sources",
	objectKey: kind === "IMAGE" ? "logo.png" : "voice.wav",
	label: kind === "IMAGE" ? "Test logo" : "Test audio",
	kind,
	availability: "AVAILABLE",
	inputKind: "S3",
});
let holdProbes = false;
let filler: typeof cloudFiller | undefined;
let completeFile: (() => void) | undefined;
let heldProbes: Array<() => void> = [];
const submissions = () =>
	apiFetch.mock.calls
		.filter(
			([url, init]) =>
				url === "/api/vod/input-previews" && init?.method === "POST",
		)
		.map(([, init]) => JSON.parse(init.body) as VodInputPreviewSubmission);
const probes = () =>
	submissions().filter((request) => request.kind === "PROBE");

beforeEach(() => {
	vi.clearAllMocks();
	holdProbes = false;
	filler = undefined;
	completeFile = undefined;
	heldProbes = [];
	seed = {
		...DEFAULT_WIZARD_STATE,
		name: "Timeline logo readiness",
		accountId,
		inputFiles: [
			{
				key: "a",
				inputKey: "a",
				kind: "S3",
				credentialId,
				bucket: "sources",
				path: "a.mp4",
			},
		],
		inputTimeline: {
			schemaVersion: 1,
			id: sequenceId,
			audioEnabled: true,
			clips: [{ id: clipA, sourceKey: "a", inMs: 0, outMs: 8_000 }],
		},
		output: {
			...DEFAULT_WIZARD_STATE.output,
			credentialId,
			bucket: "output",
			basePath: "test-only",
		},
	};
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session")
			return {
				configured: false,
				authenticated: true,
				mode: "none",
				organizationId,
			};
		if (url === "/api/credentials")
			return [{ id: credentialId, label: "Synthetic S3", provider: "AWS_S3" }];
		if (url === "/api/bitmovin-accounts")
			return [
				{ id: accountId, label: "Synthetic account", internalHevcV2: false },
			];
		if (url === `/api/presets/${templateId}`)
			return {
				name: "Synthetic timeline template",
				body: buildPlan(seed),
				updatedAt: "2026-11-13T00:00:00.000Z",
			};
		if (url === "/api/vod/input-favorites")
			return { favorites: [favorite("IMAGE"), favorite("AUDIO")] };
		if (url === "/api/vod/input-previews" && init?.method === "POST") {
			const request = JSON.parse(
				String(init.body),
			) as VodInputPreviewSubmission;
			if (request.kind === "PROBE") {
				const response = {
					task: previewTask({
						kind: "PROBE",
						result: {
							sources: request.sources.map((source) => ({
								...(seed.inputTimeline?.schemaVersion === 2
									? (cloudFacts.find((fact) => fact.key === source.key) ??
										facts[0])
									: facts[0]),
								key: source.key,
							})),
						},
					}),
				};
				if (holdProbes)
					return new Promise((resolve) =>
						heldProbes.push(() => resolve(response)),
					);
				return response;
			}
			if (
				request.kind === "TIMELINE_PREPARE" &&
				request.mode === "CLOUD_CONCATENATION"
			)
				return {
					task: cloudTask(request, {
						result: { cloudConcatenation: filler ? { filler } : {} },
					}),
				};
			if (request.kind === "TIMELINE_PREPARE")
				return new Promise((resolve) => {
					completeFile = () =>
						resolve({
							task: previewTask({
								kind: "TIMELINE_PREPARE",
								id: taskB,
								result: {
									preparation: {
										...cloudFiller,
										durationMs: 8000,
										profile: "H264_CRF12_AAC320_SDR8_V1",
									},
								},
							}),
						});
				});
			if (request.kind === "PREVIEW")
				return {
					task: previewTask({
						result: {
							preview: { ...request.range, size: 1024, sha256: "b".repeat(64) },
						},
					}),
				};
		}
		if (init?.method && init.method !== "GET" && init.method !== "DELETE")
			throw new Error(`Unexpected write: ${url}`);
		return [];
	});
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

async function step(name: RegExp) {
	await userEvent.click(
		within(screen.getByRole("navigation", { name: "Wizard steps" })).getByRole(
			"button",
			{ name },
		),
	);
}
type Action = "Start encoding" | "Update template";
async function review(action: Action = "Start encoding") {
	await step(/^8\. Review$/);
	return screen.getByRole("button", { name: action });
}
async function mountReady(action: Action = "Start encoding") {
	renderWithQuery(
		<DocumentOrganizationContext.Provider value={organizationId}>
			<VodWizard
				editPresetId={action === "Update template" ? templateId : undefined}
			/>
		</DocumentOrganizationContext.Provider>,
	);
	await userEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await screen.findByText("Preview ready");
	expect(await review(action)).toBeEnabled();
	await step(/^2\./);
	await screen.findByText("Preview ready");
}

async function mountIndependentEdit() {
	seed.inputFiles.push({
		key: "b",
		inputKey: "b",
		kind: "S3",
		credentialId,
		bucket: "sources",
		path: "b.mp4",
	});
	seed.inputTimeline = {
		schemaVersion: 2,
		id: sequenceId,
		audioEnabled: true,
		durationMs: 8000,
		videoClips: [
			{ id: clipA, sourceKey: "a", startMs: 0, inMs: 0, outMs: 8000 },
		],
		audioClips: [
			{ id: clipB, sourceKey: "b", startMs: 0, inMs: 1000, outMs: 9000 },
		],
	};
	renderWithQuery(
		<DocumentOrganizationContext.Provider value={organizationId}>
			<VodWizard />
		</DocumentOrganizationContext.Provider>,
	);
	await userEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await screen.findByText("Preview ready");
}
const preparations = () =>
	submissions().filter((request) => request.kind === "TIMELINE_PREPARE");
const pin = () => screen.getByLabelText("Pinned encoder version");

it.each([
	"pending MP4",
	"ready MP4",
	"cloud",
])("changes cloud eligibility with an output logo during %s preparation", async (mode) => {
	seed.encoderVersion = "3.0.0";
	await mountIndependentEdit();
	const cloud = mode === "cloud";
	const pending = mode === "pending MP4";
	fireEvent.click(
		screen.getByRole("button", {
			name: cloud ? "Prepare cloud concatenation" : "Prepare encoding input",
		}),
	);
	if (cloud)
		await screen.findByRole("button", { name: "Cloud concatenation ready" });
	else {
		await waitFor(() => expect(completeFile).toBeDefined());
		if (!pending) await act(async () => completeFile?.());
	}
	await userEvent.click(
		screen.getByRole("button", { name: "Use Test logo as an output logo" }),
	);
	await screen.findByText(/Input previews do not display them/);
	expect(
		screen.queryByRole("button", { name: /cloud concatenation/i }),
	).toBeNull();
	if (cloud) {
		expect(await review()).toBeDisabled();
		expect(
			JSON.parse(readVodPlanJson()).inputTimelinePreparation,
		).toBeUndefined();
	} else {
		if (pending) {
			expect(
				screen.getByRole("button", { name: "Preparing encoding input…" }),
			).toBeDisabled();
			await act(async () => completeFile?.());
		}
		expect(
			screen.getByRole("button", { name: "Encoding input ready" }),
		).toBeDisabled();
		await step(/^1\./);
		fireEvent.change(pin(), { target: { value: "2.294.0" } });
		expect(await review()).toBeEnabled();
		expect(JSON.parse(readVodPlanJson())).toMatchObject({
			inputTimelinePreparation: { taskId: taskB },
			filters: [{ kind: "WATERMARK" }],
		});
	}
	expect(probes()).toHaveLength(1);
	expect(preparations()).toHaveLength(1);
});

it("requires an explicit 3.0.0 pin and a current cloud preparation before Review can start an independent edit", async () => {
	await mountIndependentEdit();
	expect(screen.getByText(/3.0.0 under Basics/)).toBeVisible();
	expect(
		screen.queryByRole("button", { name: "Prepare cloud concatenation" }),
	).toBeNull();
	expect(await review()).toBeDisabled();
	expect(
		screen.getByRole("button", {
			name: /Sources.*prepare cloud concatenation/,
		}),
	).toBeVisible();
	await step(/^1\./);
	expect(pin()).toHaveValue(DEFAULT_WIZARD_STATE.encoderVersion);
	fireEvent.change(pin(), { target: { value: "3.0.0" } });
	await step(/^2\./);
	await screen.findByText("Preview ready");
	expect(preparations()).toHaveLength(0);
	await userEvent.click(
		screen.getByRole("button", { name: "Prepare cloud concatenation" }),
	);
	await screen.findByRole("button", { name: "Cloud concatenation ready" });
	expect(JSON.parse(readVodPlanJson())).toMatchObject({
		bitmovin: { encoderVersion: "3.0.0" },
		inputTimelinePreparation: { taskId: taskB, mode: "CLOUD_CONCATENATION" },
		ingest: [
			{ selectionMode: "VIDEO_RELATIVE", inputPath: "a.mp4" },
			{ selectionMode: "AUDIO_RELATIVE", inputPath: "b.mp4" },
		],
		trimmingStreams: [
			{ offset: 0, duration: 8 },
			{ offset: 1, duration: 8 },
		],
	});
	expect(await review()).toBeEnabled();
	expect(screen.getByText("Cloud concatenation (Encoder 3.0.0)")).toBeVisible();
	await step(/^1\./);
	fireEvent.change(pin(), { target: { value: "2.294.0" } });
	fireEvent.change(pin(), { target: { value: "3.0.0" } });
	expect(await review()).toBeDisabled();
	expect(
		JSON.parse(readVodPlanJson()).inputTimelinePreparation,
	).toBeUndefined();
	expect(preparations()).toHaveLength(1);
	expect(
		apiFetch.mock.calls.some(
			([url, init]) =>
				init?.method === "POST" && url !== "/api/vod/input-previews",
		),
	).toBe(false);
});

it.each([
	false,
	true,
])("validates the gap filler before showing cloud readiness, foreign task = %s", async (foreign) => {
	seed.encoderVersion = "3.0.0";
	seed.inputTimeline = {
		schemaVersion: 2,
		id: sequenceId,
		audioEnabled: true,
		durationMs: 8000,
		videoClips: [
			{ id: clipA, sourceKey: "a", startMs: 0, inMs: 0, outMs: 8000 },
		],
		audioClips: [
			{ id: clipB, sourceKey: "a", startMs: 1000, inMs: 0, outMs: 7000 },
		],
	};
	filler = structuredClone(cloudFiller);
	if (foreign) {
		filler.source.key = "foreign";
		filler.facts.key = "foreign";
	}
	renderWithQuery(
		<DocumentOrganizationContext.Provider value={organizationId}>
			<VodWizard />
		</DocumentOrganizationContext.Provider>,
	);
	await userEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await screen.findByText("Preview ready");
	await userEvent.click(
		screen.getByRole("button", { name: "Prepare cloud concatenation" }),
	);
	if (foreign) {
		await screen.findByText(/does not match the current edit/);
		expect(
			screen.getByRole("button", { name: "Prepare encoding input" }),
		).toBeEnabled();
		expect(await review()).toBeDisabled();
		return;
	}
	await screen.findByRole("button", { name: "Cloud concatenation ready" });
	const plan = JSON.parse(readVodPlanJson());
	expect(plan.ingest).toContainEqual(
		expect.objectContaining({
			selectionMode: "AUDIO_RELATIVE",
			inputPath: cloudFiller.source.objectKey,
		}),
	);
	expect(JSON.stringify(plan.concatenationStreams)).not.toMatch(
		/paddingBefore|paddingAfter/,
	);
	expect(await review()).toBeEnabled();
});

it("repairs a keyframe validation issue in Sources while preserving the input timeline", async () => {
	seed.sources = { ...seed.sources, keyframes: [{ key: "", time: 2 }] };
	const { container } = renderWithQuery(
		<DocumentOrganizationContext.Provider value={organizationId}>
			<VodWizard />
		</DocumentOrganizationContext.Provider>,
	);
	await userEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await screen.findByText("Preview ready");
	await step(/^1\./);
	const keyframeIssue = /Sources.*Keyframes.*Keys are/i;
	expect(screen.queryByRole("button", { name: keyframeIssue })).toBeNull();
	await step(/Review/);
	fireEvent.click(screen.getByRole("button", { name: keyframeIssue }));
	const timeline = screen.getByRole("region", { name: "Input timeline" });
	expect(
		screen.getByText("Keyframes — ad cues (1)").closest("details"),
	).toHaveAttribute("open");
	const key = container.querySelector<HTMLInputElement>("#wz-kf-0-key");
	if (!key) throw new Error("Missing keyframe key");
	expect(key).toBeVisible();
	expect(key).toHaveFocus();
	fireEvent.change(key, { target: { value: "opening-cue" } });
	expect(screen.getByRole("region", { name: "Input timeline" })).toBe(timeline);
	expect(JSON.parse(readVodPlanJson())).toMatchObject({
		keyframes: [{ key: "opening-cue", time: 2 }],
		trimmingStreams: expect.arrayContaining([
			expect.objectContaining({ offset: 0, duration: 8 }),
		]),
	});
});

it.each<Action>([
	"Start encoding",
	"Update template",
])("keeps %s eligible after applying an output logo without remounting or probing AV again", async (action) => {
	await mountReady(action);
	const editor = screen.getByRole("region", {
		name: "Input timeline",
	});
	const preview = screen.getByLabelText("Input timeline preview", {
		exact: true,
	});
	const probeCount = probes().length;
	await userEvent.click(
		screen.getByRole("button", { name: "Use Test logo as an output logo" }),
	);
	await screen.findByText(/Input previews do not display them/);
	expect(screen.getByRole("region", { name: "Input timeline" })).toBe(editor);
	expect(screen.getByLabelText("Input timeline preview", { exact: true })).toBe(
		preview,
	);
	expect(probes()).toHaveLength(probeCount);
	expect(
		probes().every((request) =>
			request.sources.every((source) => source.objectKey !== "logo.png"),
		),
	).toBe(true);
	// Go directly to Review once. Returning to the editor first would re-PROBE
	// and hide a stale readiness signature held by the parent wizard.
	expect(await review(action)).toBeEnabled();
	expect(probes()).toHaveLength(probeCount);
});

it("opens all settings when an output logo is applied in the simple view of the file flow, where the Ladder step shows it", async () => {
	seed = {
		...FILE_OUTPUT_DEFAULT_STATE,
		name: seed.name,
		accountId,
		inputFiles: seed.inputFiles,
		inputTimeline: seed.inputTimeline,
		output: {
			...FILE_OUTPUT_DEFAULT_STATE.output,
			credentialId,
			bucket: "output",
			basePath: "test-only",
		},
	};
	renderWithQuery(
		<DocumentOrganizationContext.Provider value={organizationId}>
			<VodWizard flow="file" />
		</DocumentOrganizationContext.Provider>,
	);
	await userEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await screen.findByText("Preview ready");
	const steps = () =>
		within(
			screen.getByRole("navigation", { name: "Wizard steps" }),
		).getAllByRole("button");
	expect(steps()).toHaveLength(6);
	// A source is no setting of a step this view leaves out, and keeps it.
	await userEvent.click(
		screen.getByRole("button", { name: "Add Test audio to sources" }),
	);
	expect(steps()).toHaveLength(6);
	await userEvent.click(
		screen.getByRole("button", { name: "Use Test logo as an output logo" }),
	);
	await screen.findByText(/Input previews do not display them/);
	expect(steps()).toHaveLength(8);
	const back = screen.getByRole("button", { name: "Back to simple view" });
	expect(back).toBeDisabled();
	expect(back).toHaveAccessibleDescription(
		"Settings the simple view does not show are in use in: Ladder.",
	);
});

it("invalidates actual AV source changes until the real editor completes a fresh probe", async () => {
	await mountReady();
	holdProbes = true;
	const probeCount = probes().length;
	await userEvent.click(
		screen.getByRole("button", { name: "Add Test audio to sources" }),
	);
	await waitFor(() => expect(heldProbes).toHaveLength(1));
	expect(probes()).toHaveLength(probeCount + 1);
	expect(await review()).toBeDisabled();
	await step(/^2\./);
	await waitFor(() => expect(heldProbes).toHaveLength(2));
	await act(async () => {
		for (const resolve of heldProbes) resolve();
	});
	await screen.findByText("Preview ready");
	expect(
		probes()
			.at(-1)
			?.sources.some((source) => source.objectKey === "voice.wav"),
	).toBe(true);
	expect(await review()).toBeEnabled();
});
