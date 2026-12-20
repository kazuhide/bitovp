import { readFileSync } from "node:fs";
import { join } from "node:path";
import { liveChannelPlanSchema } from "@bitovp/core";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftKey, writeWizardDraft } from "@/lib/wizard-draft";
import { renderWithQuery } from "@/test/render";
import { DEFAULT_LIVE_WIZARD_STATE } from "./build-live-plan";
import { planToLiveWizardState } from "./live-plan-to-wizard";
import { LiveWizard } from "./live-wizard";

const { apiFetch, push } = vi.hoisted(() => ({
	apiFetch: vi.fn(),
	push: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) =>
		String(args[0]).startsWith("/api/live/rtmp-inputs?")
			? Promise.resolve({
					items: [{ id: "00000000-0000-4000-8000-000000000001" }],
					totalCount: 1,
				})
			: apiFetch(...args),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push, replace: vi.fn() }),
}));
const fixture = JSON.parse(
	readFileSync(
		join(
			__dirname,
			"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
		),
		"utf8",
	),
);
function plan() {
	return {
		...structuredClone(fixture),
		bitmovin: {
			...fixture.bitmovin,
			accountId: "33333333-3333-4333-8333-333333333333",
		},
	};
}
const operatorSession = {
	mode: "users",
	configured: true,
	authenticated: true,
	role: "OPERATOR",
	effectiveUserId: "user",
	organizationId: "org",
	isImpersonating: false,
};
afterEach(() => vi.useRealTimers());
beforeEach(() => {
	localStorage.clear();
	vi.clearAllMocks();
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/presets"
			? { id: "saved", name: "Reusable Live" }
			: url === "/api/auth/session"
				? operatorSession
				: [],
	);
});
function load(raw: unknown) {
	fireEvent.click(screen.getByRole("button", { name: /Import plan JSON/ }));
	fireEvent.change(screen.getByLabelText("Live channel plan JSON"), {
		target: { value: JSON.stringify(raw) },
	});
	fireEvent.click(screen.getByRole("button", { name: "Load plan" }));
}
it.each([
	"import",
	"draft",
] as const)("clears a DRM object ACL before switching Azure back to S3 (%s)", async (source) => {
	const raw = plan();
	const azureCredentialId = "11111111-1111-4111-8111-111111111111";
	const drmCredentialId = "22222222-2222-4222-8222-222222222222";
	raw.drm = [
		{
			key: "protected-video",
			kind: "CENC",
			credentialId: drmCredentialId,
			muxingKey: "v1080",
			kid: "02".repeat(16),
			destination: {
				outputKey: "origin",
				path: "protected/video",
				acl: "PUBLIC_READ",
			},
		},
	];
	const credentials = [
		{
			id: raw.outputs[0].credentialId,
			label: "Synthetic S3",
			provider: "AWS_S3",
		},
		{ id: azureCredentialId, label: "Synthetic Azure", provider: "AZURE_BLOB" },
		{ id: drmCredentialId, label: "Synthetic DRM", provider: "DRM_CENC" },
	];
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? operatorSession
			: url === "/api/credentials"
				? credentials
				: [],
	);
	if (source === "draft") {
		const state = planToLiveWizardState(liveChannelPlanSchema.parse(raw));
		const key = draftKey(["org", "user"], "live", "new");
		writeWizardDraft(
			key,
			"live",
			{
				...state,
				output: {
					...state.output,
					kind: "AZURE",
					credentialId: azureCredentialId,
				},
			},
			4,
		);
		expect(localStorage.getItem(key)).toContain("PUBLIC_READ");
	}
	renderWithQuery(<LiveWizard />);
	if (source === "import") {
		load(raw);
		await screen.findByRole("textbox", { name: "Channel name" });
	} else {
		fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	}
	const output = screen.getByRole("button", { name: /^4\. Output/ });
	const packaging = screen.getByRole("button", { name: /^5\. Packaging/ });
	fireEvent.click(packaging);
	if (source === "import") {
		expect(screen.getByLabelText("Output access")).toHaveValue("PUBLIC_READ");
		fireEvent.click(output);
		await screen.findByRole("option", { name: /Synthetic Azure/ });
		fireEvent.change(screen.getByLabelText("Credential"), {
			target: { value: azureCredentialId },
		});
		fireEvent.click(packaging);
	}
	expect(screen.queryByLabelText("Output access")).toBeNull();
	fireEvent.click(output);
	fireEvent.change(screen.getByLabelText("Credential"), {
		target: { value: raw.outputs[0].credentialId },
	});
	fireEvent.click(packaging);
	expect(screen.getByLabelText("Output access")).not.toHaveValue("PUBLIC_READ");
});

it("saves and submits an edited multi-output import without dropping later resources", async () => {
	const raw = plan();
	raw.renditions[0].hlsVariantUri = "main-video.m3u8";
	raw.outputs.push(
		...[1, 2, 3].map((number) => ({
			...raw.outputs[0],
			key: `mirror-${number}`,
			bucket: `mirror-${number}`,
			name: `Mirror ${number}`,
		})),
	);
	raw.deliveryMirrors = [1, 2, 3].map((number) => ({
		outputKey: `mirror-${number}`,
	}));
	const firstHls = raw.liveManifests.find(
		(manifest: { kind: string }) => manifest.kind === "HLS",
	);
	raw.liveManifests.push(
		...[2, 3].map((number) => ({
			...firstHls,
			key: `hls-${number}`,
			name: `HLS ${number}`,
			destination: {
				...firstHls.destination,
				path: `manual/hls-${number}`,
				acl: number === 2 ? "PRIVATE" : undefined,
			},
		})),
	);
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return operatorSession;
		if (url === "/api/credentials")
			return [
				{
					id: raw.outputs[0].credentialId,
					label: "Synthetic storage",
					provider: "AWS_S3",
				},
			];
		if (url === "/api/presets")
			return { id: "saved", name: "Multiple outputs" };
		if (url === "/api/live-channels")
			return { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9" };
		return [];
	});
	renderWithQuery(<LiveWizard />);
	load(raw);
	const name = await screen.findByRole("textbox", { name: "Channel name" });
	fireEvent.change(name, { target: { value: "Edited multiple outputs" } });
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review/ }));
	fireEvent.click(
		await screen.findByRole("button", { name: "Save as template" }),
	);
	const dialog = screen.getByRole("dialog");
	fireEvent.change(within(dialog).getByLabelText("Template name"), {
		target: { value: "Multiple outputs" },
	});
	fireEvent.click(
		within(dialog).getByRole("button", { name: "Save as template" }),
	);
	await screen.findByText(/Saved as template/);
	const create = screen.getByRole("button", { name: "Create live channel" });
	await waitFor(() => expect(create).toBeEnabled());
	fireEvent.click(create);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(
			"/live/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9",
		),
	);
	const posts = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(posts.map(([url]) => url)).toEqual([
		"/api/presets",
		"/api/live-channels",
	]);
	for (const [, init] of posts)
		expect(liveChannelPlanSchema.parse(JSON.parse(init.body).plan)).toEqual(
			liveChannelPlanSchema.parse({ ...raw, name: "Edited multiple outputs" }),
		);
});
it("imports into editable wizard and saves edited plan separately without creating a channel", async () => {
	renderWithQuery(<LiveWizard />);
	load(plan());
	await act(async () => {});
	const name = screen.getByRole("textbox", { name: "Channel name" });
	expect(name).toHaveValue(fixture.name);
	fireEvent.change(name, { target: { value: "Edited imported Live" } });
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review/ }));
	fireEvent.click(
		await screen.findByRole("button", { name: "Save as template" }),
	);
	const dialog = screen.getByRole("dialog");
	fireEvent.change(within(dialog).getByLabelText("Template name"), {
		target: { value: "Reusable Live" },
	});
	fireEvent.click(
		within(dialog).getByRole("button", { name: "Save as template" }),
	);
	await screen.findByText(/Saved as template/);
	const posts = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(posts).toHaveLength(1);
	expect(posts[0]?.[0]).toBe("/api/presets");
	expect(JSON.parse(posts[0]?.[1].body)).toMatchObject({
		kind: "LIVE_PLAN",
		plan: { name: "Edited imported Live" },
	});
});
it.each([
	"discard",
	"submit",
	"form",
])("isolates a JSON schedule and retains the stop across editing (%s)", async (action) => {
	const raw = plan();
	raw.muxings[0].name = "Imported muxing";
	raw.start.autoShutdown = { streamTimeoutMinutes: 10 };
	const previous = apiFetch.getMockImplementation();
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) =>
		url === "/api/live-channels"
			? { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9" }
			: previous?.(url, init),
	);
	renderWithQuery(<LiveWizard />);
	const review = () =>
		fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	const field = (key: string) =>
		document.getElementById(key) as HTMLInputElement;
	const enable = () => fireEvent.click(field("lw-schedule-enabled"));
	const fill = (key: string, value: string) =>
		fireEvent.change(field(key), { target: { value } });
	review();
	enable();
	fill("sch-end", "2038-01-01T12:00");
	load(raw);
	await screen.findByRole("button", { name: "Edit JSON" });
	expect(field("lw-schedule-enabled")).not.toBeChecked();
	enable();
	fill("sch-up", "2038-01-02T10:00");
	fill("sch-start", "2038-01-02T10:05");
	fill("sch-end", "2038-01-02T10:30");
	fireEvent.click(screen.getByRole("button", { name: "Edit JSON" }));
	raw.start.autoShutdown.streamTimeoutMinutes = 90;
	if (action === "form") delete raw.muxings[0].name;
	fireEvent.change(screen.getByLabelText("Live channel plan JSON"), {
		target: { value: JSON.stringify(raw) },
	});
	fireEvent.click(screen.getByRole("button", { name: "Load plan" }));
	if (action === "form") {
		await screen.findByLabelText("Channel name");
		review();
	} else await screen.findByRole("button", { name: "Edit JSON" });
	expect(field("lw-schedule-enabled")).toBeChecked();
	expect(field("sch-end").value).toBe("2038-01-02T10:30");
	if (action === "discard") {
		fireEvent.click(screen.getByRole("button", { name: "Discard import" }));
		expect(field("sch-end").value).toBe("2038-01-01T12:00");
		load(raw);
		await screen.findByRole("button", { name: "Edit JSON" });
		expect(field("lw-schedule-enabled")).not.toBeChecked();
	} else if (action === "submit") {
		const create = screen.getByRole("button", {
			name: "Create channel (imported plan)",
		});
		await waitFor(() => expect(create).toBeEnabled());
		fireEvent.click(create);
		await waitFor(() => expect(push).toHaveBeenCalled());
		const write = apiFetch.mock.calls.find(
			([url, init]) => url === "/api/live-channels" && init?.method === "POST",
		);
		expect(JSON.parse(write?.[1].body).schedule.programEndAt).toBe(
			new Date("2038-01-02T10:30").toISOString(),
		);
	}
});

it("keeps repeated rendition keys in the JSON editor for repair", async () => {
	const raw = plan();
	raw.renditions.splice(2, 0, { ...raw.renditions[1] });
	raw.muxings.splice(2, 0, { ...raw.muxings[1] });
	renderWithQuery(<LiveWizard />);
	fireEvent.click(screen.getByRole("button", { name: "8. Review" }));
	load(raw);
	const preview = screen.getByTestId("live-plan-preview");
	expect(within(preview).getByText(/Duplicate key.*renditions/)).toBeVisible();
	const edit = await screen.findByRole("button", { name: "Edit JSON" });
	fireEvent.click(edit);
	const field = screen.getByLabelText<HTMLTextAreaElement>(
		"Live channel plan JSON",
	);
	expect(JSON.parse(field.value)).toEqual(raw);
});

it("retains unrepresented options in raw import and exposes JSON editing without creating a channel", async () => {
	const raw = plan();
	raw.muxings[0].name = "Custom container name unsupported by form";
	renderWithQuery(<LiveWizard />);
	load(raw);
	await act(async () => {});
	expect(screen.queryByRole("textbox", { name: "Channel name" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Edit JSON" }));
	expect(screen.getByLabelText("Live channel plan JSON")).toHaveValue(
		JSON.stringify(raw, null, 2),
	);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it("keeps an unresolved output editable as the exact imported JSON", async () => {
	const raw = plan();
	raw.muxings[0].destination.outputKey = "missing-output";
	expect(liveChannelPlanSchema.safeParse(raw).success).toBe(true);
	renderWithQuery(<LiveWizard />);
	load(raw);
	await act(async () => {});
	expect(screen.queryByRole("textbox", { name: "Channel name" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Edit JSON" }));
	expect(screen.getByLabelText("Live channel plan JSON")).toHaveValue(
		JSON.stringify(raw, null, 2),
	);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it("keeps a valid MoQ plan with a relay-root path submittable through expert JSON", async () => {
	const raw = plan();
	const credentialId = "00000000-0000-4000-8000-000000000002";
	raw.outputs = [
		{
			key: "relay",
			kind: "MOQ",
			credentialId,
			name: "MoQ relay",
			trackNamespace: ["interop", "event-20261117"],
			draftVersion: "DRAFT_18",
		},
	];
	raw.liveManifests = [];
	raw.start.encodingOption = "CUSTOM";
	raw.muxings = raw.muxings.map(
		(muxing: { destination: object }, index: number) => ({
			...muxing,
			segmentLength: 1,
			destination: {
				...muxing.destination,
				...(index === 1 ? { path: "" } : {}),
				outputKey: "relay",
			},
		}),
	);
	expect(liveChannelPlanSchema.safeParse(raw).success).toBe(true);
	let finishCheck!: (value: unknown) => void;
	const check = new Promise((resolve) => {
		finishCheck = resolve;
	});
	apiFetch.mockImplementation(async (url: string) => {
		if (url.startsWith("/api/live-channels/moq-readiness?")) return check;
		if (url === "/api/auth/session") return operatorSession;
		if (url === "/api/credentials")
			return [{ id: credentialId, provider: "MOQ", label: "MoQ evaluation" }];
		if (url === "/api/live-channels")
			return { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9" };
		return [];
	});
	renderWithQuery(<LiveWizard />);
	load(raw);
	expect(
		screen.getByText("muxings[1].destination.path", { selector: "code" }),
	).toBeVisible();
	expect(screen.getByText(/^Use an output subdirectory without/)).toBeVisible();
	expect(screen.queryByRole("textbox", { name: "Channel name" })).toBeNull();
	expect(screen.getByText(raw.name, { selector: "dd" })).toBeVisible();
	expect(screen.getByText("MoQ relay", { selector: "dd" })).toBeVisible();
	const create = await screen.findByRole("button", {
		name: "Create channel (imported plan)",
	});
	expect(create).toBeDisabled();
	expect(
		screen.getByText("Checking MoQ preview settings…"),
	).toBeInTheDocument();
	const readiness = apiFetch.mock.calls.find(([url]) =>
		String(url).startsWith("/api/live-channels/moq-readiness?"),
	);
	expect(
		new URL(readiness?.[0], "https://app.example").searchParams.toString(),
	).toBe(
		new URLSearchParams({
			credentialId,
			draftVersion: "DRAFT_18",
			namespaceComponents: "2",
		}).toString(),
	);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	await act(async () => {
		finishCheck({
			status: "publisher-only",
			issues: ["namespace-unsupported"],
		});
	});
	expect(await screen.findByText("Publishing only")).toBeInTheDocument();
	await waitFor(() => expect(create).toBeEnabled());
	fireEvent.click(create);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(
			"/live/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9",
		),
	);
	const posts = apiFetch.mock.calls.filter(
		([url, init]) => url === "/api/live-channels" && init?.method === "POST",
	);
	expect(posts).toHaveLength(1);
	expect(JSON.parse(posts[0]?.[1].body).plan).toEqual(raw);
});

it.each([
	"OPUS",
	"AV1",
	"H264",
] as const)("keeps a schema-valid unrepresented %s import available in the raw JSON editor", async (codec) => {
	const raw = plan();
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
	renderWithQuery(<LiveWizard />);
	load(raw);
	await act(async () => {});
	expect(screen.queryByRole("textbox", { name: "Channel name" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Edit JSON" }));
	expect(screen.getByLabelText("Live channel plan JSON")).toHaveValue(
		JSON.stringify(raw, null, 2),
	);
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});

it.each([
	true,
	false,
])("saves a valid raw import without dropping options or injecting an empty account (account=%s)", async (hasAccount) => {
	const raw = plan();
	if (!hasAccount) delete raw.bitmovin.accountId;
	raw.muxings[0].name = "Keep custom muxing name";
	renderWithQuery(<LiveWizard />);
	load(raw);
	expect(await screen.findByText("muxings[0].name")).toBeVisible();
	fireEvent.click(
		await screen.findByRole("button", { name: "Save as template" }),
	);
	fireEvent.click(
		within(screen.getByRole("dialog")).getByRole("button", {
			name: "Save as template",
		}),
	);
	await screen.findByText(/Saved as template/);
	const posts = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(posts).toHaveLength(1);
	expect(posts[0]?.[0]).toBe("/api/presets");
	expect(JSON.parse(posts[0]?.[1].body).plan).toEqual(raw);
});

it("excludes mapped JSON imports from unrelated new-channel browser drafts", async () => {
	const key = draftKey(["org", "user"], "live", "new");
	writeWizardDraft(
		key,
		"live",
		{ ...DEFAULT_LIVE_WIZARD_STATE, name: "Unrelated draft" },
		0,
	);
	const existing = localStorage.getItem(key);
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session"
			? {
					mode: "users",
					configured: true,
					authenticated: true,
					role: "OPERATOR",
					effectiveUserId: "user",
					organizationId: "org",
					isImpersonating: false,
				}
			: url === "/api/live-channels"
				? { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9" }
				: [],
	);
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("button", { name: "Restore" });
	load(plan());
	expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
	const unrepresented = plan();
	unrepresented.muxings[0].name = "Second import: raw only";
	load(unrepresented);
	fireEvent.click(screen.getByRole("button", { name: "Discard import" }));
	expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
	vi.useFakeTimers();
	fireEvent.change(screen.getByRole("textbox", { name: "Channel name" }), {
		target: { value: "Imported edit" },
	});
	await act(async () => vi.advanceTimersByTime(400));
	expect(localStorage.getItem(key)).toBe(existing);
	vi.useRealTimers();
	fireEvent.click(screen.getByRole("button", { name: /^8\. Review/ }));
	const create = screen.getByRole("button", { name: "Create live channel" });
	await waitFor(() => expect(create).toBeEnabled());
	fireEvent.click(create);
	await waitFor(() =>
		expect(push).toHaveBeenCalledWith(
			"/live/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9",
		),
	);
	expect(localStorage.getItem(key)).toBe(existing);
});

it.each([
	["VIEWER", false],
	["VIEWER", true],
	["failed-session", false],
	["failed-session", true],
] as const)("hides template saving for %s after import (raw=%s)", async (access, rawMode) => {
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") {
			if (access === "failed-session") throw new Error("session unavailable");
			return { ...operatorSession, role: "VIEWER" };
		}
		return [];
	});
	const raw = plan();
	if (rawMode) raw.muxings[0].name = "Keep unrepresented container name";
	const view = renderWithQuery(<LiveWizard />);
	load(raw);
	if (!rawMode)
		fireEvent.click(screen.getByRole("button", { name: /^8\. Review/ }));
	await waitFor(() =>
		expect(view.client.getQueryState(["auth", "session"])?.status).toBe(
			access === "failed-session" ? "error" : "success",
		),
	);
	expect(screen.queryByRole("button", { name: "Save as template" })).toBeNull();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});
