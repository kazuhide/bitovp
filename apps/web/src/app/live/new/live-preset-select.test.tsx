import { webcrypto } from "node:crypto";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { createSubmissionClient } from "@/lib/creation-submission";
import {
	draftKey,
	readWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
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
	vi.stubGlobal("crypto", webcrypto);
	window.history.replaceState(null, "", "/live/new");
	localStorage.clear();
	sessionStorage.clear();
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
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
const key = (context: string) => draftKey(["org", "user"], "live", context);
async function selected(value: string) {
	await waitFor(() => {
		expect(document.getElementById("lw-preset")).toHaveValue(value);
		expect(document.getElementById("lw-preset")).toBeEnabled();
	});
	expect(window.location.pathname + window.location.search).toBe(
		value ? `/live/new?preset=${value}` : "/live/new",
	);
}
it("keeps only one undo, including unsaved program times, and replaces the current URL", async () => {
	const length = window.history.length;
	renderWithQuery(<LiveWizard />);
	const picker = screen.getByRole("combobox", { name: "Delivery preset" });
	expect(within(picker).getAllByRole("option")).toHaveLength(13);
	expect(within(picker).getAllByRole("group")).toHaveLength(3);
	await screen.findByRole("option", { name: "Account" });
	change("lw-name", "Keep edits");
	change("lw-account", accountId);
	change("lw-version", "BETA");
	step("8. Review");
	fireEvent.click(screen.getByRole("checkbox", { name: /Set program times/ }));
	change("sch-start", "2028-03-01T08:00");
	step("1. Basics");
	await act(async () => {
		change("lw-preset", "ott-1080p-abr");
	});
	expect(screen.queryByText(/Could not switch presets/)).toBeNull();
	await selected("ott-1080p-abr");
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(document.getElementById("lw-name")).toHaveValue("Keep edits");
	expect(document.getElementById("lw-account")).toHaveValue(accountId);
	expect(document.getElementById("lw-version")).toHaveValue("STABLE");
	expect(document.getElementById("lw-preset")).toHaveFocus();
	step("8. Review");
	expect(document.getElementById("sch-start")).toBeNull();
	step("1. Basics");
	expect(readWizardDraft(key("new"), "live")?.value.name).toBe("Keep edits");
	change("lw-name", "Second");
	step("Undo");
	await selected("");
	expect(document.getElementById("lw-name")).toHaveValue("Keep edits");
	expect(document.getElementById("lw-version")).toHaveValue("BETA");
	step("8. Review");
	expect(document.getElementById("sch-start")).toHaveValue("2028-03-01T08:00");
	expect(readWizardDraft(key("preset:ott-1080p-abr"), "live")?.value.name).toBe(
		"Second",
	);
	expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
	expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
	expect(push).not.toHaveBeenCalled();
	expect(window.history.length).toBe(length);
	noSubmission();
});

it("switches A to B to C, undoes to B once, then offers A's saved draft", async () => {
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-name", "A");
	change("lw-preset", "mediapackage-v1");
	await selected("mediapackage-v1");
	change("lw-name", "B");
	change("lw-preset", "moq");
	await selected("moq");
	change("lw-name", "C");
	step("Undo");
	await selected("mediapackage-v1");
	expect(document.getElementById("lw-name")).toHaveValue("B");
	expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
	change("lw-preset", "");
	await selected("");
	expect(document.getElementById("lw-name")).toHaveValue("B");
	expect(
		await screen.findByRole("button", { name: "Start fresh" }),
	).toBeVisible();
	step("Restore");
	await screen.findByDisplayValue("A");
	noSubmission();
});

it.each([
	["same", accountId],
	["different", "00000000-0000-4000-8000-000000000604"],
	["removed", "00000000-0000-4000-8000-000000000605"],
	["omitted", undefined],
] as const)("restores a newer draft over Undo without carrying an RTMP key (%s account)", async (scenario, savedAccount) => {
	const api = apiFetch.getMockImplementation();
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/bitmovin-accounts" && scenario === "different"
			? [
					{ id: accountId, label: "Account" },
					{ id: savedAccount, label: "Another account" },
				]
			: api?.(url),
	);
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-account", accountId);
	change("lw-name", "Original form");
	step("2. Sources");
	change("lw-input-kind", "RTMP");
	change("lw-streamkey", "UndoOnlyKey");
	step("1. Basics");
	change("lw-preset", "moq");
	await selected("moq");
	expect(localStorage.getItem(key("new"))).not.toContain("UndoOnlyKey");
	// A second tab replaces the source draft while this tab edits MoQ.
	const saved = writeWizardDraft(
		key("new"),
		"live",
		{
			...newLiveState(),
			inputKind: "RTMP",
			name: "Another tab",
			accountId: savedAccount,
		},
		0,
	);
	step("Undo");
	await selected("");
	expect(document.getElementById("lw-name")).toHaveValue("Original form");
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await screen.findByDisplayValue("Another tab");
	expect(document.getElementById("lw-account")).toHaveValue(savedAccount ?? "");
	if (scenario === "removed")
		expect(document.getElementById("lw-account")).toHaveAttribute(
			"aria-invalid",
			"true",
		);
	expect(localStorage.getItem(key("new"))).toBe(saved);
	step("2. Sources");
	expect(document.getElementById("lw-streamkey")).toHaveValue("");
	noSubmission();
});

it("uses the selected preset's generated folder when a replacement draft lacks its output", async () => {
	renderWithQuery(
		<LiveWizard
			initialPreset="live-archive-mp4"
			initialOutputPrefix="live/initial"
		/>,
	);
	await screen.findByRole("option", { name: "Account" });
	change("lw-preset", "ott-1080p-abr");
	await selected("ott-1080p-abr");
	step("4. Output");
	const folder = document.getElementById("lw-out-base");
	if (!(folder instanceof HTMLInputElement))
		throw new Error("Missing output folder");
	const generated = folder.value;
	expect(generated).toMatch(/^live\/[a-f0-9-]{36}$/);
	change("lw-out-base", "live/edited");
	step("1. Basics");
	change("lw-preset", "moq");
	await selected("moq");
	writeWizardDraft(
		key("preset:ott-1080p-abr"),
		"live",
		{ ...newLiveState("ott-1080p-abr"), output: undefined },
		3,
	);
	step("Undo");
	await selected("ott-1080p-abr");
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await waitFor(() =>
		expect(document.getElementById("lw-out-base")).toHaveValue(generated),
	);
	noSubmission();
});

it("uses fresh generated names, retains an unresolved target immediately on undo", async () => {
	const saved = writeWizardDraft(
		key("preset:moq"),
		"live",
		{ ...newLiveState("moq"), name: "Do not replace" },
		0,
	);
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-preset", "moq");
	await selected("moq");
	await screen.findByRole("button", { name: "Restore" });
	expect(document.getElementById("lw-name")).toHaveValue("MoQ");
	step("Undo");
	await selected("");
	expect(localStorage.getItem(key("preset:moq"))).toBe(saved);
	expect(localStorage.getItem(key("new"))).toBeNull();
	noSubmission();
});

it.each([
	"",
	":working",
])("protects newer sibling edits in the %s slot", async (slot) => {
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-name", "Mine");
	const other = writeWizardDraft(
		key("new") + slot,
		"live",
		{ ...newLiveState(), name: "Theirs" },
		0,
	);
	change("lw-preset", "moq");
	await screen.findByRole("button", { name: "Restore" });
	expect(document.getElementById("lw-name")).toHaveValue("Mine");
	expect(localStorage.getItem(key("new") + slot)).toBe(other);
	await selected("");
	noSubmission();
});

it("keeps edits and the undo slot through a storage failure, then retries", async () => {
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-preset", "moq");
	await selected("moq");
	change("lw-name", "Do not lose");
	const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new Error("quota");
	});
	try {
		change("lw-preset", "mediapackage-v1");
		await screen.findByText(/Could not switch presets/);
		await selected("moq");
		expect(document.getElementById("lw-name")).toHaveValue("Do not lose");
		expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
	} finally {
		spy.mockRestore();
	}
	step("Retry");
	await selected("mediapackage-v1");
	expect(readWizardDraft(key("preset:moq"), "live")?.value.name).toBe(
		"Do not lose",
	);
	noSubmission();
});

it("forgets undo and in-memory values when the operator changes", async () => {
	const view = renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-name", "Mine");
	change("lw-preset", "moq");
	await selected("moq");
	const other = { ...OPERATOR_SESSION, organizationId: "other" };
	const api = apiFetch.getMockImplementation();
	apiFetch.mockImplementation(async (url: string) =>
		url === "/api/auth/session" ? other : api?.(url),
	);
	act(() => {
		view.client.setQueryData(["auth", "session"], other);
	});
	await waitFor(() =>
		expect(screen.queryByRole("button", { name: "Undo" })).toBeNull(),
	);
	expect(document.getElementById("lw-name")).not.toHaveValue("Mine");
	noSubmission();
});

it("waits for the draft lock, ignores a second switch and preserves the generated folder on undo", async () => {
	const generated = "live/00000000-0000-4000-8000-000000000501";
	renderWithQuery(
		<LiveWizard
			initialPreset="ott-1080p-abr"
			initialOutputPrefix={generated}
		/>,
	);
	await screen.findByRole("option", { name: "Account" });
	change("lw-name", "Edit A");
	let resume: (() => void) | undefined;
	const lock = vi.spyOn(navigator.locks, "request").mockImplementationOnce(
		((scope: string, apply: () => void) =>
			new Promise<void>((resolve) => {
				expect(scope).toBe(
					'bitovp.wizard-draft:["org","user","live","preset:moq"]',
				);
				resume = () => {
					apply();
					resolve();
				};
			})) as typeof navigator.locks.request,
	);
	try {
		change("lw-preset", "moq");
		await waitFor(() => expect(resume).toBeDefined());
		expect(document.getElementById("lw-preset")).toBeDisabled();
		change("lw-preset", "msl5");
		await act(async () => {
			resume?.();
		});
		await selected("moq");
	} finally {
		lock.mockRestore();
	}
	step("Undo");
	await selected("ott-1080p-abr");
	step("4. Output");
	expect(document.getElementById("lw-out-base")).toHaveValue(generated);
	noSubmission();
});

it("allows a fresh working copy without replacing the saved target", async () => {
	const original = writeWizardDraft(
		key("preset:moq"),
		"live",
		{ ...newLiveState("moq"), name: "Original" },
		0,
	);
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-name", "Mine");
	change("lw-preset", "moq");
	await selected("moq");
	fireEvent.click(await screen.findByRole("button", { name: "Start fresh" }));
	change("lw-name", "Working copy");
	step("Undo");
	await selected("");
	expect(localStorage.getItem(key("preset:moq"))).toBe(original);
	expect(
		readWizardDraft(`${key("preset:moq")}:working`, "live")?.value.name,
	).toBe("Working copy");
	noSubmission();
});

it("keeps a separate working draft when restoring a newer pre-upgrade Live original", async () => {
	const target = key("preset:moq");
	const previous = target.replace("wizard-draft:v4:", "wizard-draft:");
	const working = `${target}:working`;
	function original(name: string) {
		localStorage.setItem(
			previous,
			JSON.stringify({
				version: 2,
				kind: "live",
				savedAt: Date.now(),
				step: 0,
				renditionSettings: "complete",
				advancedOptions: "complete",
				value: { name, inputKind: "RTMP" },
			}),
		);
	}
	original("Initial");
	const view = renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-preset", "moq");
	await selected("moq");
	fireEvent.click(await screen.findByRole("button", { name: "Start fresh" }));
	change("lw-name", "Working copy");
	await waitFor(() =>
		expect(readWizardDraft(working, "live")?.value.name).toBe("Working copy"),
	);
	view.unmount();
	const saved = localStorage.getItem(working);
	// Equal timestamps deliberately favor the working copy.
	await waitFor(() =>
		expect(JSON.parse(saved ?? "{}").savedAt).toBeLessThan(Date.now()),
	);
	original("New original");
	renderWithQuery(<LiveWizard initialPreset="moq" />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	expect(document.getElementById("lw-name")).toHaveValue("New original");
	await waitFor(() =>
		expect(localStorage.getItem(target)).toContain("New original"),
	);
	expect(localStorage.getItem(working)).toBe(saved);
	noSubmission();
});

it("protects the unselected working draft when discarding a newer Live original", async () => {
	const target = key("preset:moq");
	const working = `${target}:working`;
	const preset = newLiveState("moq");
	const saved = writeWizardDraft(
		working,
		"live",
		{ ...preset, name: "Working" },
		0,
		undefined,
		Date.now() - 1000,
	);
	writeWizardDraft(target, "live", { ...preset, name: "Original" }, 0);
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-preset", "moq");
	await selected("moq");
	await screen.findByRole("button", { name: "Restore" });
	expect(screen.queryByRole("button", { name: "Start fresh" })).toBeNull();
	step("Discard");
	change("lw-name", "Fresh");
	await waitFor(() =>
		expect(readWizardDraft(target, "live")?.value.name).toBe("Fresh"),
	);
	expect(localStorage.getItem(working)).toBe(saved);
	noSubmission();
});

it.each([
	7, 8,
])("opens restored step %i in Review and keeps missing account IDs unverified", async (savedStep) => {
	const missing = "00000000-0000-4000-8000-000000000605";
	writeWizardDraft(
		key("new"),
		"live",
		{ ...newLiveState(), name: "Restored", accountId: missing },
		savedStep,
	);
	renderWithQuery(<LiveWizard />);
	fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
	await waitFor(() =>
		expect(document.getElementById("lw-review")).toBeInTheDocument(),
	);
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeDisabled();
	step("1. Basics");
	expect(document.getElementById("lw-account")).toHaveAttribute(
		"aria-invalid",
		"true",
	);
	change("lw-account", accountId);
	expect(document.getElementById("lw-account")).not.toHaveAttribute(
		"aria-invalid",
	);
	noSubmission();
});

it("protects the submitted preset from the first click, including an ordinary creation lost in transit", async () => {
	const delegate = apiFetch.getMockImplementation();
	let lose: (() => void) | undefined;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/live-channels" && init?.method === "POST") {
			if (JSON.parse(String(init.body)).mode === "inspectLiveCreation")
				return { id: channelId };
			return new Promise((_, reject) => {
				lose = () => reject(new Error("lost"));
			});
		}
		return delegate?.(url);
	});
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
	step("8. Review");
	const submit = screen.getByRole("button", { name: "Create live channel" });
	await waitFor(() => expect(submit).toBeEnabled());
	fireEvent.click(submit);
	fireEvent.click(submit);
	expect(submit).toBeDisabled();
	await waitFor(() => expect(lose).toBeDefined());
	await act(async () => {
		lose?.();
	});
	await screen.findByRole("button", {
		name: /Check creation result.*Standard/,
	});
	step("1. Basics");
	const inspect = await screen.findByRole("button", {
		name: /Check creation result.*Standard/,
	});
	await waitFor(() => expect(inspect).toBeEnabled());
	expect(document.getElementById("lw-preset")).toBeDisabled();
	change("lw-name", "Edit after loss");
	fireEvent.click(inspect);
	await screen.findByRole("link", { name: "Open the created channel" });
	const sent = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(sent).toHaveLength(2);
	expect(JSON.parse(sent[0]?.[1].body).plan).toBeDefined();
	expect(JSON.parse(sent[1]?.[1].body)).toEqual({
		mode: "inspectLiveCreation",
		requestDigest: expect.any(String),
	});
	expect(sent[0]?.[1].headers["Idempotency-Key"]).toBe(
		sent[1]?.[1].headers["Idempotency-Key"],
	);
	expect(document.getElementById("lw-name")).toHaveValue("Edit after loss");
});

it("offers only receipt inspection before opening a pending target, retaining the source draft and URL", async () => {
	const send = vi.fn().mockRejectedValue(new Error("lost"));
	const previous = createSubmissionClient(
		["org", "user", "live", "wizard:preset:moq"],
		{ storage: sessionStorage, send },
	);
	await expect(
		previous.submit({ plan: { name: "Previously sent" } }, undefined, {
			currentLiveWizard: true,
			protectWizard: true,
		}),
	).rejects.toThrow("lost");
	const keyHeader = send.mock.calls[0]?.[1].headers["Idempotency-Key"];
	const api = apiFetch.getMockImplementation();
	let found = false;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/live-channels" && init?.method === "POST") {
			if (!found)
				throw new ApiError(404, "not found", {
					code: "CREATE_REQUEST_NOT_FOUND",
				});
			return { id: channelId };
		}
		return api?.(url);
	});
	renderWithQuery(<LiveWizard />);
	await screen.findByRole("option", { name: "Account" });
	change("lw-name", "Mine");
	change("lw-preset", "moq");
	const inspect = await screen.findByRole("button", {
		name: /Check creation result/,
	});
	fireEvent.click(inspect);
	await screen.findByText(/result is still unknown/);
	expect(document.getElementById("lw-name")).toHaveValue("Mine");
	await selected("");
	found = true;
	fireEvent.click(inspect);
	expect(
		await screen.findByRole("link", { name: "Open the created channel" }),
	).toHaveAttribute("href", `/live/${channelId}`);
	const sent = apiFetch.mock.calls.filter(
		([, init]) => init?.method === "POST",
	);
	expect(sent).toHaveLength(2);
	for (const [, init] of sent) {
		expect(init.headers["Idempotency-Key"]).toBe(keyHeader);
		expect(JSON.parse(init.body)).toEqual({
			mode: "inspectLiveCreation",
			requestDigest: expect.any(String),
		});
	}
	expect(previous.liveWizardRequests()).toEqual([]);
	expect(document.getElementById("lw-name")).toHaveValue("Mine");
	await selected("");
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
	expect(screen.getByText(/確認が必要な項目/)).toBeVisible();
	fireEvent.click(
		screen.getByRole("button", { name: /ストリームキー · .*を開く/ }),
	);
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
