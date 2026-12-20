import {
	encodingPlanSchema,
	INTERNAL_HEVC_V2_BCF_VERSION,
	markWithheldPlanSources,
	publicVodSourceProjection,
	withheldPlanSources,
} from "@bitovp/core";
import { tryImportPresetIntoWizard } from "@bitovp/core/wizard";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import {
	draftFingerprint,
	draftKey,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import p1AudioCopy from "@/test/fixtures/p1-audio-copy.json";
import p1VideoCopy from "@/test/fixtures/p1-video-copy.json";
import { renderWithOperatorSession as renderWithQuery } from "@/test/render";
import { countVodPlanIssues } from "@/test/vod-plan-preview";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "./build-plan";
import { CopyVodJob } from "./copy-job";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("@/lib/auth/use-session", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useSession: () => ({
		status: "success",
		isFetchedAfterMount: true,
		isFetching: false,
		data: {
			configured: true,
			authenticated: true,
			mode: "users",
			role: "OPERATOR",
			organizationId: "org",
			effectiveUserId: "user",
		},
	}),
}));
const replace = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace, push: vi.fn() }),
}));
const ID = "9f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
const ACCOUNT = "0f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
const CREDENTIAL = "1f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
const sourceState: WizardState = {
	...DEFAULT_WIZARD_STATE,
	name: "Copied source",
	accountId: ACCOUNT,
	inputFiles: [
		{
			key: "main",
			inputKey: "main",
			kind: "S3",
			credentialId: CREDENTIAL,
			bucket: "source",
			path: "input.mp4",
		},
	],
	output: {
		...DEFAULT_WIZARD_STATE.output,
		credentialId: CREDENTIAL,
		bucket: "output",
		basePath: "encoded",
	},
};
const plan = buildPlan(sourceState);
beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}` ? { name: "Copied source", plan } : [],
	);
});

it.each([
	["the redacted HTTPS label", "HTTPS", false],
	["an edited HTTPS label", "HTTPS", true],
	["the redacted HDR10+ sidecar", "HDR10_PLUS", false],
	["an edited HDR10+ sidecar", "HDR10_PLUS", true],
	[
		"the redacted HTTPS label for a withheld HDR10+ sidecar",
		"HTTPS_HDR10_PLUS",
		false,
	],
	[
		"an edited HTTPS label for a withheld HDR10+ sidecar",
		"HTTPS_HDR10_PLUS",
		true,
	],
] as const)("restores %s in a pre-upgrade protected copy", async (_, kind, edited) => {
	const original = structuredClone(sourceState);
	const [file] = original.inputFiles;
	if (!file) throw new Error("Missing fixture input");
	const https = kind !== "HDR10_PLUS";
	const hdr = kind !== "HTTPS";
	const previousPath = hdr
		? "sidecar.json?ticket=OLD_PRIVATE_FIXTURE"
		: "picture.mp4?ticket=OLD_PRIVATE_FIXTURE";
	const suppliedPath = hdr ? "fresh/sidecar.json" : "fresh/picture.mp4";
	if (https) {
		original.inputFiles = [
			{
				...file,
				kind: "HTTPS",
				credentialId: "",
				bucket: "media.example",
				name: previousPath,
				path: hdr ? file.path : previousPath,
			},
		];
	}
	if (hdr) {
		original.sources = {
			hdr10PlusStreams: [
				{
					key: "hdr",
					videoInputFile: file.key,
					metadataInputPath: previousPath,
					selectionMode: "AUTO",
				},
			],
		};
		original.videos = original.videos.map((video) => ({
			...video,
			codec: "H265",
			h265: { dynamicRangeFormat: "HDR10", profile: "MAIN10" },
			extras: { ...video.extras, source: "hdr" },
		}));
	}
	const raw = buildPlan(original);
	const authored = structuredClone(original);
	authored.name = "Continue legacy edits";
	const editedName = "Editorial source";
	const editedMetadata = "edited/sidecar.json";
	if (edited && https && authored.inputFiles[0]) {
		authored.inputFiles[0].name = editedName;
	}
	const savedHdr = authored.sources?.hdr10PlusStreams?.[0];
	if (edited && savedHdr) savedHdr.metadataInputPath = editedMetadata;

	const key = draftKey(
		["org", "user"],
		"vod",
		`job:${ID}:${draftFingerprint(raw)}`,
	);
	writeWizardDraft(key, "vod", authored, 0);
	const stored = localStorage.getItem(key);
	if (!stored) throw new Error("Expected a saved draft");
	expect(stored).not.toContain("OLD_PRIVATE_FIXTURE");
	expect(JSON.parse(stored).value).toMatchObject({
		inputFiles: [
			{
				path: hdr ? file.path : "",
				...(https && { name: edited ? editedName : "" }),
			},
		],
		...(hdr && {
			sources: {
				hdr10PlusStreams: [{ metadataInputPath: edited ? editedMetadata : "" }],
			},
		}),
	});

	const projection = publicVodSourceProjection({ plan: raw }, raw);
	const copyPlan = markWithheldPlanSources(raw, projection.plan);
	const sources = withheldPlanSources(copyPlan);
	expect(sources?.labels).toHaveLength(1);
	const label = sources?.labels[0];
	if (!label) throw new Error("Missing protected source");
	expect(JSON.stringify(copyPlan)).not.toContain("OLD_PRIVATE_FIXTURE");
	if (https) {
		const imported = encodingPlanSchema.parse(sources?.fill([suppliedPath]));
		expect(imported.inputs).toMatchObject([
			{
				kind: "HTTPS",
				key: file.inputKey,
				host: "media.example",
				name: "HTTPS Input",
			},
		]);
	}
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) =>
		url === `/api/encoding-jobs/${ID}`
			? { plan: copyPlan }
			: init?.method === "POST"
				? { id: ID }
				: [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	fireEvent.change(await screen.findByLabelText(label), {
		target: { value: suppliedPath },
	});
	fireEvent.click(screen.getByRole("button", { name: /use replacement/i }));
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	expect(screen.getByRole("textbox", { name: /job name/i })).toHaveValue(
		"Continue legacy edits",
	);
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	const start = screen.getByRole("button", { name: /start encoding$/i });
	expect(
		start,
		screen
			.queryAllByRole("alert")
			.map((alert) => alert.textContent)
			.join("\n"),
	).toBeEnabled();
	fireEvent.click(start);
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const posted = apiFetch.mock.calls.find(
		([, init]) => init?.method === "POST",
	);
	if (!posted) throw new Error("Expected restored copy submission");
	expect(posted[1].body).not.toContain("OLD_PRIVATE_FIXTURE");
	const submitted = encodingPlanSchema.parse(JSON.parse(posted[1].body).plan);
	if (https) {
		expect(submitted.inputs).toMatchObject([
			{
				kind: "HTTPS",
				key: file.inputKey,
				host: "media.example",
				name: edited ? editedName : "HTTPS Input",
			},
		]);
		expect(submitted.ingest).toContainEqual(
			expect.objectContaining({
				inputKey: file.inputKey,
				inputPath: hdr ? file.path : suppliedPath,
			}),
		);
	}
	if (hdr) {
		expect(submitted.hdr10PlusStreams).toMatchObject([
			{
				inputKey: file.inputKey,
				videoInputPath: file.path,
				metadataInputPath: edited ? editedMetadata : suppliedPath,
			},
		]);
	}
});

it.each([
	"swap bitrates",
	"remove the sibling",
	"reassign an existing subtitle",
] as const)("restores the saved subtitle source when editors %s", async (edit) => {
	const reassigned = edit === "reassign an existing subtitle";
	const original = structuredClone(sourceState);
	original.inputFiles.push(
		...[0, 1, 2].map((index) => ({
			key: `caption-${index}`,
			inputKey: "captions",
			kind: "HTTPS" as const,
			credentialId: "",
			bucket: "media.example",
			path: `subtitles/track-${index}.srt?ticket=PRIVATE_FIXTURE`,
		})),
	);
	original.videos = [1080, 720, 540].map((height, index) => ({
		height: reassigned ? height : 1080,
		bitrate: index === 2 ? 1_000_000 : 2_000_000,
		codec: index === 1 ? "H265" : "H264",
		encodingMode: "SINGLE_PASS",
		extras: {
			burnInSrt: {
				inputFile: `caption-${index}`,
				characterEncoding: "UTF_8",
			},
		},
	}));
	const raw = buildPlan(original);
	const imported = tryImportPresetIntoWizard(raw);
	if (!imported.ok) throw new Error(imported.reasonKey);
	const [first, sibling, last] = imported.state.videos;
	if (!first || !sibling || !last)
		throw new Error("Missing fixture renditions");
	expect(imported.state.videos.map((row) => row.extras?.key)).toEqual([
		undefined,
		undefined,
		undefined,
	]);
	if (edit === "swap bitrates") {
		[first.bitrate, last.bitrate] = [last.bitrate, first.bitrate];
	} else if (edit === "remove the sibling") {
		imported.state.videos = [first, last];
	} else {
		if (!first.extras || !sibling.extras?.burnInSrt)
			throw new Error("Missing fixture subtitle");
		first.extras.burnInSrt = sibling.extras.burnInSrt;
		delete sibling.extras.burnInSrt;
	}
	imported.state.name = "Subtitles after edit";
	const key = draftKey(
		["org", "user"],
		"vod",
		`job:${ID}:${draftFingerprint(raw)}`,
	);
	writeWizardDraft(key, "vod", imported.state, 0);
	expect(localStorage.getItem(key)).not.toContain("PRIVATE_FIXTURE");

	const projected = publicVodSourceProjection({ plan: raw }, raw);
	const copyPlan = markWithheldPlanSources(raw, projected.plan);
	const sources = withheldPlanSources(copyPlan);
	if (!sources) throw new Error("Missing protected subtitles");
	const shared = "subtitles/shared.srt";
	const distinct = "subtitles/distinct.srt";
	const replacements = reassigned
		? [shared, distinct, shared]
		: [shared, shared, distinct];
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) =>
		url === `/api/encoding-jobs/${ID}`
			? { plan: copyPlan }
			: init?.method === "POST"
				? { id: ID }
				: [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	for (const [index, label] of sources.labels.entries()) {
		fireEvent.change(await screen.findByLabelText(label), {
			target: { value: replacements[index] },
		});
	}
	fireEvent.click(screen.getByRole("button", { name: /use replacement/i }));
	const name = await screen.findByRole("textbox", { name: /job name/i });
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	expect(name).toHaveValue("Subtitles after edit");
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	const start = screen.getByRole("button", { name: /start encoding$/i });
	expect(
		start,
		screen
			.queryAllByRole("alert")
			.map((alert) => alert.textContent)
			.join("\n"),
	).toBeEnabled();
	fireEvent.click(start);
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const post = apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
	if (!post) throw new Error("Expected explicit job submission");
	const saved = encodingPlanSchema.parse(JSON.parse(post[1].body).plan);
	expect(
		saved.renditions.flatMap((row) =>
			row.codec === "H264" || row.codec === "H265"
				? [[row.height, row.bitrate, row.burnInSrt?.inputPath ?? null]]
				: [],
		),
	).toEqual(
		reassigned
			? [
					[1080, 2_000_000, distinct],
					[720, 2_000_000, null],
					[540, 1_000_000, shared],
				]
			: edit === "swap bitrates"
				? [
						[1080, 1_000_000, shared],
						[1080, 2_000_000, shared],
						[1080, 2_000_000, distinct],
					]
				: [
						[1080, 2_000_000, shared],
						[1080, 1_000_000, distinct],
					],
	);
	expect(JSON.stringify(saved)).not.toContain("bitovp-withheld-layout");
});

it("prefills the wizard without creating a job and never overwrites edits on refetch", async () => {
	const view = renderWithQuery(<CopyVodJob source={ID} />);
	const name = await screen.findByRole("textbox", { name: /job name/i });
	expect(name).toHaveValue("Copied source");
	fireEvent.change(name, { target: { value: "My edited copy" } });
	await act(async () => {
		view.client.setQueryData(["encoding-job-copy", ID], {
			id: ID,
			plan: { ...plan, name: "Changed source" },
		});
	});
	expect(name).toHaveValue("My edited copy");
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it("preserves the complete plan and credential/account references until explicit submission", async () => {
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByRole("textbox", { name: /job name/i });
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	const start = screen.getByRole("button", { name: /Start encoding$/ });
	expect(start).toBeEnabled();
	fireEvent.click(start);
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submission = apiFetch.mock.calls.find(
		([, value]) => value?.method === "POST",
	);
	if (!submission) throw new Error("Expected explicit job submission");
	const [, init] = submission;
	expect(encodingPlanSchema.parse(JSON.parse(init.body).plan)).toEqual(
		encodingPlanSchema.parse(plan),
	);
});

it("refuses a copy link combined with another plan source", async () => {
	renderWithQuery(<CopyVodJob source={ID} conflictingSource />);
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(apiFetch).not.toHaveBeenCalled();
});

it("repairs only stale Per-Title bitrate in a copied plan and explains it", async () => {
	const expected = buildPlan({
		...sourceState,
		videos: [
			{
				codec: "H264",
				height: 360,
				bitrate: null,
				extras: { mode: "PER_TITLE_TEMPLATE" },
			},
		],
		startOptions: {
			perTitle: {
				h264: {
					autoRepresentations: true,
					minBitrate: 200_000,
					maxBitrate: 4_000_000,
				},
			},
		},
		timing: "POST_ENCODING",
	});
	const stale = {
		...expected,
		renditions: expected.renditions.map((row, index) =>
			index === 0 ? { ...row, bitrate: 300_000 } : row,
		),
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}` ? { plan: stale } : [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	expect(await screen.findByRole("textbox", { name: /job name/i })).toHaveValue(
		sourceState.name,
	);
	expect(
		screen.getByText(/cleared the incompatible fixed bitrate/i),
	).toBeInTheDocument();
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const call = apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
	if (!call) throw new Error("Expected explicit submission");
	expect(encodingPlanSchema.parse(JSON.parse(call[1].body).plan)).toEqual(
		encodingPlanSchema.parse(expected),
	);
	expect(stale.renditions[0]).toHaveProperty("bitrate", 300_000);
});

it.each([
	undefined,
	"",
	"not-an-id",
	[ID, ID],
])("fails closed for invalid source %j", async (source) => {
	renderWithQuery(<CopyVodJob source={source} />);
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(screen.queryByRole("textbox", { name: /job name/i })).toBeNull();
	expect(apiFetch).not.toHaveBeenCalled();
});

it("blocks the form while loading and after source retrieval fails", async () => {
	let fail!: (error: Error) => void;
	apiFetch.mockImplementation(
		() =>
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	expect(screen.queryByRole("textbox", { name: /job name/i })).toBeNull();
	await act(async () => fail(new Error("missing source")));
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(screen.queryByRole("textbox", { name: /job name/i })).toBeNull();
});

it("rejects a missing source plan instead of exposing the default form", async () => {
	apiFetch.mockResolvedValue({ name: "Missing plan" });
	renderWithQuery(<CopyVodJob source={ID} />);
	expect(await screen.findByRole("alert")).toBeInTheDocument();
	expect(screen.queryByRole("textbox", { name: /job name/i })).toBeNull();
});

it("preserves an advanced plan in the editable JSON import path", async () => {
	const advanced = { ...plan, customData: "retained advanced field" };
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}`
			? { name: "Advanced source", plan: advanced }
			: [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	fireEvent.click(await screen.findByRole("button", { name: "Edit JSON" }));
	await waitFor(() =>
		expect(
			screen.getByRole("textbox", { name: /import plan JSON/i }),
		).toBeInTheDocument(),
	);
	expect(
		(
			screen.getByRole("textbox", {
				name: /import plan JSON/i,
			}) as HTMLTextAreaElement
		).value,
	).toContain("retained advanced field");
});

const internalState: WizardState = {
	...sourceState,
	videos: [{ codec: "H265V2", height: 360, bitrate: 300_000 }],
	internal: { hevcV2: { bcfVersion: INTERNAL_HEVC_V2_BCF_VERSION } },
};
const OTHER_ACCOUNT = "2f8edfe4-fc30-4a9a-89e3-a3e89d5245df";
function mockInternalCopy(
	available: boolean,
	advanced = false,
	state = internalState,
) {
	const internalPlan = {
		...buildPlan(state),
		...(advanced ? { customData: "preserve verbatim" } : {}),
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}`
			? { plan: internalPlan }
			: url === "/api/bitmovin-accounts"
				? [
						{ id: ACCOUNT, label: "test", internalHevcV2: available },
						{ id: OTHER_ACCOUNT, label: "main", internalHevcV2: false },
					]
				: url.startsWith("/api/infrastructure/") ||
						url.startsWith("/api/vmaf-compute-profiles")
					? { items: [] }
					: [],
	);
	return internalPlan;
}
it.each([
	false,
	true,
])("blocks unauthorized internal copies without stripping the profile (verbatim %s)", async (advanced) => {
	mockInternalCopy(false, advanced);
	renderWithQuery(<CopyVodJob source={ID} />);
	expect(
		await screen.findByText(/HEVCv2 is unavailable for the selected account/i),
	).toBeInTheDocument();
	if (!advanced)
		fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	expect(screen.getByRole("button", { name: /Start encoding/ })).toBeDisabled();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});
const encoderDefaultState: WizardState = {
	...internalState,
	encoderVersion: "3.0.0",
	internal: { hevcV2: { useEncoderDefault: true } },
};

it("keeps a restored HEVCv2 start mode blocked through unrelated edits and opening Encoding until cleared", async () => {
	const raw = mockInternalCopy(true, false, encoderDefaultState);
	const key = draftKey(
		["org", "user"],
		"vod",
		`job:${ID}:${draftFingerprint(raw)}`,
	);
	writeWizardDraft(
		key,
		"vod",
		{
			...encoderDefaultState,
			name: "Draft",
			startOptions: { encodingMode: "THREE_PASS" },
		},
		0,
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	expect(screen.getByLabelText("Job name")).toHaveValue("Draft");
	const go = (name: string) =>
		fireEvent.click(screen.getByRole("button", { name }));
	const start = () => screen.getByRole("button", { name: /Start encoding/ });
	const region = screen.getByLabelText("Cloud region");
	fireEvent.change(region, { target: { value: "AWS_AP_NORTHEAST_1" } });
	expect(region).toHaveValue("AWS_AP_NORTHEAST_1");
	go("6. Encoding");
	const profile = screen.getByRole("combobox", { name: "HEVCv2" });
	fireEvent.change(profile, { target: { value: "off" } });
	fireEvent.change(profile, { target: { value: "default" } });
	go("8. Review");
	expect(start()).toBeDisabled();
	go("6. Encoding");
	expect(screen.getByLabelText("Encoding mode")).toHaveValue("THREE_PASS");
	go("8. Review");
	expect(start()).toBeDisabled();
	go("6. Encoding");
	go("Clear job encoding mode");
	expect(screen.getByLabelText("Encoding mode")).toHaveValue("");
	go("8. Review");
	expect(start()).toBeEnabled();
});

it("requires explicit removal of H.265 Per-Title settings in both directions", async () => {
	mockInternalCopy(true, false, {
		...sourceState,
		encoderVersion: "3.0.0",
		timing: "POST_ENCODING",
		videos: [
			{
				codec: "H265",
				height: null,
				bitrate: null,
				extras: { mode: "PER_TITLE_TEMPLATE" },
			},
		],
		startOptions: {
			perTitle: {
				h265: {
					autoRepresentations: true,
					targetQualityCrf: 17,
					codecBufsizeFactor: 2,
					minBitrate: 100000,
				},
			},
		},
	});
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByLabelText("Job name");
	const go = (name: string) =>
		fireEvent.click(screen.getByRole("button", { name }));
	const start = () => screen.getByRole("button", { name: /Start encoding/ });
	const codec = (value: string) => {
		const [field] = screen.getAllByLabelText("Codec");
		if (!field) throw new Error("Missing video codec");
		fireEvent.change(field, { target: { value } });
	};
	const open = (name: string) => {
		for (const summary of ["Per-Title configuration", name])
			fireEvent.click(screen.getByText(summary, { selector: "summary" }));
	};
	go("3. Ladder");
	codec("H265V2");
	go("7. Manifests");
	expect(screen.getAllByText(/Clear CRF/).length).toBeGreaterThan(0);
	go("8. Review");
	expect(start()).toBeDisabled();
	go("3. Ladder");
	open("HEVCv2 (on)");
	expect(screen.getByLabelText("Target quality CRF")).toHaveValue(17);
	expect(screen.getByLabelText("Codec bufsize factor")).toHaveValue(2);
	fireEvent.change(screen.getByLabelText("Target quality QP"), {
		target: { value: "18" },
	});
	go("Remove incompatible settings");
	expect(screen.queryByLabelText("Target quality CRF")).toBeNull();
	expect(screen.queryByLabelText("Codec bufsize factor")).toBeNull();
	expect(screen.getByLabelText("Target quality QP")).toHaveValue(18);
	go("8. Review");
	expect(start()).toBeEnabled();
	go("3. Ladder");
	codec("H265");
	go("7. Manifests");
	expect(
		screen.getAllByText(/Clear the HEVCv2 target QP/).length,
	).toBeGreaterThan(0);
	go("8. Review");
	expect(start()).toBeDisabled();
	go("3. Ladder");
	open("H.265 (on)");
	expect(screen.getByLabelText("Target quality QP")).toHaveValue(18);
	fireEvent.change(screen.getByLabelText("Target quality QP"), {
		target: { value: "" },
	});
	expect(screen.queryByLabelText("Target quality QP")).toBeNull();
	go("8. Review");
	expect(start()).toBeEnabled();
});
it("copies an allowed Encoder 3.0.0 HEVCv2 job, keeps the default during edits and submits without a BCF override", async () => {
	mockInternalCopy(true, false, encoderDefaultState);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByLabelText("Job name");
	expect(screen.queryByRole("combobox", { name: "HEVCv2" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	const profile = () => screen.getByRole("combobox", { name: "HEVCv2" });
	expect(profile()).toHaveDisplayValue("Encoder default");
	expect(screen.queryByLabelText("BCF version")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "1. Basics" }));
	fireEvent.change(screen.getByLabelText("Pinned encoder version"), {
		target: { value: "2.325.0" },
	});
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	expect(profile()).toHaveDisplayValue("Encoder default");
	expect(profile()).toHaveAccessibleDescription(/3.0.0/);
	fireEvent.click(
		screen.getByRole("button", { name: "Change encoder version" }),
	);
	expect(screen.getByLabelText("Encoder version")).toHaveFocus();
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	expect(
		screen.getByRole("button", { name: /Start encoding$/ }),
	).toBeDisabled();
	fireEvent.click(screen.getByRole("button", { name: "1. Basics" }));
	fireEvent.change(screen.getByLabelText("Pinned encoder version"), {
		target: { value: "3.0.0" },
	});
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	expect(screen.getAllByLabelText("Codec")[0]).toHaveValue("H265V2");
	fireEvent.change(screen.getByLabelText("Video 1 bitrate"), {
		target: { value: "450000" },
	});
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	const start = screen.getByRole("button", { name: /Start encoding$/ });
	expect(start).toBeEnabled();
	fireEvent.click(start);
	const submission = () =>
		apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
	await waitFor(() => expect(submission()).toBeDefined());
	const submitted = JSON.parse(submission()?.[1].body).plan;
	expect(submitted.bitmovin.encoderVersion).toBe("3.0.0");
	expect(submitted.internal).toEqual(encoderDefaultState.internal);
	expect(submitted.renditions[0]).toMatchObject({
		codec: "H265",
		bitrate: 450000,
		encodingMode: "SMART_PASS",
	});
});

it("enables the encoder default on the first HEVCv2 ladder selection for 3.0.0", async () => {
	mockInternalCopy(true, false, {
		...sourceState,
		encoderVersion: "3.0.0",
		videos: [
			{
				codec: "H265",
				height: 360,
				bitrate: 300000,
				encodingMode: "THREE_PASS",
			},
		],
	});
	renderWithQuery(<CopyVodJob source={ID} />);
	const profile = () => screen.getByRole("combobox", { name: "HEVCv2" });
	await screen.findByLabelText("Job name");
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	expect(screen.queryByRole("combobox", { name: "HEVCv2" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	const [codec] = screen.getAllByLabelText("Codec");
	if (!codec) throw new Error("Missing video codec");
	const mode = screen.getByLabelText("Encoding mode");
	expect(mode).toHaveValue("THREE_PASS");
	fireEvent.change(codec, { target: { value: "H265V2" } });
	expect(mode).toHaveValue("SMART_PASS");
	fireEvent.click(
		screen.getByRole("button", { name: "HEVCv2 settings in Encoding" }),
	);
	expect(profile()).toHaveFocus();
	expect(profile()).toHaveDisplayValue("Encoder default");
	expect(screen.queryByLabelText("BCF version")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	expect(screen.getByRole("button", { name: /Start encoding$/ })).toBeEnabled();
});

it("keeps an explicit override on version edits until the operator chooses the encoder default", async () => {
	mockInternalCopy(true);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByLabelText("Job name");
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	await screen.findByLabelText("BCF version");
	fireEvent.click(screen.getByRole("button", { name: "1. Basics" }));
	fireEvent.change(screen.getByLabelText("Pinned encoder version"), {
		target: { value: "3.0.0" },
	});
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	const profile = screen.getByRole("combobox", { name: "HEVCv2" });
	expect(profile).toHaveDisplayValue("BCF override");
	expect(screen.getByLabelText("BCF version")).toHaveValue(
		INTERNAL_HEVC_V2_BCF_VERSION,
	);
	fireEvent.change(profile, { target: { value: "default" } });
	expect(profile).toHaveDisplayValue("Encoder default");
	expect(screen.queryByLabelText("BCF version")).toBeNull();
	fireEvent.change(profile, { target: { value: "off" } });
	expect(countVodPlanIssues(/HEVCv2 requires every video rung/)).toBe(1);
	fireEvent.change(profile, { target: { value: "override" } });
	expect(screen.getByLabelText("BCF version")).toHaveValue(
		INTERNAL_HEVC_V2_BCF_VERSION,
	);
});

it("keeps the default profile hidden and submit blocked on a denied account", async () => {
	mockInternalCopy(false, false, encoderDefaultState);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByText(/HEVCv2 is unavailable/);
	expect(screen.queryByRole("combobox", { name: "HEVCv2" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	expect(screen.getByRole("button", { name: /Start encoding/ })).toBeDisabled();
});

it("preserves an authorized internal copied profile through submission", async () => {
	const expected = mockInternalCopy(true);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByRole("textbox", { name: /job name/i });
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	expect(screen.getByRole("checkbox", { name: "BCF override" })).toBeChecked();
	expect(screen.getByRole("textbox", { name: "BCF version" })).toHaveValue(
		INTERNAL_HEVC_V2_BCF_VERSION,
	);
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: /Start encoding$/ }),
		).toBeEnabled(),
	);
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submission = apiFetch.mock.calls.find(
		([, init]) => init?.method === "POST",
	);
	expect(
		encodingPlanSchema.parse(JSON.parse(submission?.[1].body).plan),
	).toEqual(encodingPlanSchema.parse(expected));
});
it("clears internal opt-in and its fixed generation mode when the account changes", async () => {
	mockInternalCopy(true);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByRole("textbox", { name: /job name/i });
	fireEvent.change(screen.getByLabelText("Bitmovin account"), {
		target: { value: OTHER_ACCOUNT },
	});
	expect(
		screen.queryByText("Internal evaluation", { selector: "summary" }),
	).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	expect(screen.getByRole("button", { name: /Start encoding$/ })).toBeEnabled();
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submission = apiFetch.mock.calls.find(
		([, init]) => init?.method === "POST",
	);
	const submitted = JSON.parse(submission?.[1].body).plan;
	expect(submitted.internal).toBeUndefined();
	expect(submitted.generation.encodingMode).not.toBe("SMART_PASS");
	expect(submitted.bitmovin.accountId).toBe(OTHER_ACCOUNT);
});

it("integrates HEVCv2 in Ladder and keeps a deliberately disabled BCF override disabled after edits", async () => {
	mockInternalCopy(true);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByRole("textbox", { name: /job name/i });
	expect(screen.queryByText("Internal evaluation")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	fireEvent.click(screen.getByRole("checkbox", { name: "BCF override" }));
	expect(screen.queryByLabelText("BCF version")).toBeNull();
	expect(countVodPlanIssues(/HEVCv2 requires every video rung/)).toBe(1);
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	expect(screen.getAllByLabelText("Codec")[0]).toHaveValue("H265V2");
	fireEvent.change(screen.getByLabelText("Video 1 bitrate"), {
		target: { value: "450000" },
	});
	expect(countVodPlanIssues(/HEVCv2 requires every video rung/)).toBe(1);
	fireEvent.click(
		screen.getByRole("button", { name: "HEVCv2 settings in Encoding" }),
	);
	expect(
		screen.getByRole("checkbox", { name: "BCF override" }),
	).not.toBeChecked();
	fireEvent.click(screen.getByRole("checkbox", { name: "BCF override" }));
	expect(screen.getByLabelText("BCF version")).toHaveValue(
		INTERNAL_HEVC_V2_BCF_VERSION,
	);
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	expect(screen.getByRole("button", { name: /Start encoding$/ })).toBeEnabled();
});
it("can clear a legacy override without selecting an unrelated codec", async () => {
	const raw = mockInternalCopy(true, false, sourceState);
	const key = draftKey(
		["org", "user"],
		"vod",
		`job:${ID}:${draftFingerprint(raw)}`,
	);
	writeWizardDraft(
		key,
		"vod",
		{ ...sourceState, internal: internalState.internal },
		5,
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	const override = await screen.findByRole("checkbox", {
		name: "BCF override",
	});
	expect(override).toBeChecked();
	expect(override).toHaveAccessibleDescription(/No video uses HEVCv2/);
	expect(countVodPlanIssues(/HEVCv2 requires every video rung/)).toBe(1);
	fireEvent.click(override);
	expect(screen.queryByRole("checkbox", { name: "BCF override" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	const [codec] = screen.getAllByLabelText("Codec");
	if (!codec) throw new Error("video codec control");
	fireEvent.change(codec, { target: { value: "H265V2" } });
	expect(countVodPlanIssues(/HEVCv2 requires every video rung/)).toBe(0);
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	expect(screen.getByRole("button", { name: /Start encoding$/ })).toBeEnabled();
});

it("keeps pinned encoder and BCF versions independent through edits and submission", async () => {
	mockInternalCopy(true);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByRole("textbox", { name: /job name/i });
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	expect(screen.getByRole("checkbox", { name: "BCF override" })).toBeChecked();
	fireEvent.click(screen.getByRole("button", { name: "1. Basics" }));
	fireEvent.change(screen.getByLabelText("Encoder version"), {
		target: { value: "BETA" },
	});
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	expect(screen.getByLabelText("BCF version")).toHaveValue(
		INTERNAL_HEVC_V2_BCF_VERSION,
	);
	fireEvent.click(screen.getByRole("button", { name: "1. Basics" }));
	fireEvent.change(screen.getByLabelText("Encoder version"), {
		target: { value: "PINNED" },
	});
	fireEvent.change(screen.getByLabelText("Pinned encoder version"), {
		target: { value: "2.325.0" },
	});
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	fireEvent.change(screen.getByLabelText("BCF version"), {
		target: { value: "v2.325.0-462-test" },
	});
	fireEvent.click(screen.getByRole("button", { name: "1. Basics" }));
	expect(screen.getByLabelText("Pinned encoder version")).toHaveValue(
		"2.325.0",
	);
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submitted = JSON.parse(
		apiFetch.mock.calls.find(([, init]) => init?.method === "POST")?.[1].body,
	).plan;
	expect(submitted.bitmovin.encoderVersion).toBe("2.325.0");
	expect(submitted.internal.hevcV2.bcfVersion).toBe("v2.325.0-462-test");
});

it.each([
	{ kind: "MP4" as const, extraSegments: false, warning: false },
	{ kind: "FMP4" as const, extraSegments: false, warning: true },
	{ kind: "MP4" as const, extraSegments: true, warning: true },
])("warns only for actual segmented outputs without manifests: $kind extra=$extraSegments", async ({
	kind,
	extraSegments,
	warning,
}) => {
	const standalone = buildPlan({
		...sourceState,
		videos: [
			{
				codec: "H264",
				height: 360,
				bitrate: 300000,
				muxing: { kind, filename: "video.mp4" },
			},
		],
		audios: extraSegments ? sourceState.audios : [],
		manifests: { hls: false, dash: false },
	});
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}`
			? { name: "MP4 test", plan: standalone }
			: [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByRole("textbox", { name: /job name/i });
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	expect(screen.queryByText(/without a playable playlist/i) !== null).toBe(
		warning,
	);
	expect(screen.getByRole("button", { name: /Start encoding$/ })).toBeEnabled();
});

it("submits per-rendition mode and clears the old job-wide mode", async () => {
	const selected = buildPlan({
		...sourceState,
		videos: [{ codec: "H265", height: 360, bitrate: 300000 }],
		startOptions: { encodingMode: "TWO_PASS" },
	});
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}` ? { plan: selected } : [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	await screen.findByRole("textbox", { name: /job name/i });
	fireEvent.click(screen.getByRole("button", { name: "3. Ladder" }));
	fireEvent.change(screen.getByLabelText("Encoding mode"), {
		target: { value: "SINGLE_PASS" },
	});
	fireEvent.click(screen.getByRole("button", { name: "6. Encoding" }));
	expect(screen.getByLabelText("Encoding mode")).toBeDisabled();
	expect(screen.getByLabelText("Encoding mode")).toHaveValue("");
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submitted = JSON.parse(
		apiFetch.mock.calls.find(([, init]) => init?.method === "POST")?.[1].body,
	).plan;
	expect(submitted.generation.encodingMode).toBeUndefined();
	expect(submitted.renditions[0].encodingMode).toBe("SINGLE_PASS");
});

// Provider-accepted combinations must remain editable after persistence, not
// only plans produced by buildPlan (which hides inverse-mapping defects).
it.each([
	["video filters/subtitles and MP4 + fMP4", p1VideoCopy],
	["AudioMix and multi-track MP4", p1AudioCopy],
])("copies %s into the form and preserves the submitted plan", async (_, raw) => {
	const saved = encodingPlanSchema.parse(raw);
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}` ? { name: saved.name, plan: saved } : [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	const name = await screen.findByRole("textbox", { name: /job name/i });
	expect(name).toHaveValue(saved.name);
	if (raw === p1VideoCopy) {
		fireEvent.click(screen.getByRole("button", { name: /^3\. Ladder$/ }));
		const extras = screen.getAllByText("Placement & extras")[0];
		if (!extras) throw new Error("Video extras control missing");
		fireEvent.click(extras);
		const width = screen.getByLabelText("Width (px)");
		expect(width).toHaveValue(640);
		fireEvent.change(width, { target: { value: "800" } });
		expect(width).toHaveValue(800);
		fireEvent.click(screen.getByRole("button", { name: /^1\. Basics$/ }));
	}
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	fireEvent.change(screen.getByRole("textbox", { name: /job name/i }), {
		target: { value: "Edited media copy" },
	});
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submitted = JSON.parse(
		apiFetch.mock.calls.find(([, init]) => init?.method === "POST")?.[1].body,
	).plan;
	expect(encodingPlanSchema.parse(submitted)).toEqual({
		...saved,
		name: "Edited media copy",
		renditions: saved.renditions.map((row, index) =>
			raw === p1VideoCopy && index === 0 ? { ...row, width: 800 } : row,
		),
	});
});

it.each([
	["encoded/original-job", "encoded/new-job/"],
	["encoded/custom-destination", "encoded/custom-destination/"],
])("renames generated copied output %s and preserves manual destinations", async (basePath, expectedBase) => {
	const copiedPlan = buildPlan({
		...sourceState,
		name: "original-job",
		output: { ...sourceState.output, basePath },
	});
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}` ? { plan: copiedPlan } : [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	fireEvent.change(await screen.findByRole("textbox", { name: /job name/i }), {
		target: { value: "new-job" },
	});
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const call = apiFetch.mock.calls.find(([, init]) => init?.method === "POST");
	const submitted = JSON.parse(call?.[1].body).plan;
	expect(submitted.manifests[0].destination.path).toBe(expectedBase);
	expect(
		submitted.muxings.every((muxing: { destination: { path: string } }) =>
			muxing.destination.path.startsWith(expectedBase),
		),
	).toBe(true);
});

it.each([
	false,
	true,
])("replaces a protected HTTPS source and recovers a legacy copy draft if present (%s)", async (legacy) => {
	const first = sourceState.inputFiles[0];
	if (!first) throw new Error("Missing input file");
	const remote = {
		...sourceState,
		inputFiles: [
			{
				...first,
				kind: "HTTPS" as const,
				credentialId: "",
				bucket: "media.example",
				path: "original.mp4?ticket=PRIVATE_FIXTURE",
			},
		],
	};
	const releasedPlan = buildPlan(remote);
	const remotePlan = encodingPlanSchema.parse(releasedPlan);
	if (legacy) {
		writeWizardDraft(
			draftKey(
				["org", "user"],
				"vod",
				`job:${ID}:${draftFingerprint(releasedPlan)}`,
			),
			"vod",
			{
				...remote,
				name: "Recovered editorial change",
			},
			0,
		);
		writeWizardDraft(
			draftKey(
				["elsewhere", "user"],
				"vod",
				`job:${ID}:${draftFingerprint(releasedPlan)}`,
			),
			"vod",
			{
				...remote,
				name: "Other organization draft",
			},
			0,
		);
	}
	const projected = {
		...remotePlan,
		ingest: remotePlan.ingest.map((row) => ({ ...row, inputPath: "" })),
		withheldSourcePaths: [
			remotePlan.ingest.map((_, index) => ({
				collection: "ingest",
				index,
				field: "inputPath",
			})),
		],
	};
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/encoding-jobs/${ID}` ? { plan: projected } : [],
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	const field = await screen.findByLabelText(
		remotePlan.ingest.map((row) => row.key).join(" / "),
	);
	expect(
		screen.getByRole("button", { name: /use replacement/i }),
	).toBeDisabled();
	expect(screen.queryByRole("button", { name: /start encoding/i })).toBeNull();
	fireEvent.change(field, { target: { value: "copy/replaced.mp4" } });
	fireEvent.click(screen.getByRole("button", { name: /use replacement/i }));
	const name = await screen.findByRole("textbox", { name: /job name/i });
	if (legacy) {
		fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
		expect(name).toHaveValue("Recovered editorial change");
	}
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/ }));
	fireEvent.click(screen.getByRole("button", { name: /start encoding$/i }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submission = apiFetch.mock.calls.find(
		([, init]) => init?.method === "POST",
	);
	if (!submission) throw new Error("Missing copied job submission");
	expect(encodingPlanSchema.parse(JSON.parse(submission[1].body).plan)).toEqual(
		encodingPlanSchema.parse({
			...remotePlan,
			...(legacy && { name: "Recovered editorial change" }),
			ingest: remotePlan.ingest.map((row) => ({
				...row,
				inputPath: "copy/replaced.mp4",
			})),
		}),
	);
});

it.each([
	"THREE_PASS",
	"TWO_PASS",
] as const)("preserves ordinary H.265 job mode %s when trying both HEVCv2 profiles before editing any rung", async (encodingMode) => {
	const normal: WizardState = {
		...sourceState,
		encoderVersion: "3.0.0",
		videos: [{ codec: "H265", height: 360, bitrate: 300000 }],
		startOptions: { encodingMode },
	};
	const raw = mockInternalCopy(true, false, normal);
	const key = draftKey(
		["org", "user"],
		"vod",
		`job:${ID}:${draftFingerprint(raw)}`,
	);
	writeWizardDraft(
		key,
		"vod",
		{ ...normal, internal: internalState.internal },
		5,
	);
	renderWithQuery(<CopyVodJob source={ID} />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	const profile = await screen.findByRole("combobox", { name: "HEVCv2" });
	for (const value of ["default", "override"]) {
		fireEvent.change(profile, { target: { value } });
		expect(profile).toHaveValue(value);
	}
	fireEvent.change(profile, { target: { value: "off" } });
	expect(screen.queryByRole("combobox", { name: "HEVCv2" })).toBeNull();
	expect(screen.getByLabelText("Encoding mode")).toHaveValue(encodingMode);
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	fireEvent.click(screen.getByRole("button", { name: /Start encoding$/ }));
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const submission = apiFetch.mock.calls.find(
		([, init]) => init?.method === "POST",
	);
	const plan = JSON.parse(submission?.[1].body).plan;
	expect(plan.generation.encodingMode).toBe(encodingMode);
	expect(plan.internal).toBeUndefined();
});
