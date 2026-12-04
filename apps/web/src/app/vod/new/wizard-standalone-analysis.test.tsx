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
		name: "Enable AI Scene Analysis",
	});
	const standalone = screen.getByRole("checkbox", {
		name: "Run standalone VOD analysis",
	});
	expect(inline).not.toBeChecked();
	await userEvent.click(standalone);
	expect(inline).not.toBeChecked();
	expect(screen.getByLabelText("Standalone analysis mode")).toHaveValue(
		"ANALYSIS",
	);
	expect(
		screen.getByRole("button", {
			name: "Enable AI Scene Analysis — more information",
		}),
	).toHaveAccessibleDescription(/main encoding.*ad cues/i);
	expect(
		screen.getByRole("button", {
			name: "Run standalone VOD analysis — more information",
		}),
	).toHaveAccessibleDescription(/separate analysis.*720p HLS/i);

	const submit = await goToReview();
	expect(screen.getByText("Standalone VOD analysis")).toBeInTheDocument();
	expect(screen.getByText("Analysis only")).toBeInTheDocument();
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
	expect(screen.getByLabelText("Standalone analysis mode")).toHaveValue(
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
		screen.getByRole("checkbox", { name: "Enable AI Scene Analysis" }),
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
		screen.getByText(/compatible output for standalone VOD analysis/),
	).toBeVisible();
	await goToStep(/^6\. Encoding/);
	await openSceneAnalysis();
	await userEvent.click(
		screen.getByRole("checkbox", { name: "Run standalone VOD analysis" }),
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
		screen.queryByRole("checkbox", { name: "Run standalone VOD analysis" }),
	).not.toBeInTheDocument();
	expect(
		screen.getByRole("checkbox", { name: "Enable AI Scene Analysis" }),
	).toBeInTheDocument();
});
