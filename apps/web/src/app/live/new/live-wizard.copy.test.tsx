import { readFileSync } from "node:fs";
import { join } from "node:path";
import { liveChannelPlanSchema, validateLiveChannel } from "@bitovp/core";
import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { SESSION_QUERY_KEY } from "@/lib/auth/use-session";
import { createSubmissionClient } from "@/lib/creation-submission";
import {
	CREATE_SESSION_HEADER,
	canonicalCreateRequestJson,
} from "@/lib/creation-submission-contract";
import { sha256 } from "@/lib/creation-submission-digest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "./build-live-plan";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import { LiveWizard } from "./live-wizard";

const { apiFetch, push, rtmpInputs } = vi.hoisted(() => ({
	rtmpInputs: vi.fn(),
	apiFetch: vi.fn(),
	push: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) =>
		String(args[0]).startsWith("/api/live/rtmp-inputs?")
			? rtmpInputs()
			: apiFetch(...args),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace: vi.fn() }),
	useSearchParams: () => new URLSearchParams(),
}));
beforeEach(() => {
	vi.clearAllMocks();
	sessionStorage.clear();
	rtmpInputs.mockResolvedValue({
		items: [{ id: "00000000-0000-4000-8000-000000000001" }],
		totalCount: 1,
	});
});

it("shows the existing refusal when source conversion cannot rebuild an unresolved output", async () => {
	const id = "9f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
	const raw = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	raw.muxings[0].destination.outputKey = "missing-output";
	expect(liveChannelPlanSchema.safeParse(raw).success).toBe(true);
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/live-channels/${id}` ? { name: raw.name, plan: raw } : [],
	);
	renderWithQuery(<LiveWizard duplicateFrom={id} />);
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(screen.queryByRole("textbox", { name: /channel name/i })).toBeNull();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it.each([
	"OPUS",
	"AV1",
	"H264",
] as const)("shows the existing refusal for a schema-valid unrepresented %s duplicate", async (codec) => {
	const id = "9f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
	const raw = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	raw.renditions = [
		{
			key: "unsupported",
			codec,
			ingestKey: codec === "OPUS" ? "audio" : "video",
			...(codec === "H264"
				? { height: 720, bitrate: null }
				: {
						bitrate: 128000,
						...(codec === "OPUS" ? { rate: 48000 } : { height: 720 }),
					}),
		},
	];
	raw.muxings = [
		{
			key: "unsupported",
			kind: "FMP4",
			streamKey: "unsupported",
			destination: { outputKey: "origin", path: "unsupported" },
		},
	];
	expect(liveChannelPlanSchema.safeParse(raw).success).toBe(true);
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/live-channels/${id}` ? { name: raw.name, plan: raw } : [],
	);
	renderWithQuery(<LiveWizard duplicateFrom={id} />);
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(screen.queryByRole("textbox", { name: /channel name/i })).toBeNull();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it.each([
	"",
	"invalid",
])("fails closed for malformed source %j", async (source) => {
	apiFetch.mockResolvedValue([]);
	renderWithQuery(<LiveWizard duplicateFrom={source} />);
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(screen.queryByRole("textbox", { name: /channel name/i })).toBeNull();
	expect(
		apiFetch.mock.calls.some(([url]) => url.startsWith("/api/live-channels/")),
	).toBe(false);
});

it("loads a channel into editable fields without creation and keeps edits on cache refresh", async () => {
	const id = "9f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
	const plan = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/live-channels/${id}` ? { name: plan.name, plan } : [],
	);
	const view = renderWithQuery(<LiveWizard duplicateFrom={id} />);
	const name = await screen.findByRole("textbox", { name: /channel name/i });
	expect(name).toHaveValue(plan.name);
	fireEvent.change(name, { target: { value: "Edited live copy" } });
	await act(async () => {
		view.client.setQueryData(["live-channel-duplicate", id], {
			name: "Changed source",
			plan: { ...plan, name: "Changed source" },
		});
	});
	expect(name).toHaveValue("Edited live copy");
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

const sourceChannelId = "70c37149-8ccc-4b3d-bc64-0fa06e49e82b";
const newChannelId = "fb801929-e7a4-450d-876e-69bf643eaaa0";
const credentialId = "eee3c000-00e3-4aaa-8aaa-000000000aaa";
const alternateCredentialId = "7edb13e9-c2d2-48c5-b73b-d28d2573c299";
const fixtureAccountId = "5a6ad9b8-2cae-4485-a0b3-99130b771be5";
const otherAccountId = "63263825-c16f-48a6-89d3-a896d6d77331";
const relayFolder =
	"InterBEE 2026 / Akamai Osaka / OBS RTMP → Cloudflare MoQ/fixture-run";

function rtmpCopyPlan() {
	const plan = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	plan.bitmovin.accountId = fixtureAccountId;
	return plan;
}

function moqCopyPlan(kind: "FMP4" | "CMAF") {
	const plan = rtmpCopyPlan();
	plan.name = "RTMP to MoQ";
	plan.bitmovin = {
		accountId: fixtureAccountId,
		cloudRegion: "AKAMAI_JP_OSA",
		encoderVersion: "2.294.0",
		labels: ["moq-example"],
	};
	plan.liveInput = {
		key: "contribution",
		kind: "REDUNDANT_RTMP",
		name: "Primary RTMP input",
		ingestPoints: [{ applicationName: "live", streamKey: "ExampleStream" }],
	};
	plan.outputs = [
		{
			key: "relay",
			kind: "MOQ",
			name: "Sample MoQ relay",
			credentialId,
			draftVersion: "DRAFT_16",
			trackNamespace: ["sample-broadcast"],
		},
	];
	plan.renditions = [
		{
			...plan.renditions[1],
			bitrate: 2_500_000,
			rate: 30,
			presetConfiguration: "LIVE_LOW_LATENCY",
			minGop: 30,
			maxGop: 30,
			rcLookahead: 1,
			bframes: 0,
			openGop: false,
			sceneCutThreshold: 0,
		},
		plan.renditions[3],
	];
	plan.muxings = [
		{
			...plan.muxings[1],
			kind,
			segmentLength: kind === "CMAF" ? 0.5 : 1,
			...(kind === "CMAF" ? { framesPerCmafChunk: 3 } : {}),
			destination: { outputKey: "relay", path: `${relayFolder}/video/720p` },
		},
		{
			...plan.muxings[3],
			kind,
			segmentLength: kind === "CMAF" ? 0.5 : 1,
			destination: { outputKey: "relay", path: `${relayFolder}/audio/128000` },
		},
	];
	plan.liveManifests = [];
	plan.start = {
		encodingOption: "CUSTOM",
		streamKey: "ExampleStream",
		autoRestart: { restartOnEncoderError: false },
		autoShutdown: {
			bytesReadTimeoutSeconds: 60,
			streamTimeoutMinutes: 10,
			waitingForFirstConnectTimeoutMinutes: 10,
		},
	};
	return plan;
}

function mockChannelCopy(plan: ReturnType<typeof rtmpCopyPlan>) {
	apiFetch.mockImplementation(async (url: string) => {
		if (url === `/api/live-channels/${sourceChannelId}`)
			return { name: plan.name, plan };
		if (url === "/api/auth/session")
			return {
				mode: "users",
				configured: true,
				authenticated: true,
				role: "OPERATOR",
				effectiveUserId: "user",
				organizationId: "org",
			};
		if (url === "/api/credentials" && plan.outputs[0].kind === "SFTP")
			return [
				{ id: credentialId, label: "Old output", provider: "SFTP" },
				{
					id: alternateCredentialId,
					label: "New output",
					provider: "AKAMAI_NETSTORAGE",
				},
			];
		if (url === "/api/credentials")
			return [
				{
					id: plan.outputs[0].credentialId,
					label: "Test output",
					provider: plan.outputs[0].kind === "MOQ" ? "MOQ" : "AWS_S3",
				},
			];
		if (url === "/api/bitmovin-accounts")
			return [
				{ id: fixtureAccountId, label: "Test Bitmovin account" },
				{ id: otherAccountId, label: "Second test account" },
			];
		if (url.startsWith("/api/live-channels/moq-readiness?"))
			return url.includes("namespaceComponents=2")
				? { status: "publisher-only", issues: ["namespace-unsupported"] }
				: { status: "ready", issues: [] };
		if (url === "/api/live-channels") return { id: newChannelId };
		return [];
	});
}

it("allows an unchanged channel pin in the raw editor during an outage, but not after a JSON edit", async () => {
	const plan = rtmpCopyPlan();
	plan.liveInput.inputId = "12a38608-04f2-4f1e-832a-95aee7d9d95b";
	plan.muxings[0].name = "Existing muxing";
	mockChannelCopy(plan);
	rtmpInputs.mockRejectedValue(new TypeError("offline"));
	renderWithQuery(<LiveWizard duplicateFrom={sourceChannelId} />);
	const edit = await screen.findByRole("button", { name: "Edit JSON" });
	const option = await screen.findByRole("checkbox", {
		name: "Use saved input",
	});
	expect(option).not.toBeChecked();
	fireEvent.click(option);
	fireEvent.click(edit);
	loadJson({ ...plan, name: "Changed" });
	await screen.findByRole("button", { name: "Edit JSON" });
	await screen.findByText("Could not verify the input list");
	expect(
		screen.queryByRole("checkbox", { name: "Use saved input" }),
	).toBeNull();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it.each([
	["AC3", "DD"],
	["EAC3", "DDPLUS"],
] as const)("keeps a retired %s copy intact until the operator repairs it in JSON", async (codec, replacement) => {
	const plan = rtmpCopyPlan();
	const audio = plan.renditions.find(
		(r: { codec: string }) => r.codec === "AAC",
	);
	Object.assign(audio, { codec, cutoffFrequency: 16000 });
	const original = structuredClone(plan);
	await openCopy(plan, sourceChannelId);
	const edit = await screen.findByRole("button", { name: "Edit JSON" });
	expect(screen.getByText(/AC3 to DD .*EAC3 to DDPLUS/)).toBeVisible();
	expect(screen.queryByRole("textbox", { name: "Channel name" })).toBeNull();
	expect(
		screen.getByRole("button", { name: "Create channel (imported plan)" }),
	).toBeDisabled();
	expect(
		screen.queryByRole("button", { name: /Save as template/i }),
	).toBeNull();
	fireEvent.click(edit);
	const text = screen.getByLabelText<HTMLTextAreaElement>(
		"Live channel plan JSON",
	);
	expect(text).toHaveAccessibleDescription(
		/remove cutoffFrequency.*channelLayout/i,
	);
	const edited = JSON.parse(text.value);
	expect(edited).toEqual(original);
	const track = edited.renditions.find(
		(r: { codec: string }) => r.codec === codec,
	);
	track.codec = replacement;
	delete track.cutoffFrequency;
	loadJson(edited);
	expect(await screen.findByLabelText("Channel name")).toHaveValue(plan.name);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	const post = await createChannel("form");
	expect(JSON.parse(post?.[1].body).plan.renditions).toContainEqual(
		expect.objectContaining({
			key: audio.key,
			codec: replacement,
			bitrate: audio.bitrate,
		}),
	);
	expect(plan).toEqual(original);
});

it("keeps a copied retired preset editable and blocks creation until it is replaced", async () => {
	const plan = rtmpCopyPlan();
	plan.renditions[0].presetConfiguration = "LIVE_LOWER_LATENCY";
	await openCopy(plan, sourceChannelId);
	fireEvent.click(await screen.findByRole("button", { name: "8. Review" }));
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeDisabled();
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	const [preset] = screen.getAllByLabelText("Preset configuration");
	if (!preset) throw new Error("Missing preset selector");
	expect(preset).toHaveValue("LIVE_LOWER_LATENCY");
	fireEvent.change(preset, { target: { value: "LIVE_STANDARD" } });
	const post = await createChannel("form");
	expect(
		JSON.parse(post?.[1].body).plan.renditions[0].presetConfiguration,
	).toBe("LIVE_STANDARD");
});

it("keeps a copied SFTP output editable without creating the retired destination", async () => {
	const plan = rtmpCopyPlan();
	plan.outputs[0] = {
		key: "origin",
		kind: "SFTP",
		credentialId,
		name: "Retired SFTP",
	};
	await openCopy(plan, sourceChannelId);
	fireEvent.click(await screen.findByRole("button", { name: "8. Review" }));
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeDisabled();
	fireEvent.click(screen.getByRole("button", { name: "4. Output" }));
	const credential = screen.getByRole("combobox", { name: "Credential" });
	expect(credential).toHaveValue(credentialId);
	expect(screen.getByRole("option", { name: /Old output/ })).toBeDisabled();
	fireEvent.change(credential, { target: { value: alternateCredentialId } });
	const post = await createChannel("form");
	expect(JSON.parse(post?.[1].body).plan.outputs).toEqual([
		expect.objectContaining({
			kind: "AKAMAI_NETSTORAGE",
			credentialId: alternateCredentialId,
		}),
	]);
});

it("identifies the multiline MoQ namespace component on a valid channel copy", async () => {
	const plan = moqCopyPlan("FMP4");
	plan.outputs[0].trackNamespace = ["relay", "first\nsecond"];
	expect(
		validateLiveChannel(liveChannelPlanSchema.parse(plan)).filter(
			(issue) => issue.level === "error",
		),
	).toEqual([]);
	mockChannelCopy(plan);
	renderWithQuery(<LiveWizard duplicateFrom={sourceChannelId} />);
	const field = await screen.findByText("outputs[0].trackNamespace[1]", {
		selector: "code",
	});
	expect(field).toBeVisible();
	expect(field.closest("p")).not.toHaveTextContent("first");
	fireEvent.click(screen.getByRole("button", { name: "Edit JSON" }));
	expect(
		JSON.parse(
			(screen.getByLabelText("Live channel plan JSON") as HTMLTextAreaElement)
				.value,
		),
	).toEqual(plan);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it.each([
	"FMP4",
	"CMAF",
] as const)("copies a %s MoQ channel into the wizard and preserves its settings on creation", async (kind) => {
	const plan = moqCopyPlan(kind);
	expect(
		validateLiveChannel(liveChannelPlanSchema.parse(plan)).filter(
			(issue) => issue.level === "error",
		),
	).toEqual([]);
	mockChannelCopy(plan);
	renderWithQuery(<LiveWizard duplicateFrom={sourceChannelId} />);
	const name = await screen.findByRole("textbox", { name: "Channel name" });
	expect(name).toHaveValue(plan.name);
	expect(screen.queryByRole("button", { name: "Edit JSON" })).toBeNull();
	fireEvent.change(name, { target: { value: "" } });
	fireEvent.change(name, { target: { value: "Edited MoQ channel" } });
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	const audioBitrate = screen
		.getAllByLabelText<HTMLInputElement>("Bitrate (bps)")
		.find((input) => input.value === "128000");
	if (!audioBitrate) throw new Error("Missing copied audio bitrate");
	fireEvent.change(audioBitrate, { target: { value: "96000" } });
	fireEvent.click(screen.getByRole("button", { name: "4. Output" }));
	expect(screen.getByRole("combobox", { name: "Credential" })).toHaveValue(
		credentialId,
	);
	const draft = screen.getByRole("combobox", { name: "MoQT draft" });
	expect(draft).toHaveValue("DRAFT_16");
	fireEvent.change(draft, { target: { value: "DRAFT_18" } });
	const namespace = screen.getByRole("textbox", { name: "Track namespace" });
	expect(namespace).toHaveValue("sample-broadcast");
	fireEvent.change(namespace, { target: { value: "edited-broadcast\nwide" } });
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	const create = screen.getByRole("button", {
		name: "Create live channel",
	});
	await waitFor(() => expect(create).toBeEnabled());
	expect(await screen.findByText("Publishing only")).toBeInTheDocument();
	const readiness = new URLSearchParams({
		credentialId,
		draftVersion: "DRAFT_18",
		namespaceComponents: "2",
	});
	expect(apiFetch).toHaveBeenCalledWith(
		`/api/live-channels/moq-readiness?${readiness}`,
		expect.objectContaining({ cache: "no-store" }),
	);

	const writes = () =>
		apiFetch.mock.calls.filter(([, init]) =>
			["POST", "PATCH", "PUT", "DELETE"].includes(init?.method),
		);
	expect(writes()).toHaveLength(0);
	fireEvent.click(create);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(`/live/${newChannelId}`),
	);
	expect(writes()).toEqual([
		[
			"/api/live-channels",
			expect.objectContaining({
				method: "POST",
				body: expect.any(String),
			}),
		],
	]);
	const submitted = JSON.parse(writes()[0]?.[1].body).plan;
	expect(liveChannelPlanSchema.parse(submitted)).toEqual(
		liveChannelPlanSchema.parse({
			...plan,
			name: "Edited MoQ channel",
			renditions: [
				plan.renditions[0],
				{ ...plan.renditions[1], bitrate: 96000 },
			],
			outputs: [
				{
					...plan.outputs[0],
					draftVersion: "DRAFT_18",
					trackNamespace: ["edited-broadcast", "wide"],
				},
			],
		}),
	);
});

it.each([
	["FMP4", 0],
	["CMAF", 1],
] as const)("copies a single-track %s MoQ channel without adding renditions", (kind, index) => {
	const plan = moqCopyPlan(kind);
	plan.renditions = [plan.renditions[index]];
	plan.muxings = [plan.muxings[index]];
	plan.ingest = [plan.ingest[index]];
	const parsed = liveChannelPlanSchema.parse(plan);
	expect(
		validateLiveChannel(parsed).filter((issue) => issue.level === "error"),
	).toEqual([]);
	const copy = tryImportLiveChannelIntoWizard(plan);
	if (!copy.ok) throw Error(copy.reasonKey);
	expect(liveChannelPlanSchema.parse(buildLiveChannelPlan(copy.state))).toEqual(
		parsed,
	);
});

function hlsCopyPlan(namedAudio = true) {
	const plan = rtmpCopyPlan();
	plan.liveManifests = plan.liveManifests.filter(
		(m: { kind: string }) => m.kind === "HLS",
	);
	if (namedAudio)
		plan.renditions.find((r: { codec: string }) => r.codec === "AAC").name =
			"Named AAC output";
	return plan;
}

function rebuiltCopy(plan: ReturnType<typeof rtmpCopyPlan>) {
	const form = tryImportLiveChannelIntoWizard(plan);
	if (!form.ok) throw new Error(form.reasonKey);
	return buildLiveChannelPlan(form.state);
}

async function lostRequest(
	plan: unknown,
	{
		duplicateFrom,
		user = "user",
		currentForm = false,
	}: { duplicateFrom?: string; user?: string; currentForm?: boolean } = {},
) {
	const send = vi.fn<(path: string, init: RequestInit) => Promise<unknown>>();
	send.mockRejectedValue(new Error("Connection closed after creation"));
	const operator = ["org", user];
	const client = createSubmissionClient(
		[...operator, "live", `wizard:${duplicateFrom ?? "new"}`],
		{
			storage: sessionStorage,
			send,
			headers: { [CREATE_SESSION_HEADER]: JSON.stringify(operator) },
		},
	);
	await expect(
		client.submit(
			{ plan },
			undefined,
			currentForm ? { currentLiveWizard: true } : undefined,
		),
	).rejects.toThrow("Connection closed");
	const call = send.mock.calls[0];
	if (!call) throw new Error("Missing original creation request");
	return call;
}

function loadJson(plan: unknown) {
	fireEvent.change(screen.getByLabelText("Live channel plan JSON"), {
		target: { value: JSON.stringify(plan) },
	});
	fireEvent.click(screen.getByRole("button", { name: "Load plan" }));
}

async function openCopy(
	plan: ReturnType<typeof rtmpCopyPlan>,
	duplicateFrom?: string,
) {
	mockChannelCopy(plan);
	const view = renderWithQuery(<LiveWizard duplicateFrom={duplicateFrom} />);
	if (!duplicateFrom) {
		fireEvent.click(
			await screen.findByRole("button", { name: /Import plan JSON/i }),
		);
		loadJson(plan);
	}
	return view;
}

async function createChannel(editor: "form" | "json") {
	if (editor === "form")
		fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	const button = screen.getByRole("button", {
		name:
			editor === "form"
				? "Create live channel"
				: "Create channel (imported plan)",
	});
	await waitFor(() => expect(button).toBeEnabled());
	fireEvent.click(button);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(`/live/${newChannelId}`),
	);
	const posts = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(posts).toHaveLength(1);
	return posts[0];
}

it.each([
	["copy", "unchanged"],
	["file", "unchanged"],
	["copy", "renamed audio"],
	["copy", "explicit TS duration"],
	["copy", "omitted TS duration"],
	["file", "removed audio name"],
	["file", "missing account"],
] as const)("reopens a released pending %s in the original JSON editor (%s)", async (entry, edit) => {
	const duplicateFrom = entry === "copy" ? sourceChannelId : undefined;
	const source = hlsCopyPlan();
	if (edit === "missing account") delete source.bitmovin.accountId;
	const edited = structuredClone(source);
	const audio = edited.renditions.find(
		(r: { codec: string }) => r.codec === "AAC",
	);
	if (edit === "renamed audio") audio.name = "Edited stereo";
	if (edit === "removed audio name") delete audio.name;
	if (edit === "explicit TS duration" || edit === "omitted TS duration") {
		for (const muxing of edited.muxings) {
			muxing.kind = "TS";
			muxing.segmentNaming = "segment_%number%.ts";
			delete muxing.initSegmentName;
			if (edit === "omitted TS duration") delete muxing.segmentLength;
		}
	}
	const priorPlan =
		edit === "removed audio name"
			? rebuiltCopy(edited)
			: {
					...edited,
					bitmovin: { ...edited.bitmovin, accountId: fixtureAccountId },
				};
	const prior = await lostRequest(priorPlan, { duplicateFrom });
	await openCopy(source, duplicateFrom);
	expect(
		await screen.findByText(/previous channel creation is waiting/i),
	).toBeVisible();
	if (edit !== "unchanged" && edit !== "missing account") {
		fireEvent.click(screen.getByRole("button", { name: "Edit JSON" }));
		loadJson(edited);
	}
	if (edit === "missing account") {
		fireEvent.change(
			screen.getByRole("combobox", { name: /Bitmovin account/i }),
			{ target: { value: fixtureAccountId } },
		);
	}
	const editor = edit === "removed audio name" ? "form" : "json";
	if (editor === "form")
		expect(await screen.findByLabelText("Channel name")).toHaveValue(
			edited.name,
		);
	else expect(screen.getByRole("button", { name: "Edit JSON" })).toBeEnabled();
	expect(await createChannel(editor)).toEqual(prior);
});

it.each([
	"old ordinary",
	"old MoQ copy",
	"old MoQ file",
	"current form",
	"other user",
	"other wizard",
	"fresh",
] as const)("keeps the editable form and its request scope for %s", async (scenario) => {
	const moq = scenario.startsWith("old MoQ");
	const plan = moq
		? moqCopyPlan("FMP4")
		: hlsCopyPlan(scenario !== "old ordinary");
	const duplicateFrom =
		scenario === "old MoQ copy" ? sourceChannelId : undefined;
	const previous =
		scenario === "fresh"
			? undefined
			: await lostRequest(moq ? plan : rebuiltCopy(plan), {
					duplicateFrom:
						scenario === "other wizard" ? sourceChannelId : duplicateFrom,
					user: scenario === "other user" ? "other-user" : "user",
					currentForm: scenario === "current form",
				});
	await openCopy(plan, duplicateFrom);
	expect(await screen.findByLabelText("Channel name")).toHaveValue(plan.name);
	expect(
		screen.queryByText(/previous channel creation is waiting/i),
	).toBeNull();
	const post = await createChannel("form");
	expect(JSON.parse(post?.[1].body).plan).toEqual(
		JSON.parse(JSON.stringify(moq ? plan : rebuiltCopy(plan))),
	);
	if (scenario === "other user" || scenario === "other wizard") {
		expect(new Headers(post?.[1].headers).get("Idempotency-Key")).not.toBe(
			new Headers(previous?.[1].headers).get("Idempotency-Key"),
		);
	} else if (previous) expect(post).toEqual(previous);
});

function archiveCopyPlan(withAudio = false) {
	const raw = rtmpCopyPlan();
	raw.muxings.push({
		key: "archive",
		kind: "MP4",
		streamKey: "v1080",
		...(withAudio && { additionalStreamKeys: ["a128"] }),
		filename: "archive.mp4",
		destination: {
			outputKey: "origin",
			path: "output/live-rtmp-simple/archive",
		},
	});
	return raw;
}

it.each([
	1, 2,
])("offers receipt-only inspection without reimporting exactly one old plan (%i receipts)", async (count) => {
	const raw = archiveCopyPlan();
	raw.liveInput = {
		kind: "REDUNDANT_RTMP",
		key: "main",
		name: "Fixed",
		staticIngestPoints: [
			{
				name: "primary",
				streamKeyConfiguration: {
					type: "ASSIGN",
					streamKeyId: "11111111-1111-4111-8111-1111111111aa",
				},
			},
		],
	};
	const previous = await lostRequest(raw);
	if (count === 2) await lostRequest({ ...raw, name: "different" });
	const slot = 'bitovp.creation-intent:["org","user","live","wizard:new"]';
	const state = JSON.parse(sessionStorage.getItem(slot) ?? "");
	for (const entry of state.pending) delete entry.currentLiveReceipt;
	sessionStorage.setItem(slot, JSON.stringify(state));
	mockChannelCopy(raw);
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Test Bitmovin account" });
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	const posts = () =>
		apiFetch.mock.calls.filter(([, init]) => init?.method === "POST");
	expect(posts()).toHaveLength(0);
	if (count === 2) {
		expect(
			screen.queryByRole("button", { name: "Check previous submission" }),
		).toBeNull();
		return;
	}
	fireEvent.click(
		await screen.findByRole("button", { name: "Check previous submission" }),
	);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(`/live/${newChannelId}`),
	);
	expect(posts()).toHaveLength(1);
	const call = posts()[0]?.[1];
	expect(new Headers(call.headers).get("Idempotency-Key")).toBe(
		new Headers(previous[1].headers).get("Idempotency-Key"),
	);
	expect(JSON.parse(call.body)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: state.pending[0].digest,
	});
});

it.each([
	"form",
	"json",
])("checks the matching wire digest from an older ordinary %s receipt in Review", async (editor) => {
	const raw = rtmpCopyPlan();
	raw.bitmovin.customData = { "2": "second", "10": "tenth" };
	if (editor === "json") raw.muxings[0].name = "Keep this name";
	const plan = editor === "json" ? raw : rebuiltCopy(raw);
	const previous = await lostRequest(plan);
	const scope = 'bitovp.creation-intent:["org","user","live","wizard:new"]';
	const stored = JSON.parse(sessionStorage.getItem(scope) ?? "");
	delete stored.pending[0].currentLiveReceipt;
	sessionStorage.setItem(scope, JSON.stringify(stored));
	const wire = await sha256(canonicalCreateRequestJson({ plan }));
	expect(wire).not.toBe(stored.pending[0].digest);
	await openCopy(raw);
	if (editor === "form") {
		await screen.findByLabelText("Channel name");
		fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	} else await screen.findByRole("button", { name: "Edit JSON" });
	fireEvent.click(
		await screen.findByRole("button", { name: "Check previous submission" }),
	);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(`/live/${newChannelId}`),
	);
	const posts = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(posts).toHaveLength(1);
	const call = posts[0]?.[1];
	expect(new Headers(call.headers).get("Idempotency-Key")).toBe(
		new Headers(previous[1].headers).get("Idempotency-Key"),
	);
	expect(JSON.parse(call.body)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: wire,
	});
});

it("inspects the rebuilt receipt of an imported MP4 after its reservation becomes occupied", async ({
	onTestFinished,
}) => {
	const raw = archiveCopyPlan();
	const streamKeyId = "11111111-1111-4111-8111-1111111111aa";
	raw.liveInput = {
		kind: "REDUNDANT_RTMP",
		key: "main",
		name: "Fixed",
		staticIngestPoints: [
			{
				name: "primary",
				streamKeyConfiguration: { type: "ASSIGN", streamKeyId },
			},
		],
	};
	const original = liveChannelPlanSchema.parse(raw);
	const rebuilt = rebuiltCopy(original);
	expect(JSON.parse(JSON.stringify(rebuilt))).not.toEqual(original);
	// Two pending receipts rule out a fallback to a lone unrelated intent.
	await lostRequest(
		{ ...rebuilt, name: "Different broadcast" },
		{ currentForm: true },
	);
	const previous = await lostRequest(rebuilt, { currentForm: true });
	// The earlier wizard had no receipt-type marker or reserved wire digest.
	const scope = 'bitovp.creation-intent:["org","user","live","wizard:new"]';
	const state = JSON.parse(sessionStorage.getItem(scope) ?? "");
	for (const entry of state.pending) delete entry.currentLiveReceipt;
	sessionStorage.setItem(scope, JSON.stringify(state));
	const inspect = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
		Response.json({
			id: streamKeyId,
			type: "RESERVED",
			status: "ASSIGNED",
		}),
	);
	onTestFinished(() => inspect.mockRestore());
	await openCopy(original);
	expect(await screen.findByLabelText("Channel name")).toHaveValue(
		original.name,
	);
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeDisabled();
	fireEvent.click(
		await screen.findByRole("button", { name: "Check previous submission" }),
	);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(`/live/${newChannelId}`),
	);
	const posts = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(posts).toHaveLength(1);
	const call = posts[0]?.[1];
	expect(new Headers(call.headers).get("Idempotency-Key")).toBe(
		new Headers(previous[1].headers).get("Idempotency-Key"),
	);
	expect(JSON.parse(call.body)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: state.pending[1].digest,
	});
	expect(JSON.parse(sessionStorage.getItem(scope) ?? "").pending).toEqual([
		state.pending[0],
	]);
});

it.each([
	"file",
	"copy",
	"rebuilt file",
	"rebuilt copy",
	"rebuilt with changed account",
	"missing account",
	"edited",
	"with audio",
] as const)("reuses an earlier MP4 creation receipt only for unchanged plans (%s)", async (scenario) => {
	const duplicateFrom = scenario.endsWith("copy") ? sourceChannelId : undefined;
	const raw = archiveCopyPlan(scenario === "with audio");
	// Explicit schema defaults survive the released JSON editor. Its form
	// already handled archives with audio. Interim video-only form receipts
	// also used the rebuilt plan and must keep their own request keys.
	const original = liveChannelPlanSchema.parse(raw);
	const rebuilt = rebuiltCopy(original);
	expect(liveChannelPlanSchema.parse(rebuilt)).toEqual(original);
	expect(JSON.parse(JSON.stringify(rebuilt))).not.toEqual(original);
	const prior = await lostRequest(
		scenario === "with audio" || scenario.startsWith("rebuilt")
			? rebuilt
			: original,
		{
			duplicateFrom,
			currentForm: true,
		},
	);
	const source = structuredClone(original);
	if (scenario === "missing account") delete source.bitmovin.accountId;
	await openCopy(source, duplicateFrom);
	const name = await screen.findByLabelText("Channel name");
	expect(name).toHaveValue(source.name);
	const changeAccount = scenario === "rebuilt with changed account";
	if (scenario === "missing account" || changeAccount)
		fireEvent.change(
			screen.getByRole("combobox", { name: /Bitmovin account/i }),
			{
				target: { value: changeAccount ? otherAccountId : fixtureAccountId },
			},
		);
	if (scenario === "edited")
		fireEvent.change(name, { target: { value: "Edited archive" } });
	const post = await createChannel("form");
	if (scenario === "edited" || changeAccount) {
		const submitted = JSON.parse(post?.[1].body).plan;
		if (changeAccount)
			expect(submitted.bitmovin.accountId).toBe(otherAccountId);
		else expect(submitted.name).toBe("Edited archive");
		expect(new Headers(post?.[1].headers).get("Idempotency-Key")).not.toBe(
			new Headers(prior[1].headers).get("Idempotency-Key"),
		);
	} else expect(post).toEqual(prior);
});

it("records the current editor on an actual lost submission and reopens its form with the same key", async () => {
	const plan = hlsCopyPlan();
	const view = await openCopy(plan);
	expect(await screen.findByLabelText("Channel name")).toHaveValue(plan.name);
	const delegate = apiFetch.getMockImplementation();
	apiFetch.mockImplementation((url, init) =>
		init?.method === "POST"
			? Promise.reject(new Error("Lost response"))
			: delegate?.(url, init),
	);
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	const create = screen.getByRole("button", { name: "Create live channel" });
	await waitFor(() => expect(create).toBeEnabled());
	fireEvent.click(create);
	let first: unknown;
	await waitFor(() => {
		first = apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
		expect(first).toBeDefined();
	});
	const scopedKey = `bitovp.creation-intent:${JSON.stringify(["org", "user", "live", "wizard:new"])}`;
	expect(JSON.parse(sessionStorage.getItem(scopedKey) ?? "{}").pending).toEqual(
		[expect.objectContaining({ currentLiveWizard: true })],
	);
	view.unmount();
	apiFetch.mockClear();
	await openCopy(plan);
	expect(await screen.findByLabelText("Channel name")).toHaveValue(plan.name);
	expect(await createChannel("form")).toEqual(first);
});

it.each([
	"file",
	"duplicate",
] as const)("retains a %s while its receipt is unreadable and retries after it becomes readable", async (entry) => {
	const plan = hlsCopyPlan();
	const duplicateFrom = entry === "duplicate" ? sourceChannelId : undefined;
	const scopedKey = `bitovp.creation-intent:${JSON.stringify(["org", "user", "live", `wizard:${duplicateFrom ?? "new"}`])}`;
	const previous = await lostRequest(rebuiltCopy(plan), {
		duplicateFrom,
		currentForm: true,
	});
	const originalReceipt = sessionStorage.getItem(scopedKey);
	if (!originalReceipt) throw new Error("Missing original pending creation");
	sessionStorage.setItem(scopedKey, "invalid");
	if (duplicateFrom) {
		mockChannelCopy(plan);
		const delegate = apiFetch.getMockImplementation();
		let sourceAvailable = false;
		apiFetch.mockImplementation((url, init) =>
			url === `/api/live-channels/${duplicateFrom}` && !sourceAvailable
				? Promise.reject(new Error("Source unavailable"))
				: delegate?.(url, init),
		);
		renderWithQuery(<LiveWizard duplicateFrom={duplicateFrom} />);
		expect(await screen.findByRole("alert")).toHaveTextContent(duplicateFrom);
		sourceAvailable = true;
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
	} else {
		await openCopy(plan);
	}
	expect(
		await screen.findByText(/previous creation requests could not be checked/i),
	).toBeVisible();
	expect(
		screen.queryByRole("button", { name: "Create channel (imported plan)" }),
	).toBeNull();
	if (entry === "duplicate") {
		expect(screen.queryByText("Plan JSON")).toBeNull();
		expect(screen.queryByDisplayValue(plan.name)).toBeNull();
	} else {
		expect(screen.getByLabelText("Live channel plan JSON")).toHaveValue(
			JSON.stringify(plan),
		);
	}
	sessionStorage.setItem(scopedKey, originalReceipt);
	fireEvent.click(screen.getByRole("button", { name: "Retry" }));
	expect(await screen.findByDisplayValue(plan.name)).toBeInTheDocument();
	expect(await createChannel("form")).toEqual(previous);
});

it("keeps an imported document queued through a cached but paused session and replays the current form receipt on reconnect", async () => {
	const plan = hlsCopyPlan();
	const previous = await lostRequest(rebuiltCopy(plan), { currentForm: true });
	mockChannelCopy(plan);
	const view = renderWithQuery(null);
	view.client.setQueryData(SESSION_QUERY_KEY, OPERATOR_SESSION);
	onlineManager.setOnline(false);
	try {
		view.rerender(<LiveWizard />);
		await waitFor(() =>
			expect(view.client.getQueryState(SESSION_QUERY_KEY)).toMatchObject({
				status: "success",
				fetchStatus: "paused",
			}),
		);
		fireEvent.click(screen.getByRole("button", { name: /Import plan JSON/i }));
		loadJson(plan);
		expect(
			await screen.findByText(
				/previous creation requests could not be checked/i,
			),
		).toBeVisible();
		expect(screen.getByLabelText("Live channel plan JSON")).toHaveValue(
			JSON.stringify(plan),
		);
		expect(
			screen.queryByRole("button", { name: "Create channel (imported plan)" }),
		).toBeNull();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
		await act(async () => {
			onlineManager.setOnline(true);
		});
		expect(await screen.findByDisplayValue(plan.name)).toBeInTheDocument();
		expect(await createChannel("form")).toEqual(previous);
	} finally {
		onlineManager.setOnline(true);
	}
});
it("waits for the verified operator before choosing the editor for an imported document", async () => {
	const plan = hlsCopyPlan();
	await lostRequest(plan);
	mockChannelCopy(plan);
	const delegate = apiFetch.getMockImplementation();
	let resolveSession!: (value: unknown) => void;
	const session = new Promise((resolve) => {
		resolveSession = resolve;
	});
	apiFetch.mockImplementation((url, init) =>
		url === "/api/auth/session" ? session : delegate?.(url, init),
	);
	renderWithQuery(<LiveWizard />);
	fireEvent.click(screen.getByRole("button", { name: /Import plan JSON/i }));
	loadJson(plan);
	expect(screen.queryByDisplayValue(plan.name)).toBeNull();
	expect(
		screen.queryByText(/previous channel creation is waiting/i),
	).toBeNull();
	await act(async () => resolveSession(await delegate?.("/api/auth/session")));
	expect(
		await screen.findByText(/previous channel creation is waiting/i),
	).toBeVisible();
});
it("preserves the first imported account binding and applies account defaults on later selections, including after clearing", async () => {
	const plan = hlsCopyPlan();
	delete plan.bitmovin.accountId;
	await openCopy(plan);
	expect(await screen.findByLabelText("Channel name")).toHaveValue(plan.name);
	const account = screen.getByRole("combobox", { name: /Bitmovin account/i });
	const select = (value: string) =>
		fireEvent.change(account, { target: { value } });
	select(fixtureAccountId);
	expect(screen.getByRole("combobox", { name: /Cloud region/i })).toHaveValue(
		plan.bitmovin.cloudRegion,
	);
	select(otherAccountId);
	expect(screen.getByRole("combobox", { name: /Cloud region/i })).toHaveValue(
		DEFAULT_LIVE_WIZARD_STATE.cloudRegion,
	);
	// Give the deliberate switch an observable source distinct from account A's defaults.
	fireEvent.change(screen.getByRole("combobox", { name: /Cloud region/i }), {
		target: { value: plan.bitmovin.cloudRegion },
	});
	select("");
	select(fixtureAccountId);
	const post = await createChannel("form");
	expect(JSON.parse(post?.[1].body).plan.bitmovin).toMatchObject({
		accountId: fixtureAccountId,
		cloudRegion: DEFAULT_LIVE_WIZARD_STATE.cloudRegion,
	});
});

it("does not expose a blank editable form while copying or after a source failure", async () => {
	let reject!: (error: Error) => void;
	apiFetch.mockImplementation((url: string) =>
		url.startsWith("/api/live-channels/")
			? new Promise((_resolve, fail) => {
					reject = fail;
				})
			: Promise.resolve([]),
	);
	renderWithQuery(
		<LiveWizard duplicateFrom="9f8edfe4-fc30-4a9a-89e3-a3e89d5245df" />,
	);
	expect(screen.queryByRole("textbox", { name: /channel name/i })).toBeNull();
	await act(async () => reject(new Error("not found")));
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(screen.queryByRole("textbox", { name: /channel name/i })).toBeNull();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

// The UI must carry the name update through to the emitted plan, including
// copied output prefixes; custom paths stay exact.
it.each([
	false,
	true,
])("renames generated paths and preserves manual paths (custom=%s)", async (custom) => {
	const id = "9f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
	const plan = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	plan.name = "live-rtmp-simple";
	if (custom) {
		for (const manifest of plan.liveManifests)
			manifest.destination.path = "output/manual-live";
		for (const muxing of plan.muxings)
			muxing.destination.path = muxing.destination.path.replace(
				"output/live-rtmp-simple",
				"output/manual-live",
			);
	}
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/live-channels/${id}` ? { name: plan.name, plan } : [],
	);
	renderWithQuery(<LiveWizard duplicateFrom={id} />);
	const name = await screen.findByRole("textbox", { name: "Channel name" });
	fireEvent.change(name, { target: { value: "renamed-live" } });
	fireEvent.click(screen.getByRole("button", { name: "Show plan" }));
	fireEvent.click(screen.getByRole("button", { name: "Plan JSON" }));
	const exported = JSON.parse(
		screen.getByText(
			(text, element) =>
				element?.tagName === "PRE" && text.includes('"liveManifests"'),
		).textContent ?? "{}",
	);
	expect(exported.liveManifests[0].destination.path).toBe(
		custom ? "output/manual-live" : "output/renamed-live",
	);
	expect(exported.muxings[0].destination.path).toBe(
		custom
			? "output/manual-live/video/1080p"
			: "output/renamed-live/video/1080p",
	);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});
