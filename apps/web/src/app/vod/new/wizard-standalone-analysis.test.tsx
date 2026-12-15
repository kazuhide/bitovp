import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { FeatureFlagsProvider } from "@/lib/feature-flags/context";
import { projectWizardDraft } from "@/lib/wizard-draft";
import { renderWithQuery } from "@/test/render";
import { DEFAULT_WIZARD_STATE } from "./build-plan";
import { VodWizard } from "./wizard";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

let draft: Record<string, unknown>;
vi.mock("@/lib/wizard-draft-hook", async () => {
	const { useState } = await import("react");
	return {
		useWizardDraft: ({
			onRestore,
		}: {
			onRestore: (value: unknown) => void;
		}) => {
			const [available, setAvailable] = useState(true);
			return {
				available,
				restore: () => {
					onRestore({ value: projectWizardDraft("vod", draft), step: 5 });
					setAvailable(false);
				},
				discard: vi.fn(),
				afterSubmission: vi.fn(),
			};
		},
	};
});

const credentialId = "44444444-4444-4444-8444-444444444444";
const azureCredentialId = "44444444-4444-4444-8444-444444444445";
beforeEach(() => {
	vi.clearAllMocks();
	draft = {
		...DEFAULT_WIZARD_STATE,
		name: "Film review",
		accountId: "33333333-3333-4333-8333-333333333333",
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				credentialId,
				bucket: "source",
				path: "film.mp4",
			},
		],
		output: {
			...DEFAULT_WIZARD_STATE.output,
			kind: "S3",
			credentialId,
			bucket: "output",
			basePath: "films/review/",
		},
	};
	apiFetch.mockImplementation(
		async (url: string, options?: { method?: string }) => {
			if (url === "/api/auth/session")
				return {
					configured: true,
					authenticated: true,
					mode: "users",
					role: "OPERATOR",
					organizationId: "org",
					effectiveUserId: "user",
				};
			if (options?.method === "POST")
				return { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" };
			if (url === "/api/credentials")
				return [
					{ id: credentialId, label: "S3", provider: "AWS_S3" },
					{ id: azureCredentialId, label: "Azure", provider: "AZURE_BLOB" },
				];
			if (url.startsWith("/api/infrastructure/")) return { items: [] };
			return [];
		},
	);
});

async function restore(vodClipping = true) {
	renderWithQuery(
		<FeatureFlagsProvider flags={{}} vodClipping={vodClipping}>
			<VodWizard />
		</FeatureFlagsProvider>,
	);
	await userEvent.click(screen.getByRole("button", { name: "Restore" }));
	await openSceneAnalysis();
}

async function openSceneAnalysis() {
	await userEvent.click(screen.getByText(/^AI Scene Analysis(?: \(on\))?$/i));
}

async function goToStep(name: RegExp) {
	await userEvent.click(
		within(screen.getByRole("navigation", { name: /wizard steps/i })).getByRole(
			"button",
			{ name },
		),
	);
}

async function goToReview() {
	await goToStep(/review/i);
	return screen.getByRole("button", { name: "Start encoding" });
}

function requests() {
	return apiFetch.mock.calls.filter(
		([url, options]) =>
			url === "/api/encoding-jobs" && options?.method === "POST",
	);
}

it("offers both AISA explanations and submits an independent analysis beside the encoding plan", async () => {
	await restore();
	const inline = screen.getByRole("checkbox", {
		name: "Analyze within the main encoding",
	});
	const standalone = screen.getByRole("checkbox", {
		name: "Analyze with the Clipping API",
	});
	expect(inline).not.toBeChecked();
	await userEvent.click(standalone);
	expect(inline).not.toBeChecked();
	expect(screen.getByLabelText("Clipping API action")).toHaveValue("ANALYSIS");
	expect(
		screen.getByRole("button", {
			name: "Analyze within the main encoding — more information",
		}),
	).toHaveAccessibleDescription(/main encoding.*ad cues/i);
	expect(
		screen.getByRole("button", {
			name: "Analyze with the Clipping API — more information",
		}),
	).toHaveAccessibleDescription(/separate analysis.*720p HLS/i);

	expect(screen.queryByRole("note")).not.toBeInTheDocument();
	await userEvent.click(
		screen.getByRole("button", {
			name: "Clipping API action — more information",
		}),
	);
	const help = within(await screen.findByRole("note"));
	expect(help.getByText("Export analysis results")).toBeVisible();
	expect(help.getByText(/Write the analysis JSON and 720p HLS/)).toBeVisible();
	expect(help.getByText("Prepare for later clipping")).toBeVisible();
	expect(
		help.getByText(
			/save video for generating clips later in the Library.*Use Bitmovin API/,
		),
	).toBeVisible();
	expect(help.getByText("Generate clips automatically")).toBeVisible();
	expect(
		help.getByText(/export clips based on the instruction you enter/),
	).toBeVisible();
	await userEvent.click(help.getByRole("button", { name: "Close" }));

	const submit = await goToReview();
	expect(screen.getByText("Clipping API")).toBeInTheDocument();
	expect(screen.getByText("Export analysis results")).toBeInTheDocument();
	await waitFor(() => expect(submit).toBeEnabled());
	await userEvent.click(submit);
	await waitFor(() => expect(requests()).toHaveLength(1));
	const body = JSON.parse(requests()[0]?.[1].body);
	expect(body.standaloneVodAnalysis).toEqual({ mode: "ANALYSIS" });
	expect(body.plan).not.toHaveProperty("standaloneVodAnalysis");
	expect(body.plan).not.toHaveProperty("aiSceneAnalysis");
});

it("restores clip preferences and submits them with inline AISA after the instruction is set", async () => {
	draft.standaloneVodAnalysis = {
		mode: "GENERATE_CLIPS",
		prompt: "",
		subtitles: true,
	};
	await restore();
	expect(screen.getByLabelText("Clipping API action")).toHaveValue(
		"GENERATE_CLIPS",
	);
	expect(
		screen.getByRole("checkbox", { name: "Include subtitles" }),
	).toBeChecked();
	const submit = await goToReview();
	expect(submit).toBeDisabled();
	expect(screen.getByText("Enter a clip instruction.")).toBeInTheDocument();
	expect(requests()).toHaveLength(0);
	await goToStep(/^6\. Encoding/);
	await openSceneAnalysis();
	await userEvent.click(
		screen.getByRole("checkbox", { name: "Analyze within the main encoding" }),
	);
	fireEvent.change(screen.getByLabelText("Clip instruction"), {
		target: { value: "  Find a short introduction for the trailer.  " },
	});
	const revised = await goToReview();
	await waitFor(() => expect(revised).toBeEnabled());
	await userEvent.click(revised);
	await waitFor(() => expect(requests()).toHaveLength(1));
	const body = JSON.parse(requests()[0]?.[1].body);
	expect(body.standaloneVodAnalysis).toEqual({
		mode: "GENERATE_CLIPS",
		prompt: "Find a short introduction for the trailer.",
		subtitles: true,
	});
	expect(body.plan.aiSceneAnalysis).toMatchObject({
		assetDescription: { filename: "analysis.json" },
	});
});

it("prevents standalone analysis on an input QC capture before starting an encoding", async () => {
	draft.intakeQc = {
		reportId: "00000000-0000-4000-8000-00000000000b",
		targetDigest: "a".repeat(64),
	};
	draft.standaloneVodAnalysis = { mode: "PREPARE_CLIPS" };
	await restore();
	const submit = await goToReview();
	expect(submit).toBeDisabled();
	expect(
		screen.getByText(/The Clipping API cannot use an input QC capture/),
	).toBeVisible();
	expect(requests()).toHaveLength(0);
});

it("blocks a standalone request with an unsupported output and supports removing the option", async () => {
	draft.output = {
		...DEFAULT_WIZARD_STATE.output,
		kind: "AZURE",
		credentialId: azureCredentialId,
		bucket: "delivery",
		basePath: "films/review/",
	};
	draft.standaloneVodAnalysis = { mode: "PREPARE_CLIPS" };
	await restore();
	const submit = await goToReview();
	expect(submit).toBeDisabled();
	expect(
		screen.getByText(/compatible output to use the Clipping API/),
	).toBeVisible();
	await goToStep(/^6\. Encoding/);
	await openSceneAnalysis();
	await userEvent.click(
		screen.getByRole("checkbox", { name: "Analyze with the Clipping API" }),
	);
	const revised = await goToReview();
	await waitFor(() => expect(revised).toBeEnabled());
	await userEvent.click(revised);
	await waitFor(() => expect(requests()).toHaveLength(1));
	expect(JSON.parse(requests()[0]?.[1].body)).not.toHaveProperty(
		"standaloneVodAnalysis",
	);
});

it("hides the new option when the feature is unavailable", async () => {
	await restore(false);
	expect(
		screen.queryByRole("checkbox", { name: "Analyze with the Clipping API" }),
	).not.toBeInTheDocument();
	expect(
		screen.getByRole("checkbox", { name: "Analyze within the main encoding" }),
	).toBeInTheDocument();
});
