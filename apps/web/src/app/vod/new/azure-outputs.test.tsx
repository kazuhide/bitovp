import { encodingPlanSchema } from "@bitovp/core";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { createSubmissionClient } from "@/lib/creation-submission";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	canonicalCreateRequestJson,
} from "@/lib/creation-submission-contract";
import { sha256 } from "@/lib/creation-submission-digest";
import { bindAzureOutputAccounts } from "@/lib/vod-azure-outputs";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import {
	accountId,
	azureCredentials,
	azurePlan,
	hdCredential,
	presetId,
	sdCredential,
	singleAzurePlan,
	updatedAt,
} from "@/test/vod-azure-outputs";
import {
	applyMirrorCredentialSelection,
	buildPlan,
	DEFAULT_WIZARD_STATE,
	tryImportPresetIntoWizard,
} from "./build-plan";
import { CopyVodJob } from "./copy-job";
import { withOutputCredential } from "./stream-model";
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
	sessionStorage.clear();
	localStorage.clear();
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

function mirrorPlan() {
	return buildPlan({
		...DEFAULT_WIZARD_STATE,
		name: "editor",
		accountId,
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				credentialId: "55555555-5555-4555-8555-555555555555",
				bucket: "sources",
				path: "input.mp4",
				name: "S3 Input",
			},
		],
		output: {
			kind: "AZURE",
			credentialId: hdCredential,
			bucket: "media",
			basePath: "delivery/editor",
			name: "Primary",
			publicRead: false,
		},
		additionalOutputs: [
			{
				kind: "AZURE",
				credentialId: sdCredential,
				bucket: "media",
				name: "Secondary",
			},
		],
	});
}

function wizardApi(body: unknown, sdAccount = "sdaccount") {
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url === `/api/encoding-jobs/${presetId}`) return { plan: body };
		if (url === "/api/credentials") return azureCredentials(sdAccount);
		if (
			url === "/api/encoding-jobs" ||
			init?.method === "PATCH" ||
			init?.method === "POST"
		)
			return { id: presetId };
		if (url === `/api/presets/${presetId}`)
			return { name: "Azure", body, updatedAt };
		return [];
	});
}

async function review() {
	const nav = await screen.findByRole("navigation", { name: /wizard steps/i });
	fireEvent.click(within(nav).getByRole("button", { name: /review/i }));
}

it.each([
	["form", "Start"],
	["form", "Update"],
	["JSON", "Start"],
	["JSON", "Update"],
] as const)("submits exactly the previewed Azure accounts for %s %s even if the browser cache is stale", async (mode, action) => {
	const form = mode === "form";
	const edit = action === "Update";
	// Omitting a default in expert mode must survive submission.
	const source = form ? mirrorPlan() : azurePlan("delivery");
	if (!form && source.outputs[0])
		Reflect.deleteProperty(source.outputs[0], "name");
	wizardApi(source);
	renderWithQuery(
		edit ? (
			<VodWizard editPresetId={presetId} />
		) : (
			<VodWizard userPresetId={presetId} />
		),
	);
	if (form) await review();
	const button = await screen.findByRole("button", {
		name: edit ? /Update template/i : /Start encoding/i,
	});
	await waitFor(() => expect(button).toBeEnabled());
	fireEvent.click(button);
	const sent = () =>
		apiFetch.mock.calls.find(([url, init]) =>
			edit
				? init?.method === "PATCH"
				: url === "/api/encoding-jobs" && init?.method === "POST",
		);
	await waitFor(() => expect(sent()).toBeDefined());
	const payload = JSON.parse(sent()?.[1].body);
	const outputs = source.outputs.map((output, i) => ({
		...output,
		expectedAccountName: i === 0 ? "hdaccount" : "sdaccount",
	}));
	expect(payload).toEqual({
		plan: { ...source, outputs },
		...(edit && { expectedUpdatedAt: updatedAt }),
	});
	// A third distinct storage account would still pass the collision check.
	// Its different binding must reject this exact wire request.
	const rotated = new Map([
		[hdCredential, "hdaccount"],
		[sdCredential, "thirdaccount"],
	]);
	expect(
		bindAzureOutputAccounts(encodingPlanSchema.parse(payload.plan), rotated),
	).toBeNull();
});

it.each([
	"legacy",
	"rotated",
])("checks a copied job against the current Azure accounts (%s)", async (mode) => {
	const plan = azurePlan("qc");
	if (mode === "rotated") {
		const target = plan.outputs[1];
		if (target?.kind !== "AZURE") throw new Error("Expected Azure");
		target.expectedAccountName = "original";
	}
	wizardApi(plan);
	renderWithQuery(<CopyVodJob source={presetId} />);
	const start = await screen.findByRole("button", { name: /Start encoding/i });
	const sent = () =>
		apiFetch.mock.calls.find(
			([url, init]) => url === "/api/encoding-jobs" && init?.method === "POST",
		);
	if (mode === "rotated") {
		await screen.findByText(/Choose an available Azure credential/i);
		expect(start).toBeDisabled();
		fireEvent.click(start);
		expect(sent()).toBeUndefined();
		return;
	}
	await waitFor(() => expect(start).toBeEnabled());
	fireEvent.click(start);
	await waitFor(() => expect(sent()).toBeDefined());
	expect(JSON.parse(sent()?.[1].body).plan.outputs).toMatchObject([
		{ expectedAccountName: "hdaccount" },
		{ expectedAccountName: "sdaccount" },
	]);
	expect(plan).toEqual(azurePlan("qc"));
});

it("refuses to retarget a reviewed imported plan on a credential cache refresh", async () => {
	wizardApi(azurePlan("delivery"));
	const { client } = renderWithQuery(<VodWizard editPresetId={presetId} />);
	const update = await screen.findByRole("button", {
		name: /Update template/i,
	});
	await waitFor(() => expect(update).toBeEnabled());
	client.setQueryData(["credentials"], azureCredentials("thirdaccount"));
	await waitFor(() => expect(update).toBeDisabled());
	fireEvent.click(update);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(
		false,
	);
});

it("saves and reopens pinned Azure primary and mirror outputs for form editing, including after rotation", async () => {
	wizardApi(mirrorPlan());
	const first = renderWithQuery(<VodWizard userPresetId={presetId} />);
	await review();
	fireEvent.click(
		screen.getByText("Validate, save & compare", { selector: "summary" }),
	);
	fireEvent.change(
		await screen.findByRole("textbox", { name: /Preset name/i }),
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
	const saved = JSON.parse(post()?.[1].body).plan;
	expect(saved.outputs).toMatchObject([
		{ expectedAccountName: "hdaccount" },
		{ expectedAccountName: "sdaccount" },
	]);
	first.unmount();
	wizardApi(saved);
	const edit = renderWithQuery(<VodWizard editPresetId={presetId} />);
	const name = await screen.findByRole("textbox", { name: /Job name/i });
	fireEvent.change(name, { target: { value: "edited" } });
	await review();
	const update = screen.getByRole("button", { name: /Update template/i });
	await waitFor(() => expect(update).toBeEnabled());
	fireEvent.click(update);
	const patch = () =>
		apiFetch.mock.calls.find(([, init]) => init?.method === "PATCH");
	await waitFor(() => expect(patch()).toBeDefined());
	expect(JSON.parse(patch()?.[1].body).plan).toMatchObject({
		name: "edited",
		outputs: saved.outputs,
		deliveryMirrors: saved.deliveryMirrors,
	});
	edit.unmount();
	wizardApi(saved, "thirdaccount");
	renderWithQuery(<VodWizard editPresetId={presetId} />);
	await review();
	expect(
		screen.getByRole("button", { name: /Update template/i }),
	).toBeDisabled();
});

it("checks the original receipt for a pre-upgrade unpinned Start without another paid POST", async () => {
	const plan = azurePlan("delivery");
	const request = { plan };
	let key: string | null = null;
	const client = createSubmissionClient(
		["org", "user", "vod", `wizard:user:${presetId}:${updatedAt}`],
		{
			storage: sessionStorage,
			send: async (_, init) => {
				key = new Headers(init.headers).get("Idempotency-Key");
				throw new Error("response lost");
			},
		},
	);
	await expect(client.submit(request)).rejects.toThrow("response lost");
	wizardApi(plan);
	renderWithQuery(<VodWizard userPresetId={presetId} />);
	const start = await screen.findByRole("button", { name: /Start encoding/i });
	await waitFor(() => expect(start).toBeEnabled());
	fireEvent.click(start);
	const jobs = () =>
		apiFetch.mock.calls.filter(([url]) => url === "/api/encoding-jobs");
	await waitFor(() => expect(jobs()).toHaveLength(1));
	expect(jobs()[0]?.[1]).toMatchObject({
		method: "GET",
		headers: {
			"Idempotency-Key": key,
			[CREATE_REQUEST_DIGEST_HEADER]: await sha256(
				canonicalCreateRequestJson(request),
			),
		},
	});
});

it("retains the old verbatim Start identity for an unchanged pinned plan that now opens in the form", async () => {
	const plan = encodingPlanSchema.parse(mirrorPlan());
	for (const [i, output] of plan.outputs.entries())
		if (output.kind === "AZURE")
			output.expectedAccountName = i ? "sdaccount" : "hdaccount";
	const source = JSON.parse(JSON.stringify(plan));
	delete source.inputs[0].name;
	wizardApi(source);
	renderWithQuery(<VodWizard userPresetId={presetId} />);
	await review();
	const start = await screen.findByRole("button", { name: /Start encoding/i });
	await waitFor(() => expect(start).toBeEnabled());
	fireEvent.click(start);
	const jobs = () =>
		apiFetch.mock.calls.filter(([url]) => url === "/api/encoding-jobs");
	await waitFor(() => expect(jobs()).toHaveLength(1));
	expect(JSON.parse(jobs()[0]?.[1].body)).toEqual({ plan: source });
});

it("keeps each account pin until the selected credential changes", () => {
	const plan = encodingPlanSchema.parse(mirrorPlan());
	for (const [i, output] of plan.outputs.entries())
		if (output.kind === "AZURE")
			output.expectedAccountName = i ? "sdaccount" : "hdaccount";
	const mapped = tryImportPresetIntoWizard(plan);
	if (!mapped.ok) throw new Error(mapped.reasonKey);
	const { output, additionalOutputs } = mapped.state;
	expect(
		withOutputCredential(output, "AZURE", hdCredential).expectedAccountName,
	).toBe("hdaccount");
	expect(
		withOutputCredential(output, "AZURE", sdCredential).expectedAccountName,
	).toBeUndefined();
	expect(
		applyMirrorCredentialSelection(
			additionalOutputs,
			0,
			sdCredential,
			"AZURE",
		)?.[0]?.expectedAccountName,
	).toBe("sdaccount");
	expect(
		applyMirrorCredentialSelection(
			additionalOutputs,
			0,
			hdCredential,
			"AZURE",
		)?.[0]?.expectedAccountName,
	).toBeUndefined();
});

it("leaves legacy unpinned independent containers unchanged", async () => {
	const source = azurePlan("delivery");
	const mirror = source.outputs[1];
	if (mirror?.kind !== "AZURE") throw new Error("Expected Azure");
	mirror.container = "other";
	wizardApi(source);
	renderWithQuery(<VodWizard userPresetId={presetId} />);
	const start = await screen.findByRole("button", { name: /Start encoding/i });
	await waitFor(() => expect(start).toBeEnabled());
	fireEvent.click(start);
	const jobs = () =>
		apiFetch.mock.calls.filter(([url]) => url === "/api/encoding-jobs");
	await waitFor(() => expect(jobs()).toHaveLength(1));
	expect(JSON.parse(jobs()[0]?.[1].body)).toEqual({ plan: source });
});

it.each([
	"input",
	"output",
	"collision",
] as const)("lets a copied job recover from an Azure %s conflict only after an explicit credential correction", async (scenario) => {
	const source =
		scenario === "collision"
			? azurePlan("delivery")
			: singleAzurePlan(scenario);
	const replacement = "77777777-7777-4777-8777-777777777777";
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url === `/api/encoding-jobs/${presetId}`) return { plan: source };
		if (url === "/api/credentials")
			return [
				...azureCredentials("hdaccount"),
				{
					id: replacement,
					label: "Corrected",
					provider: "AZURE_BLOB",
					config: { accountName: "sdaccount" },
				},
			];
		if (init?.method === "POST") return { id: presetId };
		return [];
	});
	renderWithQuery(<CopyVodJob source={presetId} />);
	const picker = await screen.findByLabelText(
		`Replacement credential for ${sdCredential}`,
	);
	await within(picker).findByRole("option", { name: /Corrected/ });
	const start = screen.getByRole("button", { name: /Start encoding/i });
	expect(start).toBeDisabled();
	const post = () =>
		apiFetch.mock.calls.find(
			([url, init]) => url === "/api/encoding-jobs" && init?.method === "POST",
		);
	fireEvent.click(start);
	expect(post()).toBeUndefined();
	fireEvent.change(picker, { target: { value: replacement } });
	await waitFor(() => expect(start).toBeEnabled());
	fireEvent.click(start);
	await waitFor(() => expect(post()).toBeDefined());
	const { plan } = JSON.parse(post()?.[1].body);
	expect(scenario === "input" ? plan.inputs : plan.outputs).toContainEqual(
		expect.objectContaining({
			credentialId: replacement,
			expectedAccountName: "sdaccount",
		}),
	);
});
