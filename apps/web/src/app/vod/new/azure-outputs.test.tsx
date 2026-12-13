import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import {
	azureCredentials,
	azurePlan,
	presetId,
	updatedAt,
} from "@/test/vod-azure-outputs";
import { VodWizard } from "./wizard";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

beforeEach(() => {
	vi.clearAllMocks();
});

it.each([
	"qc",
	"delivery",
] as const)("allows a %s path on distinct Azure accounts through the real preset preview", async (mode) => {
	const plan = azurePlan(mode);
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/credentials") return azureCredentials("sdaccount");
		if (url === `/api/presets/${presetId}`)
			return { name: "Azure", body: plan, updatedAt };
		if (init?.method === "POST") return { id: presetId };
		return [];
	});
	renderWithQuery(<VodWizard userPresetId={presetId} />);
	fireEvent.change(
		await screen.findByRole("textbox", { name: /Preset name/ }),
		{ target: { value: "Azure" } },
	);
	const save = screen.getByRole("button", { name: "Save as preset" });
	await waitFor(() => expect(save).toBeEnabled());
	fireEvent.click(save);
	const post = () =>
		apiFetch.mock.calls.find(
			([url, init]) => url === "/api/presets" && init?.method === "POST",
		);
	await waitFor(() => expect(post()).toBeDefined());
	expect(JSON.parse(post()?.[1].body).plan.outputs).toMatchObject([
		{ expectedAccountName: "hdaccount" },
		{ expectedAccountName: "sdaccount" },
	]);
});

it.each([
	"hdaccount",
	"sdaccount",
])("reopens the original Azure pins and permits an edit only while the credential still points to %s", async (sdAccount) => {
	const plan = azurePlan("qc");
	for (const [index, output] of plan.outputs.entries())
		if (output.kind === "AZURE")
			output.expectedAccountName = index === 0 ? "hdaccount" : "sdaccount";
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/credentials") return azureCredentials(sdAccount);
		if (init?.method === "PATCH") return { id: presetId };
		if (url === `/api/presets/${presetId}`)
			return { name: "Azure", body: plan, updatedAt };
		return [];
	});
	renderWithQuery(<VodWizard editPresetId={presetId} />);
	await screen.findByRole("textbox", { name: /Preset name/ });
	const update = screen.getByRole("button", { name: /Update template/i });
	const patch = () =>
		apiFetch.mock.calls.find(([, init]) => init?.method === "PATCH");
	if (sdAccount === "hdaccount") {
		expect(update).toBeDisabled();
		fireEvent.click(update);
		expect(patch()).toBeUndefined();
		return;
	}
	await waitFor(() => expect(update).toBeEnabled());
	fireEvent.click(update);
	await waitFor(() => expect(patch()).toBeDefined());
	expect(JSON.parse(patch()?.[1].body)).toMatchObject({
		plan: { outputs: plan.outputs },
		expectedUpdatedAt: updatedAt,
	});
});
