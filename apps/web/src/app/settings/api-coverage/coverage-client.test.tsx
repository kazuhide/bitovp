import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildOperationLedger } from "@/lib/api-coverage/operation-ledger";
import type { ProviderEvidence } from "@/lib/api-coverage/provider-evidence";
import { messagesFor } from "@/lib/i18n";
import { installTenantFetch } from "@/lib/tenant-fetch";
import { renderWithQuery } from "@/test/render";
import { ApiCoverageClient } from "./coverage-client";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const revision = "0123456789abcdef0123456789abcdef01234567";
const providerEvidence: ProviderEvidence = {
	operations: {
		"encoding.inputs.rtmp.create": [
			{
				run: {
					id: "qa-live-2026-11-19",
					recordedOn: "2026-11-19",
					bitovpRevision: revision,
					sdkVersion: "1.279.0",
					title: { en: "Live input trial", ja: "ライブ入力試験" },
					encoder: { requested: "2.294.0", observed: "2.294.1" },
				},
				result: { en: "RTMP input was created", ja: "RTMP 入力を作成できた" },
			},
			{
				run: {
					id: "qa-live-2026-11-18",
					recordedOn: "2026-11-18",
					bitovpRevision: revision,
					sdkVersion: "1.279.0",
					title: { en: "Input-only trial", ja: "入力のみの試験" },
				},
				result: {
					en: "Retried with a new input",
					ja: "入力を変えて再試験した",
				},
			},
		],
	},
};

function payload() {
	return {
		sdk: { installed: "1.280.0", surveyed: "1.280.0", stale: false },
		current: {
			schemaVersion: 1,
			provenance: {
				generatedAt: "2026-09-07T12:00:00Z",
				sourceCommit: "a".repeat(40),
				sourceFingerprint: "b".repeat(64),
				sdkVersion: "1.280.0",
				sdkFingerprint: "c".repeat(64),
				method: "typescript-resolved-sdk-signatures-v1",
				scope: "encoding",
			},
			summary: {
				totalOperations: 3,
				sourceConfirmed: 1,
				unconfirmed: 2,
				createTotal: 2,
				createSourceConfirmed: 1,
			},
			families: [
				{ family: "inputs", total: 2, sourceConfirmed: 1, unconfirmed: 1 },
				{ family: "outputs", total: 1, sourceConfirmed: 0, unconfirmed: 1 },
			],
			endpoints: [
				{
					path: "/encoding/inputs/rtmp",
					operation: "create",
					httpVerb: "POST",
					sdkMethod: "encoding.inputs.rtmp.create",
					family: "inputs",
					status: "source-confirmed",
					evidence: [{ file: "packages/worker/src/rtmp.ts", line: 42 }],
				},
				{
					path: "/encoding/inputs/rtmp",
					operation: "list",
					httpVerb: "GET",
					sdkMethod: "encoding.inputs.rtmp.list",
					family: "inputs",
					status: "unconfirmed",
					evidence: [],
				},
				{
					path: "/encoding/outputs/s3",
					operation: "create",
					httpVerb: "POST",
					sdkMethod: "encoding.outputs.s3.create",
					family: "outputs",
					status: "unconfirmed",
					evidence: [],
				},
			],
		},
		postParameterCoverage: {
			sdkVersion: "1.289.0",
			reviewedAt: "2026-11-29",
			summary: {
				postOperations: 2,
				documentedOperations: 2,
				writableFields: 10,
				guiConfirmedFields: 4,
				automaticConfirmedFields: 2,
			},
			families: [
				{
					family: "inputs",
					postOperations: 2,
					documentedOperations: 2,
					writableFields: 10,
					guiConfirmedFields: 4,
					automaticConfirmedFields: 2,
				},
			],
		},
	};
}
beforeEach(() => {
	vi.clearAllMocks();
	apiFetch.mockResolvedValue(payload());
});

describe("coverage page heading", () => {
	for (const locale of ["ja", "en"] as const) {
		for (const state of ["loading", "error", "loaded"] as const) {
			it(`keeps the ${locale} page heading visible while ${state}`, async () => {
				if (state === "loading")
					apiFetch.mockReturnValue(new Promise(() => {}));
				else if (state === "error")
					apiFetch.mockRejectedValue(new Error("offline"));
				renderWithQuery(<ApiCoverageClient />, locale);
				if (state === "loaded") await screen.findByTestId("current-notice");
				if (state === "error")
					await screen.findByText(messagesFor(locale).apiCoverage.loadFailed);
				expect(
					screen.getByRole("heading", {
						level: 1,
						name: locale === "ja" ? "API カバレッジ" : "API coverage",
					}),
				).toBeInTheDocument();
			});
		}
	}
});

describe("ApiCoverageClient current source census", () => {
	it("shows scoped app and mock-transport proof while keeping source-only and provider evidence separate", async () => {
		const data = payload();
		const endpoint = data.current.endpoints[0];
		if (!endpoint) throw new Error("Missing endpoint fixture");
		apiFetch.mockResolvedValue({
			...data,
			providerEvidence,
			operationLedger: buildOperationLedger(
				data.current,
				{
					schemaVersion: 2,
					sdkVersion: data.sdk.installed,
					operations: [
						{
							sdkMethod: endpoint.sdkMethod,
							httpVerb: endpoint.httpVerb,
							path: endpoint.path,
							scope: "live",
							scenario: "Create an RTMP input for a new Live run.",
							entrypoint: {
								httpVerb: "POST",
								path: "/api/live-channels",
								anchor: "export async function POST",
							},
							transport: {
								file: "packages/worker/src/rtmp.ts",
								anchor: "api.encoding.inputs.rtmp.create(",
							},
							contractTest: {
								file: "packages/worker/src/rtmp.test.ts",
								anchor: "expect(path).toBe('/v1/encoding/inputs/rtmp')",
							},
							provider: "unverified",
						},
					],
				},
				data.sdk.installed,
			),
		});
		renderWithQuery(<ApiCoverageClient />);
		const confirmed = await screen.findByRole("row", {
			name: /encoding\.inputs\.rtmp\.create/,
		});
		expect(confirmed).toHaveTextContent("App workflow confirmed");
		expect(confirmed).toHaveTextContent("Mock transport passed");
		expect(confirmed).not.toHaveTextContent("Provider run pending");
		const providerCount = screen.getByText("Operations with provider runs");
		expect(providerCount.nextElementSibling).toHaveTextContent("1 / 3");
		const history = within(confirmed).getByText("Provider run history (2)");
		expect(history.closest("details")).not.toHaveAttribute("open");
		fireEvent.click(history);
		expect(history.closest("details")).toHaveAttribute("open");
		for (const value of [
			"2026-11-19",
			"Live input trial",
			"RTMP input was created",
			"2.294.0",
			"2.294.1",
			"qa-live-2026-11-19",
		])
			expect(within(confirmed).getByText(value)).toBeVisible();
		expect(within(confirmed).getAllByText(revision)).toHaveLength(2);
		expect(within(confirmed).getAllByText("Tested app revision")).toHaveLength(
			2,
		);
		expect(within(confirmed).getAllByText("1.279.0")).toHaveLength(2);
		expect(within(confirmed).getByText("2026-11-19")).toHaveAttribute(
			"datetime",
			"2026-11-19",
		);
		expect(within(confirmed).getAllByText("Requested encoder")).toHaveLength(1);
		expect(within(confirmed).getAllByText("Observed encoder")).toHaveLength(1);
		expect(
			within(confirmed).getByText("Create an RTMP input for a new Live run."),
		).toBeInTheDocument();
		const unrecorded = screen.getByRole("row", {
			name: /encoding\.inputs\.rtmp\.list/,
		});
		expect(unrecorded).toHaveTextContent("Review pending");
		expect(unrecorded).not.toHaveTextContent(/Provider run/);
		fireEvent.change(screen.getByRole("combobox", { name: "Provider runs" }), {
			target: { value: "recorded" },
		});
		expect(unrecorded).not.toBeInTheDocument();
		expect(screen.getByText("encoding.inputs.rtmp.create")).toBeInTheDocument();
		fireEvent.change(screen.getByRole("combobox", { name: "Workflow scope" }), {
			target: { value: "live" },
		});
		fireEvent.change(
			screen.getByRole("combobox", { name: "App reachability" }),
			{ target: { value: "app-confirmed" } },
		);
		expect(
			screen.queryByRole("row", { name: /encoding\.inputs\.rtmp\.list/ }),
		).not.toBeInTheDocument();
		fireEvent.change(
			screen.getByRole("textbox", { name: "Search endpoints" }),
			{
				target: { value: "2.294.1" },
			},
		);
		expect(confirmed).toBeInTheDocument();
		const fetchCsv = vi.fn(
			async (_url: string, _init?: RequestInit) =>
				new Response("path,method\n/encoding/inputs/rtmp,POST", {
					headers: { "Content-Type": "text/csv; charset=utf-8" },
				}),
		);
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(function (this: HTMLAnchorElement) {
				expect(this.download).toBe("encoding-api-coverage.csv");
			});
		const createObjectURL = vi.fn(() => "blob:coverage-fixture");
		vi.stubGlobal("fetch", fetchCsv);
		vi.stubGlobal(
			"URL",
			class extends URL {
				static createObjectURL = createObjectURL;
				static revokeObjectURL = vi.fn();
			},
		);
		const org = "00000000-0000-4000-8000-000000000001";
		installTenantFetch(org);
		try {
			fireEvent.click(
				screen.getByRole("button", { name: "Download matching CSV" }),
			);
			await waitFor(() => expect(click).toHaveBeenCalledOnce());
			const call = fetchCsv.mock.calls[0];
			if (!call)
				throw new Error("CSV request did not reach the tenant-bound fetch");
			const url = new URL(call[0], "http://test");
			expect(url.pathname).toBe("/api/settings/api-coverage");
			expect(new Headers(call[1]?.headers).get("x-bitovp-expected-org")).toBe(
				org,
			);
			expect(Object.fromEntries(url.searchParams)).toMatchObject({
				format: "csv",
				scope: "live",
				reachability: "app-confirmed",
				provider: "recorded",
				q: "2.294.1",
			});
			expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
			fetchCsv.mockResolvedValueOnce(
				Response.json({ error: "Organization changed" }, { status: 409 }),
			);
			fireEvent.click(
				screen.getByRole("button", { name: "Download matching CSV" }),
			);
			expect(await screen.findByRole("alert")).toHaveTextContent(
				"Could not download the CSV.",
			);
			expect(click).toHaveBeenCalledOnce();
		} finally {
			click.mockRestore();
			vi.unstubAllGlobals();
		}
	});

	it("localizes the dated provider history independently of the app route ledger", async () => {
		apiFetch.mockResolvedValue({ ...payload(), providerEvidence });
		renderWithQuery(<ApiCoverageClient />, "ja");
		const history = await screen.findByText("実機試験の記録（2 件）");
		fireEvent.click(history);
		const details = history.closest("details");
		if (!details) throw new Error("Missing run disclosure");
		expect(within(details).getByText("ライブ入力試験")).toBeVisible();
		expect(within(details).getByText("RTMP 入力を作成できた")).toBeVisible();
		expect(
			within(details).getAllByText("試験時のアプリのリビジョン"),
		).toHaveLength(2);
		expect(within(details).getByText("指定エンコーダー")).toBeVisible();
		expect(within(details).getByText("実行時エンコーダー")).toBeVisible();
		expect(screen.getByRole("option", { name: "実機試験あり" })).toHaveValue(
			"recorded",
		);
		expect(
			screen.getByText("実機試験は記録日時点の結果です。"),
		).toBeInTheDocument();
	});

	it("shows GUI and automatic POST field coverage alongside source operation coverage", async () => {
		renderWithQuery(<ApiCoverageClient />);
		await screen.findByText("packages/worker/src/rtmp.ts:42");
		expect(
			screen.queryByRole("combobox", { name: "Provider runs" }),
		).not.toBeInTheDocument();
		expect(
			screen.queryByText("Operations with provider runs"),
		).not.toBeInTheDocument();
		expect(
			screen.getByRole("row", { name: /encoding\.inputs\.rtmp\.create/ }),
		).toHaveTextContent("Review pending");
		expect(apiFetch).toHaveBeenCalledWith("/api/settings/api-coverage");
		expect(screen.getAllByText("/encoding/inputs/rtmp")).toHaveLength(2);
		expect(screen.getByText("encoding.inputs.rtmp.list")).toBeInTheDocument();
		const parameters = screen.getByTestId("post-parameter-coverage");
		for (const text of [
			"2026-11-29",
			"1.289.0",
			"6 / 10",
			"60.0%",
			"GUI 4",
			"Automatic 2",
			"2 / 2",
		])
			expect(parameters).toHaveTextContent(text);
		expect(screen.queryByTestId("parameter-snapshot")).not.toBeInTheDocument();
		const provenance = screen.getByTestId("current-provenance");
		for (const text of [
			"2026-09-07T12:00:00Z",
			"a".repeat(40),
			"b".repeat(64),
			"c".repeat(64),
		])
			expect(provenance).toHaveTextContent(text);
		expect(screen.getByTestId("sdk-notice")).toHaveTextContent(/match/i);
		expect(screen.getByTestId("current-notice")).toHaveTextContent(/dynamic/i);
		expect(screen.queryByText("Not implemented")).not.toBeInTheDocument();
		expect(
			screen.queryByTestId("request-field-inventory"),
		).not.toBeInTheDocument();
	});
	it.each([
		{
			locale: "en",
			label: "Breakdown by API family",
			exclusions: [
				"SFTP inputs and outputs",
				"HLS subtitle drmId",
				"Progressive WebM DRM",
				"Stream.outputs",
			],
		},
		{
			locale: "ja",
			label: "API 分類ごとの内訳",
			exclusions: [
				"SFTP 入出力",
				"HLS 字幕の drmId",
				"Progressive WebM の DRM",
				"Stream.outputs",
			],
		},
	] as const)("shows the latest POST exclusions in $locale", async ({
		locale,
		label,
		exclusions,
	}) => {
		renderWithQuery(<ApiCoverageClient />, locale);
		const breakdown = await screen.findByText(label);
		fireEvent.click(breakdown);
		for (const exclusion of exclusions)
			expect(screen.getByText(exclusion, { exact: false })).toBeVisible();
	});
	it("marks the scope when an official POST definition is unavailable", async () => {
		const data = payload();
		data.postParameterCoverage.summary.documentedOperations = 1;
		apiFetch.mockResolvedValue(data);
		renderWithQuery(<ApiCoverageClient />);
		const parameters = await screen.findByTestId("post-parameter-coverage");
		expect(parameters).toHaveTextContent("1 / 2");
		expect(parameters).toHaveTextContent(/available official definitions/i);
	});
	it("reports SDK mismatch without displaying a stale parameter rate", async () => {
		const data = payload();
		data.sdk = { installed: "1.281.0", surveyed: "1.280.0", stale: true };
		apiFetch.mockResolvedValue({ ...data, postParameterCoverage: null });
		renderWithQuery(<ApiCoverageClient />);
		const notice = await screen.findByTestId("sdk-notice");
		for (const text of ["1.281.0", "1.280.0"])
			expect(notice).toHaveTextContent(text);
		expect(notice).toHaveTextContent(/differs/);
		expect(screen.getByTestId("post-parameter-coverage")).not.toHaveTextContent(
			"60.0%",
		);
	});
	it("filters by explicit family and source status", async () => {
		renderWithQuery(<ApiCoverageClient />);
		await screen.findByText("encoding.outputs.s3.create");
		fireEvent.change(screen.getByRole("combobox", { name: "Family" }), {
			target: { value: "inputs" },
		});
		fireEvent.change(screen.getByRole("combobox", { name: "State" }), {
			target: { value: "source-confirmed" },
		});
		expect(screen.getByText("encoding.inputs.rtmp.create")).toBeInTheDocument();
		expect(
			screen.queryByText("encoding.inputs.rtmp.list"),
		).not.toBeInTheDocument();
		expect(
			screen.queryByText("encoding.outputs.s3.create"),
		).not.toBeInTheDocument();
	});
	it.each([
		"packages/worker/src/rtmp.ts:42",
		"RTMP.CREATE",
		"POST /encoding/inputs/rtmp",
	])("searches evidence, method and path/verb: %s", async (search) => {
		renderWithQuery(<ApiCoverageClient />);
		await screen.findByText("encoding.outputs.s3.create");
		fireEvent.change(screen.getByRole("textbox"), {
			target: { value: search },
		});
		expect(screen.getByText("encoding.inputs.rtmp.create")).toBeInTheDocument();
		expect(
			screen.queryByText("encoding.inputs.rtmp.list"),
		).not.toBeInTheDocument();
	});
	it("limits to 50 rows and resets pagination on every filter change", async () => {
		const data = payload();
		const first = data.current.endpoints[0];
		if (!first) throw new Error("Missing endpoint fixture");
		data.current.endpoints = Array.from({ length: 52 }, (_, i) => ({
			...first,
			path: `/encoding/inputs/${i}`,
			sdkMethod: `encoding.inputs.${i}.create`,
		}));
		apiFetch.mockResolvedValue(data);
		renderWithQuery(<ApiCoverageClient />);
		await screen.findByText("/encoding/inputs/0");
		expect(
			within(screen.getByTestId("current-endpoints")).getAllByRole("row"),
		).toHaveLength(51);
		for (const [role, name, value] of [
			["textbox", "Search endpoints", "encoding"],
			["combobox", "Family", "inputs"],
			["combobox", "State", "source-confirmed"],
		] as const) {
			fireEvent.click(screen.getByRole("button", { name: "Next" }));
			expect(screen.getByText("/encoding/inputs/51")).toBeInTheDocument();
			fireEvent.change(screen.getByRole(role, { name }), { target: { value } });
			expect(screen.getByText("/encoding/inputs/0")).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Prev" })).toBeDisabled();
		}
	});
	it.each([
		"en",
		"ja",
	] as const)("localizes notices and empty results (%s)", async (locale) => {
		renderWithQuery(<ApiCoverageClient />, locale);
		await screen.findByTestId("current-provenance");
		expect(screen.getByTestId("current-notice")).toHaveTextContent(
			locale === "en"
				? /not execution or paid validation/
				: /実行時・課金時の挙動には別途検証が必要/,
		);
		expect(screen.getByTestId("post-parameter-coverage")).toHaveTextContent(
			locale === "en" ? /Audited POST parameter support/i : /POST 項目の対応率/,
		);
		fireEvent.change(screen.getByRole("textbox"), {
			target: { value: "nonexistent" },
		});
		expect(screen.getByTestId("no-matches")).toHaveTextContent(
			locale === "en" ? /No endpoints/ : /一致/,
		);
		expect(
			screen
				.getAllByRole("button")
				.every((button) => (button as HTMLButtonElement).disabled),
		).toBe(true);
	});
	it("shows loading without fabricated data", () => {
		apiFetch.mockReturnValue(new Promise(() => {}));
		renderWithQuery(<ApiCoverageClient />);
		expect(
			screen.getByText("Loading the coverage census…"),
		).toBeInTheDocument();
		expect(screen.queryByTestId("current-provenance")).not.toBeInTheDocument();
	});
	it("shows failure without leaking underlying diagnostic", async () => {
		apiFetch.mockRejectedValue(new Error("secret diagnostic"));
		renderWithQuery(<ApiCoverageClient />);
		expect(
			await screen.findByText("Loading the coverage census failed"),
		).toBeInTheDocument();
		expect(screen.queryByText(/secret diagnostic/)).not.toBeInTheDocument();
	});
});
