import { webcrypto } from "node:crypto";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CREATE_SESSION_HEADER } from "@/lib/creation-submission-contract";
import { nativeOperationActions } from "@/lib/native-account-operations";
import { renderWithQuery } from "@/test/render";
import {
	findGroupAction,
	nativeOperationGroupKeys,
	nativeOperationGroups,
} from "../native-operation-groups";
import { NativeOperationClient } from "./native-operation-client";

const account = "00000000-0000-4000-8000-000000000001";
const scope = "00000000-0000-4000-8000-000000000002";
const actor = "00000000-0000-4000-8000-000000000003";
const inputId = "00000000-0000-4000-8000-000000000004";
const outputId = "00000000-0000-4000-8000-000000000005";
const endpoint = "/api/encoding-native/operations";
const target = {
	manifestId: "00000000-0000-4000-8000-000000000010",
	periodId: "00000000-0000-4000-8000-000000000011",
	adaptationSetId: "00000000-0000-4000-8000-000000000012",
	representationId: "00000000-0000-4000-8000-000000000013",
};
const source = {
	sourceManifestId: "00000000-0000-4000-8000-000000000020",
	sourcePeriodId: "00000000-0000-4000-8000-000000000021",
	sourceAdaptationSetId: "00000000-0000-4000-8000-000000000022",
	sourceRepresentationId: "00000000-0000-4000-8000-000000000023",
	sourceContentProtectionId: "00000000-0000-4000-8000-000000000024",
};
const newProtectionId = "00000000-0000-4000-8000-000000000031";

vi.mock("@/lib/tenant-fetch", () => ({ installTenantFetch: vi.fn() }));

const transport = vi.fn<typeof fetch>();
const operation = vi.fn<(init: RequestInit) => Response>();
const readHistory = vi.fn<() => Response>();
beforeEach(() => {
	sessionStorage.clear();
	operation.mockReset();
	readHistory
		.mockReset()
		.mockImplementation(() => Response.json({ scopeVersion: scope, rows: [] }));
	transport.mockImplementation(async (input, init) => {
		const path = new URL(String(input), "https://fixture.invalid").pathname;
		if (path === "/api/auth/session")
			return Response.json({
				mode: "users",
				configured: true,
				authenticated: true,
				organizationId: account,
				effectiveUserId: actor,
				role: "ADMIN",
			});
		if (path === "/api/bitmovin-accounts")
			return Response.json([{ id: account, label: "Studio" }]);
		if (path !== endpoint) throw new Error("Unexpected request");
		if (init?.method === "POST") return operation(init);
		return readHistory();
	});
	vi.stubGlobal("crypto", webcrypto);
	vi.stubGlobal("fetch", transport);
});
afterEach(() => {
	sessionStorage.clear();
	transport.mockReset();
	vi.unstubAllGlobals();
});

function fill(label: string, value: string) {
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function select(action: string) {
	const rendering = renderWithQuery(<NativeOperationClient />);
	await screen.findByRole("option", { name: "Studio" });
	fill("Bitmovin account", account);
	const group = nativeOperationGroupKeys.find((group) =>
		findGroupAction(group, action),
	);
	if (!group) throw new Error(`Missing action group for ${action}`);
	fill("Resource type", group);
	fill("Operation", action);
	await screen.findByRole("form");
	return rendering;
}

function submit() {
	fireEvent.click(
		within(screen.getByRole("form")).getByRole("button", {
			name: /^(Create|Review deletion|Start encoding|Start watch folder|Stop watch folder|Check write permissions)$/,
		}),
	);
}

function fillTarget() {
	for (const [label, value] of [
		["Target DASH manifest ID", target.manifestId],
		["Target period ID", target.periodId],
		["Target adaptation set ID", target.adaptationSetId],
		["Target representation ID", target.representationId],
	] as const)
		fill(label, value);
}

it("keeps the one-time direct upload URL copyable when history refresh fails and blocks another write until retry succeeds", async () => {
	const uploadUrl = "https://uploads.fixture.invalid/one-time";
	const originalClipboard = Object.getOwnPropertyDescriptor(
		navigator,
		"clipboard",
	);
	const writeText = vi.fn().mockResolvedValue(undefined);
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText },
	});
	const historyFailure = () =>
		Response.json({ error: "Unavailable" }, { status: 502 });
	readHistory.mockImplementationOnce(historyFailure);
	operation.mockReturnValue(
		Response.json({
			state: "ACCEPTED",
			id: inputId,
			providerId: inputId,
			uploadUrl,
		}),
	);
	try {
		renderWithQuery(<NativeOperationClient />);
		await screen.findByRole("option", { name: "Studio" });
		fill("Bitmovin account", account);
		fill("Operation", "create-direct-upload");

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Could not load operations.",
		);
		expect(screen.queryByRole("form")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		const form = await screen.findByRole("form");

		readHistory.mockImplementationOnce(historyFailure);
		fill("Name", "Source upload");
		submit();

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Could not load operations.",
		);
		const copy = screen.getByRole("button", {
			name: "Copy 5-minute upload URL",
		});
		expect(screen.getByRole("form")).toBe(form);
		expect(within(form).getByRole("button", { name: "Create" })).toBeDisabled();
		fireEvent.click(copy);
		expect(writeText).toHaveBeenCalledExactlyOnceWith(uploadUrl);
		expect(operation).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() =>
			expect(
				within(form).getByRole("button", { name: "Create" }),
			).toBeEnabled(),
		);
		expect(
			screen.getByRole("button", { name: "Copy 5-minute upload URL" }),
		).toBe(copy);
		expect(operation).toHaveBeenCalledTimes(1);
	} finally {
		if (originalClipboard)
			Object.defineProperty(navigator, "clipboard", originalClipboard);
		else Reflect.deleteProperty(navigator, "clipboard");
	}
});

it("opens one Advanced group and submits the optional Azure Speech captions settings", async () => {
	operation.mockReturnValue(Response.json({ state: "ACCEPTED" }));
	await select("create-azure-captions");
	const advanced = screen.getByText("Advanced settings", {
		selector: "summary",
	});
	expect(advanced.parentElement).not.toHaveAttribute("open");
	fireEvent.click(advanced);
	expect(advanced.parentElement).toHaveAttribute("open");
	for (const [label, value] of [
		["Name", "Japanese captions"],
		["Speech region", "japaneast"],
		["Language tag", "ja-JP"],
		["Azure Speech key", "fixture-key"],
		["Description", "Japanese news captions"],
		["Speech API endpoint", "https://editorial.cognitiveservices.azure.com/"],
		["Caption delay (ms)", "0"],
		["Time on screen (ms)", "1250"],
		["Characters per line", "32"],
		["Caption lines", "2"],
		["Profanity handling", "REMOVED"],
	] as const)
		fill(label, value);
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeVisible();
	const [init] = operation.mock.calls[0] ?? [];
	expect(JSON.parse(String(init?.body))).toMatchObject({
		name: "Japanese captions",
		description: "Japanese news captions",
		apiEndpoint: "https://editorial.cognitiveservices.azure.com/",
		captionDelay: 0,
		captionRemainTime: 1250,
		captionMaxLineLength: 32,
		captionLines: 2,
		profanityOption: "REMOVED",
	});
});

it("uses a tri-state FTP connection control and omits fields left at provider defaults", async () => {
	operation.mockImplementation(() => Response.json({ state: "ACCEPTED" }));
	await select("create-ftp-input");
	fill("Name", "FTP origin");
	fill("Host", "files.example.test");
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeVisible();
	const base = {
		bitmovinAccountId: account,
		scopeVersion: scope,
		action: "create-ftp-input",
		name: "FTP origin",
		host: "files.example.test",
	};
	expect(JSON.parse(String(operation.mock.calls[0]?.[0].body))).toEqual(base);

	fireEvent.click(
		screen.getByText("Advanced settings", { selector: "summary" }),
	);
	fill("Name", "FTP origin");
	fill("Host", "files.example.test");
	fill("FTP connection mode", "false");
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeVisible();
	const [init] = operation.mock.calls[1] ?? [];
	expect(JSON.parse(String(init?.body))).toEqual({
		...base,
		passive: false,
	});
});

it("creates CMAF DASH Content Protection from an existing entry after confirming the target representation", async () => {
	operation.mockReturnValue(
		Response.json({ state: "ACCEPTED", providerId: newProtectionId }),
	);
	await select("create-cmaf-content-protection");
	expect(
		screen.getByRole("option", { name: "Create CMAF DASH Content Protection" }),
	).toHaveProperty("selected", true);
	expect(
		screen.getByRole("group", { name: "Target representation" }),
	).toBeInTheDocument();
	expect(
		screen.getByRole("group", { name: "Existing Content Protection" }),
	).toBeInTheDocument();
	expect(
		screen.getByText(/draft DASH manifest.*same encoding and CMAF muxing/),
	).toBeVisible();
	fillTarget();
	for (const [label, value] of [
		["Source DASH manifest ID", source.sourceManifestId],
		["Source period ID", source.sourcePeriodId],
		["Source adaptation set ID", source.sourceAdaptationSetId],
		["Source representation ID", source.sourceRepresentationId],
		["Source Content Protection ID", source.sourceContentProtectionId],
	] as const)
		fill(label, value);
	fill("Confirm target representation ID", source.sourceRepresentationId);
	submit();
	expect(operation).not.toHaveBeenCalled();
	expect(
		await screen.findByText("Check the fields and the confirmation."),
	).toBeVisible();
	fill("Confirm target representation ID", target.representationId);
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeVisible();
	expect(operation).toHaveBeenCalledOnce();
	const [init] = operation.mock.calls[0] ?? [];
	expect(new Headers(init?.headers).get(CREATE_SESSION_HEADER)).toBe(
		JSON.stringify([account, actor]),
	);
	expect(new Headers(init?.headers).get("Idempotency-Key")).toMatch(
		/^[0-9a-f-]{36}$/,
	);
	expect(JSON.parse(String(init?.body))).toEqual({
		action: "create-cmaf-content-protection",
		bitmovinAccountId: account,
		scopeVersion: scope,
		...target,
		...source,
		confirmId: target.representationId,
	});
});

it("deletes CMAF DASH Content Protection only after confirming the selected child in a dialog", async () => {
	operation.mockReturnValue(
		Response.json({ state: "ACCEPTED", providerId: newProtectionId }),
	);
	await select("delete-cmaf-content-protection");
	expect(
		screen.getByRole("option", { name: "Delete CMAF DASH Content Protection" }),
	).toHaveProperty("selected", true);
	expect(
		screen.getByText(/draft DASH manifest.*created in bitovp/),
	).toBeVisible();
	expect(screen.queryByLabelText("Source Content Protection ID")).toBeNull();
	fillTarget();
	fill("Content Protection ID", newProtectionId);
	submit();
	expect(operation).not.toHaveBeenCalled();
	const dialog = await screen.findByRole("dialog");
	expect(dialog).toHaveTextContent(newProtectionId);
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	expect(operation).not.toHaveBeenCalled();
	submit();
	fireEvent.click(
		within(await screen.findByRole("dialog")).getByRole("button", {
			name: "Delete",
		}),
	);
	expect(await screen.findByText("Accepted by Bitmovin")).toBeVisible();
	expect(operation).toHaveBeenCalledOnce();
	const [init] = operation.mock.calls[0] ?? [];
	expect(JSON.parse(String(init?.body))).toEqual({
		action: "delete-cmaf-content-protection",
		bitmovinAccountId: account,
		scopeVersion: scope,
		...target,
		resourceId: newProtectionId,
		confirmId: newProtectionId,
	});
});

it("offers resource-specific operations and keeps all existing actions available", async () => {
	const grouped = Object.values(nativeOperationGroups).flat();
	expect(grouped.slice().sort()).toEqual(nativeOperationActions.slice().sort());
	await select("create-http-input");
	const operations = screen.getByRole("combobox", { name: "Operation" });
	expect(
		within(operations).queryByRole("option", { name: "Start MP4 encoding" }),
	).not.toBeInTheDocument();
	fill("Resource type", "encoding");
	expect(screen.getByRole("link", { name: "Create VOD job" })).toHaveAttribute(
		"href",
		"/vod/new",
	);
	expect(
		within(operations).getByRole("option", { name: "Start MP4 encoding" }),
	).toBeInTheDocument();
});

it("replays the verified storage pair after reopening Watch Folder setup without starting it", async () => {
	const copiedIds = [
		["Name", "Watch smoke"],
		["Akamai NetStorage input ID", inputId],
		["Amazon S3 output ID", outputId],
		["Input path", "incoming"],
		["Output folder prefix", "renders"],
	] as const;
	operation
		.mockImplementationOnce(() => {
			throw new TypeError("lost response");
		})
		.mockReturnValueOnce(
			Response.json({ state: "ACCEPTED", providerId: outputId }),
		);

	const first = await select("create-watch-folder");
	for (const [label, value] of copiedIds) fill(label, value);
	expect(
		screen.queryByRole("checkbox", { name: /Allow this billable operation/ }),
	).toBeNull();
	submit();
	await screen.findByText(/Refresh the operation history/);
	first.unmount();

	await select("create-watch-folder");
	for (const [label, value] of copiedIds) fill(label, value);
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeInTheDocument();
	expect(operation).toHaveBeenCalledTimes(2);
	const replayed = operation.mock.calls.map(([init]) => ({
		key: new Headers(init.headers).get("Idempotency-Key"),
		body: JSON.parse(String(init.body)),
	}));
	expect(replayed[0]?.key).toBeTruthy();
	expect(replayed[1]).toEqual(replayed[0]);
	expect(replayed[0]?.body).toEqual({
		bitmovinAccountId: account,
		scopeVersion: scope,
		action: "create-watch-folder",
		name: "Watch smoke",
		inputId,
		outputId,
		inputPath: "incoming",
		outputPath: "renders",
	});
});

it("binds a paid run to the selected account, output and explicit consent", async () => {
	operation.mockImplementation((init) => {
		const headers = new Headers(init.headers);
		expect(headers.get(CREATE_SESSION_HEADER)).toBe(
			JSON.stringify([account, actor]),
		);
		expect(headers.get("Idempotency-Key")).toMatch(/^[0-9a-f-]{36}$/);
		expect(JSON.parse(String(init.body))).toEqual({
			bitmovinAccountId: account,
			scopeVersion: scope,
			action: "start-template",
			name: "Preview",
			inputId,
			inputPath: "source/clip.mp4",
			outputId,
			outputPath: "renders",
			confirmId: outputId,
			acceptCharges: true,
		});
		return Response.json({ state: "ACCEPTED", providerId: outputId });
	});
	await select("start-template");
	for (const [field, value] of [
		["Name", "Preview"],
		["Input ID", inputId],
		["Input path", "source/clip.mp4"],
		["Output ID", outputId],
		["Output folder prefix", "renders"],
		["Confirm output ID", inputId],
	] as const)
		fill(field, value);
	submit();
	expect(operation).not.toHaveBeenCalled();
	fireEvent.click(
		screen.getByRole("checkbox", { name: /Allow this billable operation/ }),
	);
	submit();
	expect(operation).not.toHaveBeenCalled();
	expect(
		await screen.findByText("Check the fields and the confirmation."),
	).toBeInTheDocument();
	fill("Confirm output ID", outputId);
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeInTheDocument();
	expect(operation).toHaveBeenCalledTimes(1);
});

it("reuses the request ID after losing a response without retaining the Azure key", async () => {
	const secret = "azure-only-secret";
	operation
		.mockImplementationOnce(() => {
			throw new TypeError("lost response");
		})
		.mockReturnValueOnce(
			Response.json({ state: "ACCEPTED", providerId: inputId }),
		);
	await select("create-azure-captions");
	for (const [field, value] of [
		["Name", "Japanese captions"],
		["Speech region", "japaneast"],
		["Language tag", "ja-JP"],
		["Azure Speech key", secret],
	] as const)
		fill(field, value);
	submit();
	expect(
		await screen.findByText(/Refresh the operation history/),
	).toBeInTheDocument();
	expect(JSON.stringify(sessionStorage)).not.toContain(secret);
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeInTheDocument();
	await waitFor(() => {
		const ids = operation.mock.calls.map(([init]) =>
			new Headers(init.headers).get("Idempotency-Key"),
		);
		expect(ids[0]).toBeTruthy();
		expect(ids).toEqual([ids[0], ids[0]]);
		expect(screen.getByLabelText("Azure Speech key")).toHaveValue("");
	});
});

it("lets a different command start explicitly after a lost response and reload without reusing the old key", async () => {
	operation
		.mockImplementationOnce(() => {
			throw new TypeError("lost response");
		})
		.mockReturnValueOnce(
			Response.json(
				{
					error: "This request already identifies a different operation.",
					details: { code: "NATIVE_OPERATION_KEY_CONFLICT" },
				},
				{ status: 409 },
			),
		)
		.mockReturnValueOnce(
			Response.json({ state: "ACCEPTED", providerId: inputId }),
		);
	const first = await select("create-http-input");
	fill("Name", "Old source");
	fill("Host", "old.example.test");
	submit();
	await screen.findByText(/Refresh the operation history/);
	const original = new Headers(operation.mock.calls[0]?.[0].headers).get(
		"Idempotency-Key",
	);
	expect(original).toBeTruthy();
	first.unmount();

	await select("create-http-input");
	fill("Name", "New source");
	fill("Host", "new.example.test");
	submit();
	const review = await screen.findByRole("button", {
		name: "Prepare a new operation after checking Bitmovin",
	});
	expect(
		new Headers(operation.mock.calls[1]?.[0].headers).get("Idempotency-Key"),
	).toBe(original);
	expect(JSON.stringify(sessionStorage)).toContain(original);
	fireEvent.click(review);
	expect(operation).toHaveBeenCalledTimes(2);
	expect(screen.getByText("Earlier request ID")).toBeInTheDocument();
	submit();
	expect(await screen.findByText("Accepted by Bitmovin")).toBeInTheDocument();
	expect(
		new Headers(operation.mock.calls[2]?.[0].headers).get("Idempotency-Key"),
	).not.toBe(original);
	expect(JSON.stringify(sessionStorage)).toContain(original);
});

it("labels historical FTP outputs in Japanese without offering retired actions", async () => {
	readHistory.mockImplementation(() =>
		Response.json({
			scopeVersion: scope,
			rows: [
				{ id: outputId, state: "ACCEPTED", action: "create-ftp-output" },
				{ id: inputId, state: "ACCEPTED", action: "delete-ftp-output" },
			],
		}),
	);
	renderWithQuery(<NativeOperationClient />, "ja");
	await screen.findByRole("option", { name: "Studio" });
	fill("Bitmovin アカウント", account);
	expect(await screen.findByText("FTP 出力を作成")).toBeVisible();
	expect(screen.getByText("FTP 出力を削除")).toBeVisible();
	expect(
		screen.queryByRole("option", { name: "FTP 出力を作成" }),
	).not.toBeInTheDocument();
	expect(operation).not.toHaveBeenCalled();
});
