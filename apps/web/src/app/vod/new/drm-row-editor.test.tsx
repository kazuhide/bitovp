import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { DEFAULT_WIZARD_STATE } from "./build-plan";
import { blankDrmRow, DrmRowEditor } from "./drm-row-editor";
import { MuxingsSection } from "./muxings-section";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const OWNER_SESSION = {
	mode: "password",
	configured: true,
	authenticated: true,
	loginKind: "password-form",
};

beforeEach(() => {
	apiFetch.mockReset();
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OWNER_SESSION;
		return undefined;
	});
});

/**
 * : direct key entry auto-creates a DRM_CENC credential and
 * assigns it — the plan keeps carrying a REFERENCE, the key never enters
 * wizard state. The validation gate (32 hex) sits in front of the POST.
 */
describe("DrmRowEditor — inline key entry (ledger #120)", () => {
	function renderEditor(onChange = vi.fn()) {
		renderWithQuery(
			<DrmRowEditor
				idBase="drm-0"
				row={{
					kind: "CENC",
					muxingKey: "v720",
					credentialId: "",
					kid: "00112233445566778899aabbccddeeff",
				}}
				drmCredentials={[]}
				onChange={onChange}
				onRemove={vi.fn()}
			/>,
		);
		return onChange;
	}

	it("gates the POST behind the 32-hex rule and shows the reason", async () => {
		renderEditor();
		fireEvent.click(await screen.findByText("Enter key directly…"));
		const input = screen.getByLabelText("Content key (32 hex chars)");
		expect(input).toHaveAttribute("type", "password");
		expect(input).toHaveAttribute("autocomplete", "one-time-code");
		fireEvent.change(input, { target: { value: "not-hex" } });
		expect(screen.getByText(/exactly 32 hex characters/)).toBeInTheDocument();
		expect(
			(screen.getByText("Save key and use it") as HTMLButtonElement).disabled,
		).toBe(true);
		expect(
			apiFetch.mock.calls.some(([url]) => url === "/api/credentials"),
		).toBe(false);
	});

	it("creates the DRM_CENC credential and assigns the returned id", async () => {
		apiFetch.mockImplementation(async (url: string) => {
			if (url === "/api/auth/session") return OWNER_SESSION;
			if (url === "/api/credentials") return { id: "cred-new" };
			return undefined;
		});
		const onChange = renderEditor();
		fireEvent.click(await screen.findByText("Enter key directly…"));
		fireEvent.change(screen.getByLabelText("Content key (32 hex chars)"), {
			target: { value: "00112233445566778899aabbccddeeff" },
		});
		fireEvent.click(screen.getByText("Save key and use it"));
		await waitFor(() =>
			expect(onChange).toHaveBeenCalledWith(
				expect.objectContaining({ credentialId: "cred-new" }),
			),
		);
		const [url, init] = apiFetch.mock.calls.find(
			([requestUrl]) => requestUrl === "/api/credentials",
		) as [string, RequestInit];
		expect(url).toBe("/api/credentials");
		const body = JSON.parse(String(init.body));
		expect(body).toMatchObject({
			provider: "DRM_CENC",
			config: {},
			secret: { key: "00112233445566778899aabbccddeeff" },
		});
	});

	it("the error path renders the alert and NEVER assigns (review-254 120-A1)", async () => {
		apiFetch.mockImplementation(async (url: string) => {
			if (url === "/api/auth/session") return OWNER_SESSION;
			if (url === "/api/credentials") throw new Error("boom from the route");
			return undefined;
		});
		const onChange = renderEditor();
		fireEvent.click(await screen.findByText("Enter key directly…"));
		fireEvent.change(screen.getByLabelText("Content key (32 hex chars)"), {
			target: { value: "00112233445566778899aabbccddeeff" },
		});
		fireEvent.click(screen.getByText("Save key and use it"));
		await screen.findByRole("alert");
		expect(screen.getByRole("alert").textContent).toContain(
			"boom from the route",
		);
		// The security-relevant half: a credentialId that was never created
		// must never be assigned — onCreated lives in onSuccess ONLY, and a
		// refactor to onSettled would break this silently without the pin.
		expect(onChange).not.toHaveBeenCalled();
	});
});

describe("SPEKE authoring", () => {
	it("offers provider references and DRM choices without inline content-key entry", async () => {
		const onChange = vi.fn();
		renderWithQuery(
			<DrmRowEditor
				idBase="speke"
				row={{
					kind: "SPEKE",
					muxingKey: "v360",
					credentialId: "",
					systemIds: ["edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"],
				}}
				drmCredentials={[]}
				onChange={onChange}
				onRemove={vi.fn()}
			/>,
		);
		expect(screen.getByLabelText("SPEKE key provider")).toBeInTheDocument();
		expect(screen.queryByText("Enter key directly…")).not.toBeInTheDocument();
		expect(
			screen.getByText(
				"The endpoint and authentication are stored encrypted. Provide both username and password for Basic authentication.",
			),
		).not.toBeVisible();
		fireEvent.mouseEnter(
			screen.getByRole("button", {
				name: /SPEKE key provider.*more information/,
			}),
		);
		expect(
			screen.getByText(
				"The endpoint and authentication are stored encrypted. Provide both username and password for Basic authentication.",
			),
		).toBeVisible();
		fireEvent.click(screen.getByLabelText("PlayReady"));
		expect(onChange).toHaveBeenCalledWith(
			expect.objectContaining({
				systemIds: [
					"edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
					"9a04f079-9840-4286-ab92-e65be0885f95",
				],
			}),
		);
		fireEvent.click(screen.getByText("Advanced"));
		fireEvent.change(screen.getByLabelText("Content ID"), {
			target: { value: "movie" },
		});
		expect(onChange).toHaveBeenCalledWith(
			expect.objectContaining({ contentId: "movie" }),
		);
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				"/api/auth/session",
				expect.anything(),
			),
		);
	});
});

it.each([
	"CENC",
	"FAIRPLAY",
	"SPEKE",
] as const)("keeps %s resource metadata and access in Advanced", (kind) => {
	const row = blankDrmRow(kind, "v360");
	const onChange = vi.fn();
	renderWithQuery(
		<DrmRowEditor
			idBase="advanced-row"
			row={row}
			drmCredentials={[]}
			onChange={onChange}
			onRemove={vi.fn()}
		/>,
	);
	const name = screen.getByLabelText("DRM resource name");
	const description = screen.getByLabelText("Description");
	const access = screen.getByLabelText("Output access");
	expect(name).not.toBeVisible();
	fireEvent.click(screen.getByText("Advanced"));
	expect(name).toBeVisible();
	expect(access).toHaveValue("");
	fireEvent.change(name, { target: { value: "Protected media" } });
	expect(onChange).toHaveBeenLastCalledWith({
		...row,
		name: "Protected media",
	});
	fireEvent.change(description, { target: { value: "Licensed playback" } });
	expect(onChange).toHaveBeenLastCalledWith({
		...row,
		description: "Licensed playback",
	});
	fireEvent.change(access, { target: { value: "PRIVATE" } });
	expect(onChange).toHaveBeenLastCalledWith({ ...row, acl: "PRIVATE" });
	fireEvent.change(access, { target: { value: "storage-default" } });
	expect(onChange).toHaveBeenLastCalledWith({ ...row, acl: null });
});

it.each([
	"SFTP",
	"AZURE",
	"AKAMAI_NETSTORAGE",
] as const)("hides the DRM output ACL for %s in the VOD packaging form", (kind) => {
	renderWithQuery(
		<MuxingsSection
			credentials={[]}
			onPatch={vi.fn()}
			state={{
				...DEFAULT_WIZARD_STATE,
				output: { ...DEFAULT_WIZARD_STATE.output, kind },
				drm: [blankDrmRow("CENC", "v360")],
			}}
		/>,
	);
	expect(screen.getByLabelText("DRM resource name")).toBeInTheDocument();
	expect(screen.queryByLabelText("Output access")).toBeNull();
});

it.each([
	{ container: "TS", offered: ["AES-128"], absent: ["Widevine", "PlayReady"] },
	{
		container: "FMP4",
		offered: ["Widevine", "PlayReady", "SAMPLE-AES"],
		absent: ["AES-128"],
	},
	{ container: "MP4", offered: ["Widevine", "PlayReady"], absent: ["AES-128"] },
	{
		container: "CMAF",
		offered: [],
		absent: ["AES-128", "Widevine", "PlayReady"],
	},
] as const)("shows only compatible new DRM choices for $container", ({
	container,
	offered,
	absent,
}) => {
	const onPatch = vi.fn();
	renderWithQuery(
		<MuxingsSection
			state={{
				...DEFAULT_WIZARD_STATE,
				videos: [
					{
						height: 360,
						bitrate: 300_000,
						muxing: { kind: container, path: "separate-package" },
					},
				],
				audios: [],
			}}
			credentials={[]}
			onPatch={onPatch}
		/>,
	);
	for (const name of absent)
		expect(screen.queryByText(`+ ${name}`, { selector: "button" })).toBeNull();
	for (const name of offered) {
		fireEvent.click(screen.getByText(`+ ${name}`, { selector: "button" }));
		const method =
			name === "SAMPLE-AES"
				? "SAMPLE_AES"
				: name === "AES-128"
					? "AES_128"
					: undefined;
		const kind = method ? "AES" : name.toUpperCase();
		expect(onPatch).toHaveBeenLastCalledWith({
			drm: [
				expect.objectContaining({
					kind,
					...(method && { method }),
					muxingKey: "v360",
					credentialId: "",
					path: `separate-package/${kind.toLowerCase()}`,
				}),
			],
		});
	}
});

it.each([
	{
		containerKind: "FMP4",
		method: "SAMPLE_AES",
		button: "+ SAMPLE-AES",
		leg: "v",
		acl: "PRIVATE",
	},
	{
		containerKind: "PACKED_AUDIO",
		method: "AES_128",
		button: "+ AES-128",
		leg: "a",
		acl: "PUBLIC_READ",
	},
] as const)("edits $containerKind AES with an existing vault key and destination in Muxings", ({
	containerKind,
	method,
	button,
	leg,
	acl,
}) => {
	const id = "00000000-0000-4000-8000-000000000010";
	const muxingKey = "selected-delivery-leg";
	const stateChanged = vi.fn();
	function Harness() {
		const [state, setState] = useState({
			...DEFAULT_WIZARD_STATE,
			videos:
				leg === "v"
					? [{ height: 360, bitrate: 300000, muxing: { key: muxingKey } }]
					: [],
			audios:
				leg === "a"
					? [
							{
								codec: "AAC" as const,
								bitrate: 96000,
								rate: 48000,
								muxing: { key: muxingKey },
							},
						]
					: [],
		});
		return (
			<MuxingsSection
				state={state}
				credentials={[
					{
						id,
						provider: "DRM_CENC",
						label: "Saved delivery key",
						config: {},
						createdAt: "",
						updatedAt: "",
						hasSecret: true,
					},
				]}
				onPatch={(patch) => {
					stateChanged(patch);
					setState({ ...state, ...patch });
				}}
			/>
		);
	}
	renderWithQuery(<Harness />);
	const container = screen.getByLabelText("Container");
	const select = (field: HTMLElement, value: string) =>
		fireEvent.change(field, { target: { value } });
	select(container, containerKind);
	expect(container).toHaveValue(containerKind);
	fireEvent.click(screen.getByRole("button", { name: button }));
	select(screen.getByLabelText("Content key (vault)"), id);
	select(screen.getByLabelText("Key filename"), "content.key");
	select(
		screen.getByLabelText("Destination path", {
			selector: `#wz-mx-${leg}-0-drm-0-path`,
		}),
		"secure/selected",
	);
	const iv = "01".repeat(16);
	select(screen.getByLabelText("IV (32 hex chars)"), iv);
	select(screen.getByLabelText("Output access"), acl);
	expect(stateChanged).toHaveBeenLastCalledWith({
		drm: [
			expect.objectContaining({
				kind: "AES",
				muxingKey,
				method,
				credentialId: id,
				keyFileUri: "content.key",
				path: "secure/selected",
				iv,
				acl,
			}),
		],
	});
	expect(screen.queryByText("Enter key directly…")).toBeNull();
});

it("binds a saved AES key credential and edits the public key filename", () => {
	const onChange = vi.fn();
	const row = blankDrmRow("AES", "v360");
	const id = "00000000-0000-4000-8000-000000000010";
	renderWithQuery(
		<DrmRowEditor
			idBase="aes"
			row={row}
			onChange={onChange}
			onRemove={vi.fn()}
			drmCredentials={[
				{
					id,
					provider: "DRM_CENC",
					label: "Event key",
					config: {},
					createdAt: "",
					updatedAt: "",
					hasSecret: true,
				},
			]}
		/>,
	);
	fireEvent.change(document.getElementById("aes-cred") as HTMLSelectElement, {
		target: { value: id },
	});
	expect(onChange).toHaveBeenLastCalledWith({ ...row, credentialId: id });
	fireEvent.change(screen.getByLabelText("Key filename"), {
		target: { value: "video.key" },
	});
	expect(onChange).toHaveBeenLastCalledWith({
		...row,
		keyFileUri: "video.key",
	});
});
