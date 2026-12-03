// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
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
const source = vi.hoisted(() => ({ prepared: false }));
vi.mock("@/lib/auth/use-session", () => ({
	useSession: () => ({
		data: { configured: true, authenticated: true, mode: "password" },
	}),
}));
vi.mock("@/lib/api", () => ({
	apiFetch: async (path: string) =>
		path.startsWith("/api/library/edits")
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
					contentRevision: 1,
					sourceName: "game.mp4",
					outputPath: "clips",
					canPrepare: !source.prepared,
					canGenerate: source.prepared,
					currentAnalysisId: source.prepared ? "prepared" : null,
					receipts: source.prepared
						? [
								{
									id: "prepared",
									kind: "ANALYSIS",
									state: "READY",
									createdAt: "2026-12-03T00:00:00Z",
									analysisTaskId: null,
									renders: [],
								},
							]
						: [],
				},
}));

beforeEach(() => {
	source.prepared = false;
});

function renderWorkspace() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<VodClipWorkspace contentId="00000000-0000-4000-8000-000000000002" />
		</QueryClientProvider>,
	);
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
});
