import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { StoragePickerSelection } from "@/components/storage-picker";
import { ApiError } from "@/lib/api";
import { LocaleProvider } from "@/lib/i18n/context";
import { messagesFor } from "@/lib/i18n/messages";
import { liveOutputName } from "@/lib/output-path";
import { draftKey } from "@/lib/wizard-draft";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import { parentAlreadyUsed } from "./evaluation-output";
import { STORAGE_LIVE_PRESETS } from "./evaluation-presets";
import type { LivePreset } from "./live-presets";
import { LiveWizard } from "./live-wizard";

const parent = "live/00000000-0000-4000-8000-000000000011";
const accountId = "00000000-0000-4000-8000-000000000012";
const allowed = [
	"AWS_S3",
	"GCS_HMAC",
	"GCS_SERVICE_ACCOUNT",
	"AZURE_BLOB",
	"GENERIC_S3",
	"AKAMAI_OBJECT_STORAGE",
	"OCI_OBJECT_STORAGE",
];
const denied = [
	"NOT_KNOWN",
	"AWS_S3_ROLE_BASED",
	"SFTP",
	"LIVE_MEDIA_INGEST",
	"AKAMAI_MSL",
	"MOQ",
	"AKAMAI_NETSTORAGE",
	"S3_ROLE_BASED",
];
const id = (index: number) =>
	`00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`;
const credentials = [...allowed, ...denied].map((provider, i) => ({
	id: id(i),
	label: provider,
	provider,
}));
const apiFetch = vi.fn();
type Picker = {
	open: boolean;
	providers: string[];
	onSelect: (value: StoragePickerSelection) => void;
	onClose: () => void;
};
let picker: Picker | undefined;
vi.mock("@/components/storage-picker", () => ({
	StoragePicker: (props: Picker) => {
		if (props.open) picker = props;
		return null;
	},
}));
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	useSearchParams: () => new URLSearchParams(),
}));
beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	sessionStorage.clear();
	picker = undefined;
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/bitmovin-accounts")
			return [{ id: accountId, label: "Tokyo" }];
		if (url === "/api/credentials") return credentials;
		return [];
	});
});
function control(field: string) {
	const element = document.getElementById(`lw-${field}`);
	if (!element) throw new Error(field);
	return element;
}
const change = (field: string, value: string) =>
	fireEvent.change(control(field), { target: { value } });
const step = (name: string) =>
	fireEvent.click(screen.getByRole("button", { name }));
async function open(preset: LivePreset, name?: string) {
	const { client } = renderWithQuery(
		<LiveWizard initialPreset={preset} initialOutputPrefix={parent} />,
	);
	await screen.findByRole("option", { name: "Tokyo" });
	change("account", accountId);
	if (name) change("name", name);
	step("4. Output");
	await screen.findByRole("option", {
		name: new RegExp(
			preset === "cmaf-abr-30fps" ? "LIVE_MEDIA_INGEST" : "AWS_S3",
		),
	});
	return client;
}
function pick(index: number, path = "") {
	act(() =>
		picker?.onSelect({ credentialId: id(index), bucket: "event", path }),
	);
}
it.each(
	STORAGE_LIVE_PRESETS,
)("accepts seven storage choices and refuses other picker results for %s", async (preset) => {
	await open(preset);
	const select = control("out-cred");
	const options = within(select).getAllByRole<HTMLOptionElement>("option");
	expect(options.map((option) => option.value)).toEqual([
		"",
		...allowed.map((_, i) => id(i)),
	]);
	for (const [i, provider] of allowed.entries()) {
		picker = undefined;
		change("out-cred", id(i));
		expect(select).toHaveValue(id(i));
		expect(control("out-bucket")).toHaveValue("");
		expect(control("out-base")).toHaveValue(parent);
		const current = picker as Picker | undefined;
		if (provider === "AZURE_BLOB") {
			expect(current).toBeUndefined();
			change("out-bucket", "event");
		} else {
			expect(current?.providers.slice().sort()).toEqual(
				allowed.filter((p) => p !== "AZURE_BLOB").sort(),
			);
			pick(i);
		}
		expect(control("out-bucket")).toHaveValue("event");
	}
	for (const i of [3, ...denied.map((_, i) => i + allowed.length)]) {
		change("out-cred", id(0));
		pick(i, "forbidden");
		expect(select).toHaveValue(id(0));
		expect(control("out-bucket")).toHaveValue("");
		expect(control("out-base")).toHaveValue(parent);
	}
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
});
it("rejects expired, canceled and superseded browser results and preserves a reselected bucket", async () => {
	const client = await open("live-archive-mp4");
	change("out-cred", id(0));
	const first = picker;
	change("out-cred", id(1));
	act(() =>
		first?.onSelect({ credentialId: id(0), bucket: "stale", path: "old" }),
	);
	expect(control("out-cred")).toHaveValue(id(1));
	pick(5, "picked/");
	expect(control("out-base")).toHaveValue("picked");
	expect(control("out-cred")).toHaveValue(id(5));
	change("out-cred", id(5));
	expect(control("out-bucket")).toHaveValue("event");
	act(() => picker?.onClose());
	pick(2, "obsolete");
	expect(control("out-cred")).toHaveValue(id(5));
	change("out-cred", id(4));
	expect(control("out-bucket")).toHaveValue("");
	act(() => {
		client.setQueryData(
			["credentials"],
			credentials.filter((c) => c.id !== id(1)),
		);
	});
	pick(1, "expired");
	expect(control("out-base")).toHaveValue("picked");
	expect(control("out-cred")).toHaveValue(id(4));
	change("out-bucket", "selected");
	change("out-cred", "");
	expect(control("out-bucket")).toHaveValue("");
	step("8. Review");
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeDisabled();
});
it("reviews the actual start settings and shared recording path after a rename and folder edit", async () => {
	const name = "東京の配信";
	await open("live-archive-mp4", name);
	change("out-cred", id(0));
	pick(0, "video/");
	expect(control("out-base")).toHaveValue("video");
	step("8. Review");
	for (const text of [
		"AUTO · STABLE",
		"Runtime limit · 30 min",
		"First connection within 15 min",
		"No input for 300 s",
		`event · video/${liveOutputName(name)}/archive/archive.mp4`,
		/Provisioning starts immediately after creation/,
		/Reusing this folder/,
	])
		expect(screen.getByText(text)).toBeVisible();
	expect(document.body.textContent).not.toContain("autoprimary");
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeEnabled();
});
it.for([
	"current-edited",
	"old-exact",
	"old-edited",
	"deleted-inspection",
	"deleted-retry",
	"deleted-unrestored",
	"imported",
] as const)("applies only verified folder and draft metadata after a lost reserved-key creation (%s)", async (scenario, {
	onTestFinished,
}) => {
	const previous = scenario.startsWith("old-");
	const deleted = scenario.startsWith("deleted-");
	const edited = scenario.endsWith("-edited");
	const parentId = {
		"current-edited": 50,
		"old-exact": 64,
		"old-edited": 65,
		"deleted-inspection": 71,
		"deleted-retry": 72,
		"deleted-unrestored": 74,
		imported: 73,
	}[scenario];
	const original = `live/${id(parentId)}`;
	const draft = draftKey(["org", "user"], "live", "preset:ott-1080p-abr");
	const replacement = `live/${id(51)}`;
	const key = {
		id: id(52),
		name: "Studio A",
		type: "RESERVED",
		status: "UNASSIGNED",
	};
	const delegate = apiFetch.getMockImplementation();
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (url.startsWith("/api/live/stream-keys?"))
			return { items: [key], totalCount: 1 };
		if (url === "/api/live-channels" && init?.method === "POST") {
			const body = JSON.parse(String(init.body));
			if (
				deleted &&
				(body.mode === "inspectLiveCreation" ||
					apiFetch.mock.calls.filter(([u]) => u === "/api/live-channels")
						.length === 3)
			) {
				if (scenario === "deleted-retry" && body.mode === "inspectLiveCreation")
					throw new ApiError(404, "pending", {
						code: "CREATE_REQUEST_NOT_FOUND",
					});
				throw new ApiError(410, "deleted", { code: "CREATE_REQUEST_GONE" });
			}
			if (body.mode === "inspectLiveCreation") return { id: id(53) };
			throw new Error("Response lost");
		}
		return delegate?.(url, init);
	});
	const inspect = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => Response.json(key));
	onTestFinished(() => inspect.mockRestore());
	const mount = () =>
		renderWithQuery(
			<LiveWizard
				initialPreset="ott-1080p-abr"
				initialOutputPrefix={original}
			/>,
		);
	let view = mount();
	await screen.findByRole("option", { name: "Tokyo" });
	change("account", accountId);
	step("2. Sources");
	change("rr-skc-0", "ASSIGN");
	await screen.findByRole("option", { name: /Studio A/ });
	change("rr-skid-0", key.id);
	step("4. Output");
	if (scenario === "deleted-inspection") {
		// Partial autosaves already contain the generated folder before
		// picking a bucket. Force that write even on a fast machine.
		await waitFor(() =>
			expect(localStorage.getItem(draft)).toContain(original),
		);
		expect(localStorage.getItem(draft)).not.toContain('"bucket":"event"');
	}
	change("out-cred", id(0));
	pick(0);
	expect(control("out-base")).toHaveValue(original);
	step("8. Review");
	const submit = () =>
		screen.getByRole("button", { name: "Create live channel" });
	await waitFor(() => expect(submit()).toBeEnabled());
	fireEvent.click(submit());
	await screen.findByRole("button", { name: "Check previous submission" });
	expect(parentAlreadyUsed(original)).toBe(false);
	if (previous) {
		// This version retained the request digest but no folder or draft identity.
		const slot =
			'bitovp.creation-intent:["org","user","live","wizard:preset:ott-1080p-abr"]';
		const saved = JSON.parse(sessionStorage.getItem(slot) || "");
		expect(saved.pending[0].reservedDigest).toMatch(/^[0-9a-f]{64}$/);
		delete saved.pending[0].generatedParent;
		delete saved.pending[0].draftDigest;
		delete saved.pending[0].currentLiveReceipt;
		sessionStorage.setItem(slot, JSON.stringify(saved));
	}
	const editedTime = "2032-09-01T20:45";
	if (scenario === "old-exact") {
		// Disabled schedule fields survive in a draft but are absent from the wire.
		step("8. Review");
		const toggle = screen.getByRole("checkbox", {
			name: /Set program times and automatic stop/i,
		});
		fireEvent.click(toggle);
		const field = document.getElementById("sch-up");
		if (!field) throw new Error("Missing schedule");
		fireEvent.change(field, { target: { value: editedTime } });
		fireEvent.click(toggle);
	}
	step("4. Output");
	if (edited) change("out-base", replacement);
	step("8. Review");
	if (scenario !== "current-edited")
		await waitFor(
			() => {
				// Wait for the completed Review snapshot, not an earlier partial
				// edit. Recovery intentionally keeps different snapshots intact.
				const saved = localStorage.getItem(draft);
				expect(JSON.parse(saved ?? "null")).toMatchObject({
					step: 8,
					value: { output: { bucket: "event", credentialId: id(0) } },
				});
				expect(saved).toContain(edited ? replacement : original);
				if (scenario === "old-exact") expect(saved).toContain(editedTime);
			},
			{ timeout: 2000 },
		);
	if (scenario === "deleted-unrestored") {
		view.unmount();
		view = mount();
		await screen.findByRole("button", { name: "Restore" });
		step("8. Review");
	}
	if (scenario === "imported") {
		const plan = JSON.parse(
			apiFetch.mock.calls.find(([u]) => u === "/api/live-channels")?.[1].body,
		).plan;
		fireEvent.click(screen.getByRole("button", { name: /Import plan JSON/i }));
		fireEvent.change(screen.getByLabelText("Live channel plan JSON"), {
			target: { value: JSON.stringify({ ...plan, name: "Another plan" }) },
		});
		step("Load plan");
		await screen.findByDisplayValue("Another plan");
		step("8. Review");
	}
	fireEvent.click(
		await screen.findByRole("button", { name: "Check previous submission" }),
	);
	if (scenario === "deleted-retry") {
		await waitFor(() => expect(submit()).toBeEnabled());
		fireEvent.click(submit());
	}

	await waitFor(() =>
		expect(
			screen.queryByRole("button", { name: "Check previous submission" }),
		).toBeNull(),
	);
	expect(parentAlreadyUsed(replacement)).toBe(false);
	if (scenario === "old-edited") {
		expect(parentAlreadyUsed(original)).toBe(false);
		expect(localStorage.getItem(draft)).toContain(replacement);
	} else {
		await waitFor(() => expect(parentAlreadyUsed(original)).toBe(true));
		if (previous) expect(localStorage.getItem(draft)).toContain(editedTime);
		else if (scenario !== "current-edited")
			await waitFor(() => expect(localStorage.getItem(draft)).toBeNull());
	}
	const posts = apiFetch.mock.calls.filter(
		([url, init]) => url === "/api/live-channels" && init?.method === "POST",
	);
	expect(posts).toHaveLength(scenario === "deleted-retry" ? 3 : 2);
	expect(JSON.parse(posts[1]?.[1].body).mode).toBe("inspectLiveCreation");
	expect(new Headers(posts[0]?.[1].headers).get("Idempotency-Key")).toBe(
		new Headers(posts[1]?.[1].headers).get("Idempotency-Key"),
	);
	if (scenario === "old-edited" || scenario === "imported") return;
	if (deleted) {
		expect(
			await screen.findByText(/previous channel was deleted/i),
		).toBeVisible();
		expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
		expect(screen.queryByText("Saved draft available")).toBeNull();
		if (scenario === "deleted-retry")
			expect(new Headers(posts[2]?.[1].headers).get("Idempotency-Key")).toBe(
				new Headers(posts[0]?.[1].headers).get("Idempotency-Key"),
			);
		// Merely navigating to a different step must not resurrect the
		// submitted draft when the original debounce interval elapses.
		step("4. Output");
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 420));
		});
		expect(localStorage.getItem(draft)).toBeNull();
		change("out-base", replacement);
		await waitFor(
			() => expect(localStorage.getItem(draft)).toContain(replacement),
			{ timeout: 1800 },
		);
		view.unmount();
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
		step("4. Output");
		expect(control("out-base")).toHaveValue(replacement);
	}
	step("4. Output");
	change("out-base", original);
	step("8. Review");
	expect(
		await screen.findByText(/A channel already used this folder/),
	).toBeVisible();
	expect(submit()).toBeDisabled();
});

it("derives CUSTOM from the sports start operation", async () => {
	await open("ott-1080p60-sports");
	change("out-cred", id(0));
	pick(0);
	step("8. Review");
	expect(screen.getByText("CUSTOM")).toBeVisible();
});
it("keeps the 30 fps relay at the root with one generated point and without a manual stream key", async () => {
	await open("cmaf-abr-30fps");
	change("out-cred", id(allowed.length + 3));
	step("8. Review");
	expect(screen.getByText("LIVE_MEDIA_INGEST · /")).toBeVisible();
	expect(screen.getByText(/Fixed RTMPS · 1/)).toBeVisible();
	expect(screen.getByText(/same root is used/)).toBeVisible();
	expect(
		screen.getByRole("button", { name: "Create live channel" }),
	).toBeEnabled();
});

it("requires confirmation for a manual recording outside the output and refreshes the summary after edits", async () => {
	await open("live-archive-mp4", "a");
	change("out-cred", id(0));
	pick(0, "live");
	step("5. Packaging");
	change("archive-path", "live/a2");
	step("3. Ladder");
	change("v-0-height", "960");
	change("a-0-bitrate", "192000");
	step("7. Manifests");
	change("hls-timeshift", "160");
	change("dash-timeshift", "160");
	fireEvent.click(screen.getByRole("button", { name: /^6\./ }));
	change("as-stream", "");
	change("as-first", "25");
	step("8. Review");
	expect(screen.getByText("No runtime limit")).toBeVisible();
	expect(screen.getByText("First connection within 25 min")).toBeVisible();
	expect(screen.getByText("No input for 300 s")).toBeVisible();
	expect(
		screen.getByText(/live\/runs\/2-21abcd12\/a2\/archive.mp4/),
	).toBeVisible();
	expect(screen.getByText("event · live/a2/archive.mp4")).toBeVisible();
	const submit = () =>
		screen.getByRole("button", { name: "Create live channel" });
	expect(submit()).toBeDisabled();
	fireEvent.click(screen.getByLabelText("I have checked the recording paths."));
	expect(submit()).toBeEnabled();
	const plan = JSON.parse(
		screen.getByTestId("live-plan-json").textContent ?? "null",
	);
	expect(
		plan.liveManifests.map((m: { timeshift: number }) => m.timeshift),
	).toEqual([160, 160]);
	expect(plan.muxings).toContainEqual(
		expect.objectContaining({
			kind: "MP4",
			streamKey: "v1080",
			additionalStreamKeys: ["a128"],
		}),
	);
	step("5. Packaging");
	change("archive-filename", "later.mp4");
	step("8. Review");
	expect(submit()).toBeDisabled();
	expect(screen.queryByText("event · live/a2/archive.mp4")).toBeNull();
});

it("hydrates the server-selected recording parent without any hydration repair", async () => {
	const client = new QueryClient();
	const tree = (
		<LocaleProvider locale="en" messages={messagesFor("en")}>
			<QueryClientProvider client={client}>
				<LiveWizard
					initialPreset="live-archive-mp4"
					initialOutputPrefix={parent}
				/>
			</QueryClientProvider>
		</LocaleProvider>
	);
	const host = document.createElement("div");
	const recover = vi.fn();
	const warn = vi.spyOn(console, "error");
	document.body.append(host);
	try {
		host.innerHTML = renderToString(tree);
		const root = hydrateRoot(host, tree, { onRecoverableError: recover });
		try {
			fireEvent.click(
				await within(host).findByRole("button", { name: "4. Output" }),
			);
			expect(control("out-base")).toHaveValue(parent);
			expect(recover).not.toHaveBeenCalled();
			expect(
				warn.mock.calls.map((call) => String(call[0])).join(" "),
			).not.toMatch(/hydrat/i);
		} finally {
			act(() => root.unmount());
		}
	} finally {
		warn.mockRestore();
		host.remove();
		client.clear();
	}
});

it("checks credentials at click time even while React still shows the previous review", async () => {
	const client = await open("ott-1080p-abr");
	change("out-cred", id(0));
	pick(0);
	step("8. Review");
	const submit = screen.getByRole("button", { name: "Create live channel" });
	expect(submit).toBeEnabled();
	act(() => {
		client.setQueryData(["credentials"], []);
		fireEvent.click(submit);
		// The next render already has valid credentials. The visible error must
		// have come from the click, not from a disabled button in the next frame.
		client.setQueryData(["credentials"], credentials);
	});
	expect(await screen.findByText(/Choose an S3, S3-compatible/)).toBeVisible();
	expect(apiFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
		false,
	);
	act(() => {
		client.setQueryData(["credentials"], []);
	});
	await waitFor(() => expect(submit).toBeDisabled());
	expect(screen.queryByText("AUTO · STABLE")).toBeNull();
});

it("uses private S3 by default after switching providers in the picker and keeps explicit recording access", async () => {
	await open("live-archive-mp4");
	change("out-cred", id(1));
	pick(0);
	step("5. Packaging");
	expect(control("archive-access")).toHaveValue("PRIVATE");
	change("archive-access", "PUBLIC_READ");
	step("8. Review");
	const plan = JSON.parse(
		screen.getByTestId("live-plan-json").textContent ?? "null",
	);
	for (const item of [...plan.muxings, ...plan.liveManifests])
		expect(item.destination.acl).toBe(
			item.kind === "MP4" ? "PUBLIC_READ" : "PRIVATE",
		);
	step("5. Packaging");
	change("archive-access", "");
	step("8. Review");
	expect(
		JSON.parse(
			screen.getByTestId("live-plan-json").textContent ?? "null",
		).muxings.at(-1).destination,
	).not.toHaveProperty("acl");
});

it("tracks AWS ACL defaults across manifest path edits without changing a manual choice", async () => {
	await open("ott-1080p-abr");
	change("out-cred", id(0));
	pick(0);
	step("7. Manifests");
	change("HLS-destination-path", "live/updated");
	change("DASH-destination-access", "PUBLIC_READ");
	step("4. Output");
	change("out-cred", id(1));
	pick(1);
	step("7. Manifests");
	expect(control("HLS-destination-access")).toHaveValue("");
	expect(control("DASH-destination-access")).toHaveValue("PUBLIC_READ");
	step("4. Output");
	change("out-cred", id(0));
	pick(0);
	step("7. Manifests");
	expect(control("HLS-destination-access")).toHaveValue("PRIVATE");
	change("HLS-destination-access", "");
	step("8. Review");
	const plan = JSON.parse(
		screen.getByTestId("live-plan-json").textContent ?? "null",
	);
	expect(plan.liveManifests[0].destination).not.toHaveProperty("acl");
	expect(plan.liveManifests[1].destination.acl).toBe("PUBLIC_READ");
});
