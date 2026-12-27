import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "@/app/live/new/build-live-plan";
import { LiveWizard } from "@/app/live/new/live-wizard";
import { EMPTY_SCHEDULE_DRAFT } from "@/app/live/new/schedule-section";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "@/app/vod/new/build-plan";
import { VodWizard } from "@/app/vod/new/wizard";
import {
	OPERATOR_SESSION,
	renderWithOperatorSession as renderWithQuery,
} from "@/test/render";
import { canonicalCreateRequestJson } from "./creation-submission-contract";
import { creationIntentDigest, sha256 } from "./creation-submission-digest";
import {
	draftFingerprint,
	draftKey,
	readWizardDraft,
	writeWizardDraft,
} from "./wizard-draft";

const { apiFetch, push, replace } = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	push: vi.fn(),
	replace: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }));
vi.mock("./auth/use-session", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useSession: () => ({
		status: "success",
		isFetchedAfterMount: true,
		isFetching: false,
		data: {
			mode: "users",
			configured: true,
			authenticated: true,
			loginKind: "password-form",
			organizationId: "org",
			effectiveUserId: "user",
			role: "OPERATOR",
		},
	}),
}));
const credentialId = "44444444-4444-4444-8444-444444444444";
const accountId = "33333333-3333-4333-8333-333333333333";
const vod = {
	...DEFAULT_WIZARD_STATE,
	name: "Saved VOD",
	accountId,
	inputFiles: [
		{
			key: "main",
			inputKey: "main",
			kind: "S3" as const,
			credentialId,
			bucket: "synthetic",
			path: "input.mp4",
		},
	],
	output: {
		...DEFAULT_WIZARD_STATE.output,
		credentialId,
		bucket: "synthetic",
		basePath: "output",
	},
};
beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	vi.clearAllMocks();
	apiFetch.mockImplementation(async (url: string) =>
		url.startsWith("/api/live/rtmp-inputs?")
			? {
					items: [
						{ id: "00000000-0000-4000-8000-000000000003", name: "Studio" },
					],
					totalCount: 1,
				}
			: url === "/api/auth/session"
				? OPERATOR_SESSION
				: url === "/api/credentials"
					? [{ id: credentialId, label: "Storage", provider: "AWS_S3" }]
					: url === "/api/bitmovin-accounts"
						? [{ id: accountId, name: "Account" }]
						: [],
	);
});
it("VOD restores manually, retains failed submissions, and clears on success before a pending save", async () => {
	const key = draftKey(["org", "user"], "vod", "new");
	writeWizardDraft(key, "vod", vod, 7);
	let succeed!: (job: { id: string }) => void;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (init?.method === "POST") throw new Error("failed submission");
		return url === "/api/credentials"
			? [{ id: credentialId, label: "Storage", provider: "AWS_S3" }]
			: url === "/api/bitmovin-accounts"
				? [{ id: accountId, name: "Account" }]
				: [];
	});
	renderWithQuery(<VodWizard />);
	expect(screen.getByLabelText(/job name/i)).toHaveValue("");
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	const submit = await screen.findByRole("button", {
		name: /^Start encoding$/i,
	});
	await waitFor(() => expect(submit).toBeEnabled());
	fireEvent.click(submit);
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	expect(readWizardDraft(key, "vod")?.value.name).toBe("Saved VOD");
	const firstPost = apiFetch.mock.calls.find(
		([, init]) => init?.method === "POST",
	);
	const firstRequestKey = new Headers(firstPost?.[1].headers).get(
		"Idempotency-Key",
	);
	expect(firstRequestKey).toMatch(/^[A-Za-z0-9._:-]{1,200}$/);
	await waitFor(() => expect(submit).toBeEnabled());
	apiFetch.mockImplementation((_url: string, init?: RequestInit) =>
		init?.method === "POST"
			? new Promise((resolve) => {
					succeed = resolve;
				})
			: Promise.resolve([]),
	);
	fireEvent.click(submit);
	await waitFor(() => expect(succeed).toBeTypeOf("function"));
	const retriedPost = apiFetch.mock.calls
		.filter(([, init]) => init?.method === "POST")
		.at(-1);
	expect(new Headers(retriedPost?.[1].headers).get("Idempotency-Key")).toBe(
		firstRequestKey,
	);
	await act(async () =>
		succeed({ id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1" }),
	);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(
			"/vod/jobs/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1",
		),
	);
	await act(async () => new Promise((resolve) => setTimeout(resolve, 350)));
	expect(localStorage.getItem(key)).toBeNull();
});

it("resumes a timeline draft saved at Review through fresh source preparation", async () => {
	const key = draftKey(["org", "user"], "vod", "new");
	const id = "11111111-1111-4111-8111-111111111111";
	writeWizardDraft(
		key,
		"vod",
		{
			...vod,
			inputTimeline: {
				schemaVersion: 1,
				id,
				audioEnabled: false,
				clips: [{ id, sourceKey: "main", inMs: 1000, outMs: 2000 }],
			},
		},
		7,
	);
	renderWithQuery(<VodWizard />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	expect(screen.getByRole("button", { name: /^2\./ })).toHaveAttribute(
		"aria-current",
		"step",
	);
	expect(
		screen.getByRole("region", { name: "Input timeline" }),
	).toBeInTheDocument();
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(
				([url, init]) =>
					url === "/api/vod/input-previews" &&
					init?.method === "POST" &&
					JSON.parse(init.body as string).kind === "PROBE",
			),
		).toBe(true),
	);
});

it.each([
	"FMP4",
	"MP4",
	"PROGRESSIVE_TS",
] as const)("keeps selected %s output settings when timeline editing is enabled and disabled", async (kind) => {
	const key = draftKey(["org", "user"], "vod", "new");
	const audio = vod.audios[0];
	if (!audio) throw new Error("Expected the selected audio rendition");
	const selected: WizardState = {
		...vod,
		videos: [
			{
				height: 720,
				bitrate: 2_000_000,
				muxing:
					kind === "FMP4"
						? { kind, segmentLength: 4, segmentNaming: "custom_%number%.m4s" }
						: { kind, filename: "custom-master", muxedAudioKeys: ["a128"] },
				extraMuxings: [{ kind: "MP4", filename: "second-master.mp4" }],
			},
		],
		audios: [
			{
				...audio,
				bitrate: 128_000,
				muxing: { ownContainer: kind === "FMP4" },
			},
		],
		manifests: { hls: kind === "FMP4", dash: kind === "FMP4" },
	};
	writeWizardDraft(key, "vod", selected, 1);
	const saved = readWizardDraft(key, "vod")?.value;
	if (!saved) throw new Error("Expected the selected output draft");
	const packaging = {
		videos: saved.videos,
		audios: saved.audios,
		manifests: saved.manifests,
	};
	renderWithQuery(<VodWizard />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	fireEvent.click(screen.getByRole("button", { name: "Edit on timeline" }));
	await waitFor(() => {
		const draft = readWizardDraft(key, "vod")?.value;
		expect(draft?.inputTimeline).toBeDefined();
		expect({
			videos: draft?.videos,
			audios: draft?.audios,
			manifests: draft?.manifests,
		}).toEqual(packaging);
	});
	expect(screen.queryByRole("combobox", { name: "File output" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Use ordinary inputs" }));
	await waitFor(() => {
		const draft = readWizardDraft(key, "vod")?.value;
		expect(draft?.inputTimeline).toBeUndefined();
		expect({
			videos: draft?.videos,
			audios: draft?.audios,
			manifests: draft?.manifests,
		}).toEqual(packaging);
	});
});

it("preserves source hydration and manual edits, and refuses an edit draft from a different CAS version", async () => {
	const id = "55555555-5555-4555-8555-555555555555";
	const plan = buildPlan(vod);
	const oldKey = draftKey(["org", "user"], "vod", `edit:${id}:A`);
	writeWizardDraft(oldKey, "vod", { ...vod, name: "Old A" }, 0);
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/presets/${id}`
			? { name: "Template B", body: plan, updatedAt: "B" }
			: [],
	);
	const view = renderWithQuery(<VodWizard editPresetId={id} />);
	const name = await screen.findByLabelText(/job name/i);
	expect(name).toHaveValue("Saved VOD");
	expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
	fireEvent.change(name, { target: { value: "Edited B" } });
	await act(async () => {
		view.client.setQueryData(["user-preset", id], {
			name: "Refresh",
			body: { ...plan, name: "Refresh" },
			updatedAt: "C",
		});
	});
	expect(name).toHaveValue("Edited B");
	expect(replace).not.toHaveBeenCalled();
	view.unmount();
	const copyKey = draftKey(
		["org", "user"],
		"vod",
		`job:${id}:${draftFingerprint(plan)}`,
	);
	writeWizardDraft(copyKey, "vod", { ...vod, name: "Edited copy" }, 0);
	renderWithQuery(<VodWizard copiedJob={{ id, plan }} />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	expect(screen.getByLabelText(/job name/i)).toHaveValue("Edited copy");
});
it("keeps saved Live drafts untouched when restore and autosave are paused", async () => {
	const key = draftKey(["org", "user"], "live", "new");
	const old = writeWizardDraft(
		key,
		"live",
		{ ...DEFAULT_LIVE_WIZARD_STATE, name: "Stored" },
		3,
	);
	renderWithQuery(<LiveWizard draftsPaused />);
	const name = await screen.findByRole("textbox", { name: /channel name/i });
	fireEvent.change(name, { target: { value: "Transient edit" } });
	expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
	expect(localStorage.getItem(key)).toBe(old);
});
it("requires a fresh answer when a released Live draft supplies no S3 mirror intent", async () => {
	const legacy = 'bitovp.wizard-draft:["org","user","live","new"]';
	const output = {
		...DEFAULT_LIVE_WIZARD_STATE.output,
		credentialId,
		bucket: "main",
		basePath: "synthetic",
		publicRead: true,
	};
	localStorage.setItem(
		legacy,
		JSON.stringify({
			version: 2,
			kind: "live",
			savedAt: Date.now(),
			step: 3,
			renditionSettings: "complete",
			advancedOptions: "complete",
			value: {
				name: "Legacy",
				accountId,
				inputKind: "RTMP",
				output,
				mirror: { ...output, bucket: "old-mirror" },
			},
		}),
	);
	renderWithQuery(<LiveWizard />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	const select = await screen.findByLabelText("S3 mirror access");
	expect(select).toHaveValue("");
	fireEvent.click(screen.getByRole("button", { name: /^2\. Sources$/i }));
	fireEvent.change(screen.getByLabelText(/^Stream key$/i), {
		target: { value: "reentered" },
	});
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/i }));
	expect(
		screen.getByRole("button", { name: /^Create live channel$/i }),
	).toBeDisabled();
	expect(
		screen.queryByRole("button", { name: /save as template/i }),
	).toBeNull();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	fireEvent.click(screen.getByRole("button", { name: /^4\. Output$/i }));
	fireEvent.change(screen.getByLabelText("S3 mirror access"), {
		target: { value: "INHERIT" },
	});
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/i }));
	const submit = screen.getByRole("button", { name: /^Create live channel$/i });
	expect(submit).toBeDisabled();
	const confirmation = await screen.findByRole("checkbox", {
		name: /confirm public read/i,
	});
	fireEvent.click(confirmation);
	await waitFor(() => expect(submit).toBeEnabled());
	fireEvent.click(submit);
	await waitFor(() =>
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(true),
	);
	const sent = apiFetch.mock.calls.find(
		([url, init]) => url === "/api/live-channels" && init?.method === "POST",
	);
	expect(JSON.parse(sent?.[1].body)).toMatchObject({
		mode: "confirmPublicLiveMirrors",
		request: { plan: { deliveryMirrors: [{ outputKey: "mirror-1" }] } },
	});
});
it.each([
	"same draft",
	"sibling edit",
] as const)("Live restores safe fields and step, retains an unknown submission and clears only after confirming it (%s)", async (scenario) => {
	const key = draftKey(["org", "user"], "live", "new");
	writeWizardDraft(
		key,
		"live",
		{
			...DEFAULT_LIVE_WIZARD_STATE,
			name: "Saved live",
			// The Live editor projects its schedule even when it is disabled.
			// A receipt is bound to that exact projection, independent of step.
			schedule: EMPTY_SCHEDULE_DRAFT,
			accountId,
			inputKind: "RTMP",
			output: {
				...DEFAULT_LIVE_WIZARD_STATE.output,
				credentialId,
				bucket: "synthetic",
			},
			start: { ...DEFAULT_LIVE_WIZARD_STATE.start, streamKey: "SECRET" },
		},
		5,
	);
	const original = readWizardDraft(key, "live");
	expect(original?.step).toBe(5);
	const originalDigest = await creationIntentDigest([key, original?.value]);
	renderWithQuery(<LiveWizard />);
	expect(screen.getByRole("textbox", { name: /channel name/i })).toHaveValue(
		"",
	);
	await act(async () =>
		fireEvent.click(await screen.findByRole("button", { name: "Restore" })),
	);
	expect(
		screen.getByRole("button", { name: /^6\. Encoding$/i }),
	).toHaveAttribute("aria-current", "step");
	await act(async () =>
		fireEvent.click(screen.getByRole("button", { name: /^2\. Sources$/i })),
	);
	expect(screen.getByLabelText(/^Stream key$/i)).toHaveValue("");
	expect(localStorage.getItem(key)).not.toContain("SECRET");
	fireEvent.change(screen.getByLabelText(/^Stream key$/i), {
		target: { value: "reentered" },
	});
	await act(async () =>
		fireEvent.click(screen.getByRole("button", { name: /^1\. Basics$/i })),
	);
	expect(screen.getByRole("textbox", { name: /channel name/i })).toHaveValue(
		"Saved live",
	);
	await act(async () =>
		fireEvent.click(screen.getByRole("button", { name: /^8\. Review$/i })),
	);
	const submit = screen.getByRole("button", { name: /^Create live channel$/i });
	await waitFor(() => expect(submit).toBeEnabled());
	const readResponse = apiFetch.getMockImplementation();
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/live-channels" && init?.method === "POST")
			throw new Error("failed create");
		return readResponse?.(url, init);
	});
	fireEvent.click(submit);
	await waitFor(() =>
		expect(apiFetch).toHaveBeenCalledWith(
			"/api/live-channels",
			expect.objectContaining({ method: "POST" }),
		),
	);
	await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
	const firstLivePost = apiFetch.mock.calls.find(
		([url, init]) => url === "/api/live-channels" && init?.method === "POST",
	);
	const firstLiveKey = new Headers(firstLivePost?.[1].headers).get(
		"Idempotency-Key",
	);
	expect(firstLiveKey).toMatch(/^[a-f0-9]{64}$/);
	expect(readWizardDraft(key, "live")?.value.name).toBe("Saved live");
	const receipt = JSON.parse(
		sessionStorage.getItem(
			'bitovp.creation-intent:["org","user","live","wizard:new"]',
		) ?? "null",
	);
	expect(receipt?.pending?.[0]?.draftDigest).toBe(originalDigest);
	// Another tab can edit even a disabled schedule during recovery. Its
	// submitted plan would be identical, but the editor state is distinct.
	const sibling =
		scenario === "sibling edit"
			? writeWizardDraft(
					key,
					"live",
					{
						...original?.value,
						schedule: {
							...EMPTY_SCHEDULE_DRAFT,
							programStartLocal: "2032-09-01T20:45",
						},
					},
					5,
				)
			: null;
	if (scenario === "sibling edit") expect(sibling).toBeTruthy();
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) =>
		url === "/api/live-channels" && init?.method === "POST"
			? { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeea" }
			: readResponse?.(url, init),
	);
	expect(submit).toBeDisabled();
	const lookup = await screen.findByRole("button", {
		name: /Check creation result/,
	});
	await waitFor(() => expect(lookup).toBeEnabled());
	fireEvent.click(lookup);
	expect(
		await screen.findByRole("link", { name: "Open the created channel" }),
	).toHaveAttribute("href", "/live/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeea");
	const posts = apiFetch.mock.calls.filter(
		([url, init]) => url === "/api/live-channels" && init?.method === "POST",
	);
	expect(posts).toHaveLength(2);
	const inspection = posts[1]?.[1];
	expect(new Headers(inspection.headers).get("Idempotency-Key")).toBe(
		firstLiveKey,
	);
	expect(JSON.parse(inspection.body)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: await sha256(
			canonicalCreateRequestJson(JSON.parse(firstLivePost?.[1].body)),
		),
	});
	expect(inspection.body).not.toContain("reentered");
	await act(async () => new Promise((resolve) => setTimeout(resolve, 350)));
	if (scenario === "same draft") expect(localStorage.getItem(key)).toBeNull();
	else expect(localStorage.getItem(key)).toBe(sibling);
});
it("keeps a cleared timeout cleared after saving and returning to the same Live copy context", async () => {
	const id = "55555555-5555-4555-8555-555555555555";
	const plan = buildLiveChannelPlan({
		...DEFAULT_LIVE_WIZARD_STATE,
		name: "Copied live",
		accountId,
		inputKind: "RTMP",
		output: {
			...DEFAULT_LIVE_WIZARD_STATE.output,
			credentialId,
			bucket: "synthetic",
		},
		start: {
			...DEFAULT_LIVE_WIZARD_STATE.start,
			streamKey: "fresh",
			autoShutdown: { streamTimeoutMinutes: 5 },
		},
	});
	apiFetch.mockImplementation(async (url: string) =>
		url === `/api/live-channels/${id}` ? { name: "Copied live", plan } : [],
	);
	const first = renderWithQuery(<LiveWizard duplicateFrom={id} />);
	await screen.findByRole("textbox", { name: /channel name/i });
	await act(async () =>
		fireEvent.click(screen.getByRole("button", { name: /^6\./i })),
	);
	const timeout = screen.getByRole("spinbutton", { name: /^Stream timeout/i });
	expect(timeout).toHaveValue(5);
	fireEvent.change(timeout, { target: { value: "" } });
	await act(async () => new Promise((resolve) => setTimeout(resolve, 350)));
	expect(
		localStorage.getItem(
			draftKey(["org", "user"], "live", `from:${id}:${draftFingerprint(plan)}`),
		),
	).not.toBeNull();
	first.unmount();
	renderWithQuery(<LiveWizard duplicateFrom={id} />);
	const restore = await screen.findByRole("button", { name: "Restore" });
	await act(async () => fireEvent.click(restore));
	expect(
		screen.getByRole("spinbutton", { name: /^Stream timeout/i }),
	).toHaveValue(null);
});
