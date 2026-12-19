import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { buildLiveChannelPlan } from "./build-live-plan";
import { newLiveState, PRESET_PROVIDER } from "./live-presets";
import { LiveWizard } from "./live-wizard";

const apiFetch = vi.fn();
const push = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace: vi.fn() }),
	useSearchParams: () => new URLSearchParams(),
}));
const accountId = "00000000-0000-4000-8000-000000000001";
const credentialId = "00000000-0000-4000-8000-000000000002";
const channelId = "00000000-0000-4000-8000-000000000003";
beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	sessionStorage.clear();
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/credentials")
			return [
				...new Set(Object.values(PRESET_PROVIDER)),
				"AKAMAI_OBJECT_STORAGE",
				"OCI_OBJECT_STORAGE",
			].map((provider, index) => ({
				id:
					index === 0
						? credentialId
						: `00000000-0000-4000-8000-00000000001${index}`,
				label: `Configured ${provider}`,
				provider,
			}));
		if (url === "/api/bitmovin-accounts")
			return [{ id: accountId, label: "Account" }];
		if (url === `/api/live-channels/${channelId}`) {
			const state = newLiveState("mediapackage-v1", "live/test");
			state.output.credentialId = credentialId;
			state.output.bucket = "example";
			state.accountId = accountId;
			return { name: state.name, plan: buildLiveChannelPlan(state) };
		}
		return [];
	});
});
function change(id: string, value: string) {
	const target = document.getElementById(id);
	if (!target) throw new Error(id);
	fireEvent.change(target, { target: { value } });
}
function step(name: string) {
	fireEvent.click(screen.getByRole("button", { name }));
}
function noSubmission() {
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
}
it("offers thirteen routes with help, preserving edits when switching", async () => {
	renderWithQuery(<LiveWizard />);
	const picker = screen.getByRole("combobox", { name: "Delivery preset" });
	expect(within(picker).getAllByRole("option")).toHaveLength(13);
	expect(within(picker).getAllByRole("group")).toHaveLength(3);
	change("lw-preset", "mediapackage-v1");
	expect(push).toHaveBeenCalledWith("/live/new?preset=mediapackage-v1");
	change("lw-name", "Keep edits");
	change("lw-preset", "moq");
	const dialog = await screen.findByRole("dialog");
	expect(within(dialog).getByRole("link")).toHaveAttribute(
		"href",
		"/live/new?preset=moq",
	);
	expect(within(dialog).getByRole("link")).toHaveAttribute("target", "_blank");
	expect(push).toHaveBeenCalledTimes(1);
	expect(document.getElementById("lw-name")).toHaveValue("Keep edits");
	noSubmission();
});

it.each([
	"mediapackage-v1",
	"cmaf-abr",
	"cmaf-abr-30fps",
	"msl5",
	"moq",
] as const)("lists only compatible %s credentials and exposes active output settings", async (preset) => {
	renderWithQuery(
		<LiveWizard initialPreset={preset} initialRelayPrefix="live/test" />,
	);
	await screen.findByRole("option", { name: "Account" });
	change("lw-account", accountId);
	step("4. Output");
	const credential = screen.getByRole("combobox", { name: "Credential" });
	const option = await within(credential).findByRole<HTMLOptionElement>(
		"option",
		{ name: new RegExp(`Configured ${PRESET_PROVIDER[preset]}`) },
	);
	expect(within(credential).getAllByRole("option")).toHaveLength(
		preset === "mediapackage-v1" ? 4 : 2,
	);
	change("lw-out-cred", option.value);
	if (preset === "mediapackage-v1") {
		for (const provider of ["AKAMAI_OBJECT_STORAGE", "OCI_OBJECT_STORAGE"]) {
			const pick = within(credential).getByRole<HTMLOptionElement>("option", {
				name: new RegExp(provider),
			});
			change("lw-out-cred", pick.value);
			expect(credential).toHaveValue(pick.value);
		}
		change("lw-out-bucket", "sample-media");
		change("lw-out-base", "events/news");
		expect(document.getElementById("lw-out-acl")).toBeNull();
		step("8. Review");
		const json = JSON.parse(
			screen.getByTestId("live-plan-json").textContent || "null",
		);
		expect(json.muxings[0].destination.path).toBe("events/news/");
		expect(json.liveManifests[0].destination.path).toBe("events/news");
	}
	if (preset === "cmaf-abr" || preset === "cmaf-abr-30fps")
		expect(document.getElementById("lw-out-base")).toBeNull();
	if (preset === "msl5")
		expect(document.getElementById("lw-msl-version")).toHaveValue("MSL5");
	if (preset === "moq")
		expect(document.getElementById("lw-moq-draft")).toHaveValue("DRAFT_16");
	noSubmission();
});

it("blocks reuse of a copied v1 prefix until the operator selects a fresh one", async () => {
	renderWithQuery(<LiveWizard duplicateFrom={channelId} />);
	await screen.findByDisplayValue("MediaPackage v1");
	expect(document.getElementById("lw-preset")).toBeNull();
	step("4. Output");
	await waitFor(() =>
		expect(document.getElementById("lw-out-base")).toHaveAttribute(
			"aria-invalid",
			"true",
		),
	);
	step("8. Review");
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeDisabled();
	step("4. Output");
	step("Generate");
	expect(document.getElementById("lw-out-base")).not.toHaveValue("live/test");
	step("8. Review");
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeEnabled();
	noSubmission();
});

it("allows a copied public v1 source to move to a new private folder", async () => {
	const original = apiFetch.getMockImplementation();
	apiFetch.mockImplementation(async (url: string) => {
		if (url !== `/api/live-channels/${channelId}`) return original?.(url);
		const state = newLiveState("mediapackage-v1", "events/video/720p");
		state.accountId = accountId;
		state.output.credentialId = credentialId;
		state.output.bucket = "example";
		state.output.publicRead = true;
		if (!state.videos[0]?.muxing) throw new Error("Missing video");
		state.videos[0].muxing.path = state.output.basePath;
		return { name: state.name, plan: buildLiveChannelPlan(state) };
	});
	renderWithQuery(<LiveWizard duplicateFrom={channelId} />);
	await screen.findByDisplayValue("MediaPackage v1");
	step("4. Output");
	expect(document.getElementById("lw-out-base")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	step("Generate");
	step("Request private access (default)");
	step("8. Review");
	const plan = JSON.parse(
		screen.getByTestId("live-plan-json").textContent || "null",
	);
	expect(plan.muxings[0].destination.acl).toBe("PRIVATE");
	expect(plan.liveManifests[0].destination.acl).toBe("PRIVATE");
	expect(plan.liveManifests[0].destination.path).not.toBe("events/video/720p");
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeEnabled();
	noSubmission();
});

it("links missing setup fields back to their controls in Japanese", async () => {
	renderWithQuery(<LiveWizard initialPreset="moq" />, "ja");
	step("8. 確認");
	expect(screen.getByText("未入力・要確認")).toBeVisible();
	step("ストリームキー");
	await waitFor(() =>
		expect(document.getElementById("lw-streamkey")).toHaveFocus(),
	);
	noSubmission();
});

it("blocks a 257-segment v1 playlist and supports correcting it in the form", async () => {
	renderWithQuery(
		<LiveWizard
			initialPreset="mediapackage-v1"
			initialRelayPrefix="live/test"
		/>,
	);
	await screen.findByRole("option", { name: "Account" });
	change("lw-account", accountId);
	step("4. Output");
	await screen.findByRole("option", { name: /Configured GENERIC_S3/ });
	change("lw-out-cred", credentialId);
	change("lw-out-bucket", "media-demo");
	step("7. Manifests");
	expect(document.getElementById("lw-hls-timeshift")).toHaveValue(60);
	expect(document.getElementById("lw-hls-captions")).toBeInstanceOf(
		HTMLSelectElement,
	);
	change("lw-hls-timeshift", "1542");
	expect(screen.getByRole("alert")).toHaveTextContent("256 TS segments");
	step("8. Review");
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeDisabled();
	step("7. Manifests");
	change("lw-hls-timeshift", "1536");
	change("lw-HLS-destination-path", "live/other");
	change("lw-HLS-destination-path", "live/test");
	change("lw-HLS-destination-access", "PRIVATE");
	step("8. Review");
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeEnabled();
	noSubmission();
});
