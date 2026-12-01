import {
	type CredentialSummaryWire,
	compilePlan,
	encodingPlanSchema,
	validatePlan,
} from "@bitovp/core";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	readWizardDraft,
	restoreVodWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { renderWithQuery } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { blankDrmRow, DrmRowEditor } from "./drm-row-editor";
import { editFile, FILE_OUTPUT_DEFAULT_STATE } from "./file-output";
import { MuxingsSection } from "./muxings-section";
import { StorageLocation } from "./storage-location";
import { LadderSection } from "./wizard-sections";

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

function encryptionMenu(trigger = screen.getByText("Add encryption")) {
	fireEvent.keyDown(trigger, { key: "ArrowDown" });
	return {
		pick: (name: string) =>
			fireEvent.click(screen.getByRole("menuitem", { name })),
	};
}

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
	if (offered.length === 0) {
		expect(screen.queryByText("Add encryption")).toBeNull();
		return;
	}
	encryptionMenu();
	for (const name of absent)
		expect(screen.queryByRole("menuitem", { name })).toBeNull();
	fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
	for (const name of offered) {
		encryptionMenu().pick(name);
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
		button: "SAMPLE-AES",
		leg: "v",
		acl: "PRIVATE",
	},
	{
		containerKind: "PACKED_AUDIO",
		method: "AES_128",
		button: "AES-128",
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
	encryptionMenu().pick(button);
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

it.each([
	"FMP4",
	"MP4",
] as const)("configures a saved ClearKey and output in %s Muxings", (kind) => {
	const id = "00000000-0000-4000-8000-000000000010";
	const outputId = "00000000-0000-4000-8000-000000000011";
	const kid = "02".repeat(16);
	const stateChanged = vi.fn();
	const credentials: CredentialSummaryWire[] = [
		{
			id,
			provider: "DRM_CENC",
			label: "Saved ClearKey",
			config: {},
			createdAt: "",
			updatedAt: "",
			hasSecret: true,
		},
		{
			id: outputId,
			provider: "AWS_S3",
			label: "Saved delivery storage",
			config: {},
			createdAt: "",
			updatedAt: "",
			hasSecret: true,
		},
	];
	function Harness() {
		const [state, setState] = useState({
			...DEFAULT_WIZARD_STATE,
			videos: [{ height: 360, bitrate: 300_000, muxing: { kind } }],
			audios: [],
			manifests: { hls: false, dash: false },
		});
		return (
			<>
				<StorageLocation
					idBase="wz-out"
					alwaysShowCredential
					credentials={credentials}
					selectable={(provider) => provider === "AWS_S3"}
					browsable={false}
					credentialId={state.output.credentialId}
					bucket={state.output.bucket}
					bucketLabel="Bucket"
					path={state.output.basePath}
					pathLabel="Output folder"
					onCredentialChange={(credentialId) =>
						setState({ ...state, output: { ...state.output, credentialId } })
					}
					onChange={({ bucket }) =>
						setState({
							...state,
							output: {
								...state.output,
								bucket: bucket ?? state.output.bucket,
							},
						})
					}
					onBrowse={vi.fn()}
				/>
				<MuxingsSection
					state={state}
					credentials={credentials}
					onPatch={(patch) => {
						stateChanged({ ...state, ...patch });
						setState({ ...state, ...patch });
					}}
				/>
			</>
		);
	}
	renderWithQuery(<Harness />);
	fireEvent.change(
		screen.getByLabelText("Credential", { selector: "#wz-out-cred" }),
		{ target: { value: outputId } },
	);
	fireEvent.change(screen.getByLabelText("Bucket"), {
		target: { value: "fixture-destination" },
	});
	encryptionMenu().pick("ClearKey");
	expect(screen.getByLabelText("Output access")).toHaveValue("PRIVATE");
	fireEvent.change(screen.getByLabelText("Content key (vault)"), {
		target: { value: id },
	});
	fireEvent.change(screen.getByLabelText("kid (32 hex chars)"), {
		target: { value: kid },
	});
	fireEvent.change(
		screen.getByLabelText("Destination path", {
			selector: "#wz-mx-v-0-drm-0-path",
		}),
		{ target: { value: "secure/clearkey" } },
	);
	fireEvent.change(screen.getByLabelText("Output access"), {
		target: { value: "PRIVATE" },
	});
	expect(stateChanged).toHaveBeenLastCalledWith(
		expect.objectContaining({
			output: expect.objectContaining({
				credentialId: outputId,
				bucket: "fixture-destination",
			}),
			drm: [
				expect.objectContaining({
					kind: "CLEARKEY",
					muxingKey: "v360",
					credentialId: id,
					kid,
					path: "secure/clearkey",
					acl: "PRIVATE",
				}),
			],
		}),
	);
	expect(screen.queryByText("Enter key directly…")).toBeNull();
	const outputAccess = screen.getByLabelText("Output access");
	fireEvent.change(outputAccess, { target: { value: "" } });
	expect(stateChanged.mock.lastCall?.[0].drm?.[0]?.acl).toBeUndefined();
	fireEvent.change(outputAccess, { target: { value: "PUBLIC_READ" } });
	expect(stateChanged.mock.lastCall?.[0].drm?.[0]?.acl).toBe("PUBLIC_READ");
});

it.each([
	"PLAYREADY",
	"CENC",
] as const)("edits PlayReady header XML for %s and offers seeds only for standalone PlayReady", (kind) => {
	const seedId = "00000000-0000-4000-8000-000000000080";
	const onChange = vi.fn();
	const row = blankDrmRow(kind, "v360");
	renderWithQuery(
		<DrmRowEditor
			idBase="pr"
			row={row}
			onChange={onChange}
			onRemove={vi.fn()}
			drmCredentials={[
				{
					id: seedId,
					provider: "DRM_PLAYREADY_KEY_SEED",
					label: "Saved PlayReady seed",
					config: {},
					createdAt: "",
					updatedAt: "",
					hasSecret: true,
				},
			]}
		/>,
	);
	if (kind === "PLAYREADY") {
		expect(
			screen.getByRole("option", { name: "Saved PlayReady seed" }),
		).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Content key or seed (vault)"), {
			target: { value: seedId },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			...row,
			credentialId: seedId,
			keySource: "KEY_SEED",
		});
	} else {
		expect(
			screen.queryByRole("option", { name: "Saved PlayReady seed" }),
		).toBeNull();
	}
	const xml = "<Tenant>fixture</Tenant>";
	fireEvent.change(
		screen.getByLabelText("PlayReady WRM header custom attributes (XML)"),
		{ target: { value: xml } },
	);
	expect(onChange).toHaveBeenLastCalledWith({
		...row,
		[kind === "CENC"
			? "playReadyWrmHeaderCustomAttributes"
			: "wrmHeaderCustomAttributes"]: xml,
	});
});

it.each([
	["FMP4", "H264", true],
	["MP4", "H264", true],
	["WEBM", "AV1", true],
	["WEBM", "VP9", false],
	["PROGRESSIVE_WEBM", "AV1", false],
] as const)("offers PlayReady CENC header XML only for supported %s %s output", (kind, codec, supported) => {
	renderWithQuery(
		<MuxingsSection
			state={{
				...DEFAULT_WIZARD_STATE,
				videos: [{ height: 360, bitrate: 300_000, codec, muxing: { kind } }],
				audios: [],
				manifests: { hls: false, dash: false },
				drm: [blankDrmRow("CENC", "v360")],
			}}
			credentials={[]}
			onPatch={vi.fn()}
		/>,
	);
	const input = screen.queryByLabelText(
		"PlayReady WRM header custom attributes (XML)",
	);
	if (supported) expect(input).toBeInTheDocument();
	else expect(input).toBeNull();
});

function fileWithSavedStorage() {
	const outputId = "00000000-0000-4000-8000-000000000010";
	const base = structuredClone(FILE_OUTPUT_DEFAULT_STATE);
	base.name = "Protected file";
	base.inputFiles = base.inputFiles.map((input) => ({
		...input,
		credentialId: outputId,
		bucket: "input-fixtures",
		path: "clip.mp4",
	}));
	base.output = {
		...base.output,
		credentialId: outputId,
		bucket: "delivery-fixtures",
		basePath: "job",
	};
	return base;
}

it.each([
	{ flatFiles: true, path: "", repoint: false },
	{ flatFiles: false, path: "original/review", repoint: false },
	{ flatFiles: true, path: "original/review", repoint: true },
	{ flatFiles: false, path: "original/review", repoint: true },
	{
		flatFiles: false,
		path: "original/review",
		repoint: true,
		existingClear: "prior/opt-in",
	},
])("publishes a clear MP4 only for an explicit destination (file flow: $flatFiles, re-point: $repoint, prior opt-in: $existingClear)", ({
	flatFiles,
	path,
	repoint,
	existingClear,
}) => {
	const id = "00000000-0000-4000-8000-000000000011";
	const kid = "04".repeat(16);
	const initial = fileWithSavedStorage();
	initial.output.publicRead = true;
	initial.videos = initial.videos.map((video) => ({
		...video,
		muxing: { ...video.muxing, path, clearFilePath: existingClear },
	}));
	if (repoint) {
		initial.drm = [
			{
				kind: "CLEARKEY",
				muxingKey: "missing",
				kid,
				credentialId: id,
				path: "encrypted",
				acl: "PRIVATE",
			},
		];
	}
	let edited = initial;
	function Harness() {
		const [state, setState] = useState(initial);
		edited = state;
		return (
			<MuxingsSection
				state={state}
				flatFiles={flatFiles}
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
				onPatch={(patch) => setState((previous) => ({ ...previous, ...patch }))}
			/>
		);
	}
	renderWithQuery(<Harness />);
	const select = (field: HTMLElement, value: string) =>
		fireEvent.change(field, { target: { value } });
	if (repoint) {
		select(screen.getByLabelText("Re-point to output"), "v1080");
		if (existingClear) {
			expect(
				encodingPlanSchema.parse(buildPlan(edited)).muxings[0]?.destination,
			).toEqual({
				outputKey: "origin",
				path: `job/${existingClear}`,
				acl: "PUBLIC_READ",
			});
			select(screen.getByLabelText("Clear file path"), "");
		}
	} else {
		encryptionMenu().pick("ClearKey");
		select(screen.getByLabelText("Content key (vault)"), id);
		select(screen.getByLabelText("kid (32 hex chars)"), kid);
		select(
			screen.getByLabelText("Destination path", {
				selector: "#wz-mx-v-0-drm-0-path",
			}),
			"encrypted",
		);
	}
	const assertProtected = (wizard: WizardState) => {
		const plan = encodingPlanSchema.parse(buildPlan(wizard));
		expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
			[],
		);
		const compiled = compilePlan(plan);
		const mp4 = compiled.find(({ kind }) => kind === "CREATE_MUXING_MP4");
		expect(mp4).toBeDefined();
		expect(plan.muxings[0]).not.toHaveProperty("destination");
		expect(mp4?.refs).not.toHaveProperty("outputId");
		expect(
			compiled.find(({ kind }) => kind === "CREATE_DRM_TYPED"),
		).toMatchObject({
			payload: {
				drmKind: "CLEARKEY",
				outputPath: "job/encrypted",
				acl: "PRIVATE",
			},
		});
	};
	assertProtected(edited);

	const draftKey = `clearkey-clear-output-${flatFiles}`;
	try {
		writeWizardDraft(draftKey, "vod", edited, 4);
		const draft = readWizardDraft(draftKey, "vod");
		if (!draft) throw new Error("Missing ClearKey draft");
		assertProtected(restoreVodWizardDraft(initial, draft));
	} finally {
		localStorage.removeItem(draftKey);
	}
	select(screen.getByLabelText("Clear file path"), "explicit/clear");
	const withClear = encodingPlanSchema.parse(buildPlan(edited));
	expect(withClear.muxings[0]?.destination).toEqual({
		outputKey: "origin",
		path: "job/explicit/clear",
		acl: "PUBLIC_READ",
	});
	expect(withClear.drm[0]?.destination.acl).toBe("PRIVATE");
	select(screen.getByLabelText("Output access"), "");
	expect(
		encodingPlanSchema.parse(buildPlan(edited)).drm[0]?.destination.acl,
	).toBe("PUBLIC_READ");
	select(screen.getByLabelText("Output access"), "PRIVATE");
	select(screen.getByLabelText("Clear file path"), "");
	assertProtected(edited);
});

it.each([
	{ action: "add", kind: "FMP4" },
	{ action: "add", kind: undefined },
	{ action: "repoint", kind: "FMP4" },
	{ action: "repoint", kind: undefined },
] as const)("protects a duplicated fMP4 when attaching ClearKey ($action, $kind)", ({
	action,
	kind,
}) => {
	const credentialId = "00000000-0000-4000-8000-000000000011";
	const kid = "04".repeat(16);
	const initial = fileWithSavedStorage();
	initial.output.publicRead = true;
	initial.videos = [
		{ height: 360, bitrate: 300_000, muxing: kind ? { kind } : undefined },
	];
	initial.audios = [];
	const credential: CredentialSummaryWire = {
		id: credentialId,
		provider: "DRM_CENC",
		label: "Saved delivery key",
		config: {},
		createdAt: "",
		updatedAt: "",
		hasSecret: true,
	};
	if (action === "repoint") {
		initial.drm = [
			{
				kind: "CLEARKEY",
				muxingKey: "missing",
				credentialId,
				kid,
				path: "encrypted/repoint",
				acl: "PRIVATE",
			},
		];
	}
	let edited = initial;
	function Harness() {
		const [state, setState] = useState(initial);
		edited = state;
		const onPatch = (patch: Partial<WizardState>) =>
			setState((previous) => ({ ...previous, ...patch }));
		return state.videos.length === 1 ? (
			<LadderSection
				state={state}
				credentials={[credential]}
				onPatch={onPatch}
			/>
		) : (
			<MuxingsSection
				state={state}
				credentials={[credential]}
				onPatch={onPatch}
			/>
		);
	}
	renderWithQuery(<Harness />);
	fireEvent.click(screen.getByRole("button", { name: /Add video/ }));
	const copy = edited.videos[1]?.muxing;
	if (!copy?.key || !copy.path) throw new Error("Missing allocated duplicate");
	expect(copy.kind).toBe(kind);
	expect(copy.autoPath).toBe(copy.path);
	const key = copy.key;
	const encryptedPath =
		action === "repoint" ? "encrypted/repoint" : `${copy.path}/clearkey`;
	const select = (field: HTMLElement, value: string) =>
		fireEvent.change(field, { target: { value } });
	if (action === "repoint") {
		select(screen.getByLabelText("Re-point to output"), key);
	} else {
		const addClearKey = screen.getAllByText("Add encryption")[1];
		if (!addClearKey) throw new Error("Missing duplicate ClearKey control");
		encryptionMenu(addClearKey).pick("ClearKey");
		select(screen.getByLabelText("Content key (vault)"), credentialId);
		select(screen.getByLabelText("kid (32 hex chars)"), kid);
	}
	const plan = () => encodingPlanSchema.parse(buildPlan(edited));
	const protectedPlan = plan();
	expect(
		validatePlan(protectedPlan).filter(({ level }) => level === "error"),
	).toEqual([]);
	expect(
		protectedPlan.muxings.find((muxing) => muxing.key === key),
	).not.toHaveProperty("destination");
	expect(edited.videos[1]?.muxing?.clearFilePath).toBeNull();
	const compiledMuxing = compilePlan(protectedPlan).find(
		({ step }) => step === `muxing:${key}`,
	);
	expect(compiledMuxing?.kind).toBe("CREATE_MUXING_FMP4");
	expect(compiledMuxing?.refs).not.toHaveProperty("outputId");
	expect(protectedPlan.drm[0]?.destination).toMatchObject({
		path: `job/${encryptedPath}`,
		acl: "PRIVATE",
	});
	expect(
		protectedPlan.muxings.find((muxing) => muxing.key !== key)?.destination
			?.acl,
	).toBe("PUBLIC_READ");

	select(screen.getByLabelText("Clear output path"), "explicit/clear-segments");
	expect(
		plan().muxings.find((muxing) => muxing.key === key)?.destination,
	).toEqual({
		outputKey: "origin",
		path: "job/explicit/clear-segments",
		acl: "PUBLIC_READ",
	});
	select(screen.getByLabelText("Clear output path"), "");
	fireEvent.click(screen.getByRole("button", { name: "Remove encryption" }));
	expect(
		plan().muxings.find((muxing) => muxing.key === key)?.destination?.path,
	).toBe(`job/${copy.path}`);
});

it.each([
	["H264", "SAMPLE_AES", "AES_128", ""],
	["H264", "SAMPLE_AES", "SAMPLE_AES", "delivery/review"],
	["H265", "AES_128", "AES_128", ""],
] as const)("configures a %s file with saved Progressive TS AES (%s default, %s delivery)", (codec, defaultMethod, method, clearPath) => {
	const id = "00000000-0000-4000-8000-000000000011";
	const draftKey = "progressive-ts-aes";
	const base = fileWithSavedStorage();
	const initial = {
		...base,
		...editFile(base, 0, {
			kind: "PROGRESSIVE_TS",
			codec,
			filename: "delivery.ts",
		}),
	};
	initial.videos = initial.videos.map((video) => ({
		...video,
		muxing: { ...video.muxing, path: clearPath },
	}));
	let edited = initial;
	function Harness() {
		const [state, setState] = useState<WizardState>(initial);
		edited = state;
		return (
			<MuxingsSection
				state={state}
				flatFiles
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
				onPatch={(patch) => setState((previous) => ({ ...previous, ...patch }))}
			/>
		);
	}
	renderWithQuery(<Harness />);
	expect(initial.videos[0]?.muxing?.path).toBe(clearPath);
	encryptionMenu().pick("AES encryption");
	const select = (field: HTMLElement, value: string) =>
		fireEvent.change(field, { target: { value } });
	const methodSelect = screen.getByLabelText("AES method");
	expect(methodSelect).toHaveValue(defaultMethod);
	if (codec === "H265") {
		expect(screen.getByRole("option", { name: "SAMPLE-AES" })).toBeDisabled();
	}
	select(methodSelect, method);
	expect(screen.queryByText("Enter key directly…")).toBeNull();
	expect(screen.queryByLabelText("IV (32 hex chars)")).toBeNull();
	select(screen.getByLabelText("Content key (vault)"), id);
	select(screen.getByLabelText("Key filename"), "delivery.key");
	select(
		screen.getByLabelText("Destination path", {
			selector: "#wz-mx-v-0-drm-0-path",
		}),
		"protected/files",
	);
	select(screen.getByLabelText("Output access"), "PRIVATE");
	try {
		writeWizardDraft(draftKey, "vod", edited, 4);
		const draft = readWizardDraft(draftKey, "vod");
		if (!draft) throw new Error("Missing Progressive TS AES draft");
		const restored = restoreVodWizardDraft(initial, draft);
		const plan = encodingPlanSchema.parse(buildPlan(restored));
		expect(validatePlan(plan).filter(({ level }) => level === "error")).toEqual(
			[],
		);
		expect(plan.manifests).toEqual([]);
		expect(plan.muxings).toEqual([
			expect.objectContaining({
				kind: "PROGRESSIVE_TS",
				filename: "delivery.ts",
			}),
		]);
		expect(plan.muxings[0]).not.toHaveProperty("destination");
		expect(plan.drm).toEqual([
			expect.objectContaining({
				kind: "AES",
				method,
				keyFileUri: "delivery.key",
				credentialId: id,
				destination: {
					outputKey: plan.outputs[0]?.key,
					path: "job/protected/files",
					acl: "PRIVATE",
				},
			}),
		]);
		expect(
			compilePlan(plan).find(({ kind }) => kind === "CREATE_DRM_TYPED"),
		).toMatchObject({
			payload: {
				muxingKind: "PROGRESSIVE_TS",
				method,
				keyFileUri: "delivery.key",
			},
		});
	} finally {
		localStorage.removeItem(draftKey);
	}
	fireEvent.click(screen.getByRole("button", { name: "Remove encryption" }));
	expect(edited.videos[0]?.muxing?.path).toBe(clearPath);
	expect(edited.drm).toEqual([]);
});
