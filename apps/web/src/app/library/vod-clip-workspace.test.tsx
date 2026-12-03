// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { VodClipWorkspace } from "./vod-clip-workspace";

vi.mock("@/components/providers", () => ({
	useDocumentOrganization: () => "00000000-0000-4000-8000-000000000001",
}));
vi.mock("@/lib/i18n/context", () => ({
	useT: () => ({ locale: "en", t: (key: string) => key }),
}));
vi.mock("@/lib/auth/use-role-access", () => ({
	useMutationAccess: () => true,
}));
const source = vi.hoisted(() => ({
	prepared: false,
	canPrepareAfterReady: false,
	failed: false,
	reselectAnalysis: false,
	destinationsUnavailable: false,
	contentRevision: 1,
	calls: vi.fn(),
}));
const contentId = "00000000-0000-4000-8000-000000000002";
const clipsPath = `/api/library/${contentId}/clip-analyses`;
const originalDestination = {
	id: "output-original",
	kind: "S3",
	credentialId: "credential-original",
	prefix: "clips",
};
const anotherAwsDestination = {
	id: "output-archive",
	kind: "S3",
	credentialId: "credential-archive",
	prefix: "clips",
};
const earlierDestination = {
	id: "output-gcs",
	kind: "GCS_SERVICE_ACCOUNT",
	credentialId: "campaign-read",
	prefix: "campaign/december",
};
const earlierAnalysisId = "00000000-0000-4000-8000-000000000004";
const newerAnalysisId = "00000000-0000-4000-8000-000000000005";
const earlierAnalysis = {
	id: earlierAnalysisId,
	kind: "ANALYSIS",
	state: "READY",
	createdAt: "2026-12-02T00:00:00Z",
	analysisTaskId: null,
	renders: [],
};
vi.mock("@/lib/auth/use-session", () => ({
	useSession: () => ({
		data: { configured: true, authenticated: true, mode: "password" },
	}),
}));
vi.mock("@/lib/api", () => ({
	apiFetch: async (path: string, init?: RequestInit) => {
		source.calls(path, init);
		if (init?.method === "POST") {
			return path === clipsPath && source.reselectAnalysis
				? earlierAnalysis
				: {};
		}
		const url = new URL(path, "http://localhost");
		if (url.pathname.endsWith("/clip-analyses/destinations")) {
			if (source.destinationsUnavailable) throw new Error("Offline");
			return {
				accountName: "Studio account",
				outputs: [
					{
						id: originalDestination.id,
						label: "Editorial AWS",
						kind: "S3",
						bucket: "studio-clips",
					},
					{
						id: earlierDestination.id,
						label: "Campaign GCS",
						kind: earlierDestination.kind,
					},
					{
						id: anotherAwsDestination.id,
						label: "Archive AWS",
						kind: anotherAwsDestination.kind,
						bucket: "archive-clips",
					},
				],
				credentials: [
					{
						id: originalDestination.credentialId,
						label: "Media team AWS",
						kind: "S3",
					},
					{
						id: earlierDestination.credentialId,
						label: "Campaign media team",
						kind: earlierDestination.kind,
					},
					{
						id: anotherAwsDestination.credentialId,
						label: "Archive team AWS",
						kind: anotherAwsDestination.kind,
					},
				],
			};
		}
		const isEarlierSelection =
			url.searchParams.get("analysisId") === earlierAnalysisId;
		const destination =
			source.contentRevision === 1
				? isEarlierSelection
					? earlierDestination
					: originalDestination
				: null;
		const currentAnalysisId = isEarlierSelection
			? earlierAnalysisId
			: source.prepared || source.failed
				? newerAnalysisId
				: null;
		return path.startsWith("/api/library/edits")
			? {
					items: [
						{
							id: "00000000-0000-4000-8000-000000000003",
							title: "Existing local draft",
							variant: "LANDSCAPE",
							durationFrames: null,
							fps: null,
							latestSuccessfulExport: null,
						},
					],
					total: 1,
					offset: 0,
				}
			: {
					method: "BITMOVIN",
					settingsVersion: "settings",
					providerEnabled: true,
					contentRevision: source.contentRevision,
					sourceName:
						source.contentRevision === 1 ? "game.mp4" : "replacement.mp4",
					outputPath: destination?.prefix ?? null,
					destination,
					canPrepare: !source.prepared || source.canPrepareAfterReady,
					canGenerate: source.prepared,
					currentAnalysisId,
					receipts: [
						...(source.prepared || source.failed
							? [
									{
										...earlierAnalysis,
										id: newerAnalysisId,
										state: source.failed ? "FAILED" : "READY",
										createdAt: "2026-12-03T00:00:00Z",
									},
								]
							: []),
						...(source.reselectAnalysis ? [earlierAnalysis] : []),
					],
				};
	},
}));

beforeEach(() => {
	source.prepared = false;
	source.canPrepareAfterReady = false;
	source.failed = false;
	source.reselectAnalysis = false;
	source.destinationsUnavailable = false;
	source.contentRevision = 1;
	source.calls.mockClear();
});

function renderWorkspace() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const workspace = (id: string) => (
		<QueryClientProvider client={client}>
			<VodClipWorkspace contentId={id} />
		</QueryClientProvider>
	);
	const { rerender } = render(workspace(contentId));
	return { client, switchContent: (id: string) => rerender(workspace(id)) };
}

it("keeps an existing local draft openable while the configured API workflow prepares", async () => {
	renderWorkspace();
	await screen.findByText("game.mp4");
	expect(screen.getByText("Use Bitmovin API")).toBeDefined();
	expect(screen.getByRole("button", { name: "Start analysis" })).toBeDefined();
	expect(screen.queryByRole("button", { name: "Generate clips" })).toBeNull();
	const draft = await screen.findByRole("link", {
		name: "Existing local draft",
	});
	expect(draft.getAttribute("href")).toBe(
		"/library/edits/00000000-0000-4000-8000-000000000003",
	);
	expect(
		screen.queryByRole("link", { name: "editing.createAnotherClip" }),
	).toBeNull();
});

it("allows generation from a verified standalone source when the original job is unavailable", async () => {
	source.prepared = true;
	renderWorkspace();
	const prompt = await screen.findByRole("textbox", {
		name: "What should be clipped?",
	});
	fireEvent.change(prompt, { target: { value: "Find the goals" } });
	expect(
		screen.getByRole<HTMLButtonElement>("button", { name: "Generate clips" })
			.disabled,
	).toBe(false);
	expect(
		screen.queryByText("A registered single-file Input could not be verified."),
	).toBeNull();
	expect(
		source.calls.mock.calls.some(([path]) =>
			String(path).startsWith(`${clipsPath}/destinations`),
		),
	).toBe(false);
});

it("selects a named destination and generates using its reused analysis", async () => {
	source.prepared = true;
	source.canPrepareAfterReady = true;
	source.reselectAnalysis = true;
	const { switchContent } = renderWorkspace();
	const output = await screen.findByRole("combobox", {
		name: "Bitmovin output",
	});
	expect(screen.getByRole("button", { name: "Generate clips" })).toBeDefined();

	const campaign = screen.getByRole<HTMLOptionElement>("option", {
		name: "Campaign GCS",
	});
	fireEvent.change(output, { target: { value: campaign.value } });
	expect(screen.queryByRole("button", { name: "Generate clips" })).toBeNull();
	expect(screen.queryByRole("option", { name: "Media team AWS" })).toBeNull();
	const credential = screen.getByRole<HTMLOptionElement>("option", {
		name: "Campaign media team",
	});
	fireEvent.change(
		screen.getByRole("combobox", { name: "Storage credential" }),
		{
			target: { value: credential.value },
		},
	);
	const folder = screen.getByRole("textbox", { name: "Destination folder" });
	fireEvent.change(folder, { target: { value: "https://invalid.test" } });
	expect(
		screen.getByRole<HTMLButtonElement>("button", { name: "Start analysis" })
			.disabled,
	).toBe(true);
	fireEvent.change(folder, {
		target: { value: `${earlierDestination.prefix}/` },
	});
	fireEvent.click(screen.getByRole("button", { name: "Start analysis" }));

	await waitFor(() =>
		expect(source.calls).toHaveBeenCalledWith(
			clipsPath,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					settingsVersion: "settings",
					contentRevision: 1,
					destination: earlierDestination,
				}),
			}),
		),
	);
	const prompt = await screen.findByRole("textbox", {
		name: "What should be clipped?",
	});
	expect(source.calls).toHaveBeenCalledWith(
		`${clipsPath}?analysisId=${earlierAnalysisId}&expectedOrganizationId=00000000-0000-4000-8000-000000000001`,
		expect.objectContaining({ signal: expect.any(AbortSignal) }),
	);
	fireEvent.change(prompt, { target: { value: "Find the goals" } });
	fireEvent.click(screen.getByRole("button", { name: "Generate clips" }));
	await waitFor(() =>
		expect(source.calls).toHaveBeenCalledWith(
			`${clipsPath}/${earlierAnalysisId}/clipping-jobs`,
			expect.objectContaining({ method: "POST" }),
		),
	);
	switchContent("00000000-0000-4000-8000-000000000006");
	expect(
		(
			await screen.findByRole<HTMLInputElement>("textbox", {
				name: "Destination folder",
			})
		).value,
	).toBe(originalDestination.prefix);
});

it("keeps generation available when the output catalog cannot load", async () => {
	source.prepared = true;
	source.canPrepareAfterReady = true;
	source.destinationsUnavailable = true;
	renderWorkspace();
	await screen.findByText("Outputs and credentials could not be loaded.");
	fireEvent.change(
		screen.getByRole("textbox", { name: "What should be clipped?" }),
		{
			target: { value: "Find the goals" },
		},
	);
	expect(
		screen.getByRole<HTMLButtonElement>("button", { name: "Generate clips" })
			.disabled,
	).toBe(false);
});

it("requires a new credential selection when switching between S3 outputs", async () => {
	renderWorkspace();
	const output = await screen.findByRole("combobox", {
		name: "Bitmovin output",
	});
	const credential = screen.getByRole<HTMLSelectElement>("combobox", {
		name: "Storage credential",
	});
	expect(credential.value).toBe(originalDestination.credentialId);
	const archive = screen.getByRole<HTMLOptionElement>("option", {
		name: "Archive AWS · archive-clips",
	});
	fireEvent.change(output, { target: { value: archive.value } });
	expect(credential.value).toBe("");
	const folder = screen.getByRole<HTMLInputElement>("textbox", {
		name: "Destination folder",
	});
	expect(folder.value).toBe(originalDestination.prefix);
	const prepare = screen.getByRole<HTMLButtonElement>("button", {
		name: "Start analysis",
	});
	expect(prepare.disabled).toBe(true);
	fireEvent.change(credential, {
		target: { value: anotherAwsDestination.credentialId },
	});
	fireEvent.click(prepare);
	await waitFor(() =>
		expect(source.calls).toHaveBeenCalledWith(
			clipsPath,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					settingsVersion: "settings",
					contentRevision: 1,
					destination: anotherAwsDestination,
				}),
			}),
		),
	);
});

it("retries a failed analysis with its original destination", async () => {
	source.failed = true;
	renderWorkspace();
	const retry = await screen.findByRole("button", { name: "Retry analysis" });
	fireEvent.click(retry);
	await waitFor(() =>
		expect(source.calls).toHaveBeenCalledWith(
			clipsPath,
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					settingsVersion: "settings",
					contentRevision: 1,
					destination: originalDestination,
					retryAnalysisTaskId: newerAnalysisId,
				}),
			}),
		),
	);
});

it("discards the destination draft when the same content gets a replacement source", async () => {
	const { client } = renderWorkspace();
	const folder = await screen.findByRole<HTMLInputElement>("textbox", {
		name: "Destination folder",
	});
	fireEvent.change(folder, { target: { value: "draft-only" } });
	expect(folder.value).toBe("draft-only");
	expect(
		screen.getByRole<HTMLButtonElement>("button", { name: "Start analysis" })
			.disabled,
	).toBe(false);

	source.contentRevision = 2;
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["vod-clips"] });
	});
	await screen.findByText("replacement.mp4");
	const replacementFolder = await screen.findByRole<HTMLInputElement>(
		"textbox",
		{
			name: "Destination folder",
		},
	);
	expect(replacementFolder.value).toBe("");
	const prepare = screen.getByRole<HTMLButtonElement>("button", {
		name: "Start analysis",
	});
	expect(prepare.disabled).toBe(true);
	fireEvent.click(prepare);
	expect(
		source.calls.mock.calls.some(([, init]) => init?.method === "POST"),
	).toBe(false);
});
