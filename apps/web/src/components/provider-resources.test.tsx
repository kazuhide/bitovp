import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";
import { ProviderResources } from "./provider-resources";
import { ResourceDiagnostics } from "./resource-diagnostics";

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	apiFetch,
}));

it("reveals deletion only after the provider resource detail is retrieved", async () => {
	apiFetch.mockReset();
	const endpoint = "/api/encoding-jobs/job/resources";
	const id = "11111111-1111-4111-8111-111111111111";
	let found = false;
	apiFetch.mockImplementation(async (url: string) => {
		const search = new URL(url, "http://fixture.invalid").searchParams;
		if (!search.size)
			return {
				canManage: true,
				canRemove: true,
				resources: [{ id, step: "stream:video", attempt: 1 }],
			};
		if (!found) throw new ApiError(502, "test failure");
		return { fields: { id } };
	});
	const user = userEvent.setup();
	renderWithQuery(<ProviderResources endpoint={endpoint} />);
	await user.click(screen.getByText("Inspect provider resources"));
	const choices = await screen.findByRole("combobox", { name: "Resource" });
	await user.selectOptions(
		choices,
		screen.getByRole("option", { name: `stream:video · ${id}` }),
	);
	expect(await screen.findByRole("alert")).toBeVisible();
	expect(
		screen.queryByRole("button", { name: "Remove from provider" }),
	).not.toBeInTheDocument();
	found = true;
	await user.click(screen.getByRole("button", { name: "Retry" }));
	expect(
		await screen.findByRole("button", { name: "Remove from provider" }),
	).toBeVisible();
});

it("requires fresh stream ID confirmation after the filter collection changes", async () => {
	apiFetch.mockReset();
	const endpoint = "/api/encoding-jobs/job/resources";
	const id = "11111111-1111-4111-8111-111111111111";
	const filterId = "22222222-2222-4222-8222-222222222222";
	const replacement = "33333333-3333-4333-8333-333333333333";
	let listedId = filterId;
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (init?.method === "DELETE")
			return { state: "REMOVED", disposition: "removed" };
		const search = new URL(url, "http://fixture.invalid").searchParams;
		if (search.get("view") === "filterCollection")
			return { filterIds: [listedId], pending: false };
		if (search.size) return { fields: { id } };
		return {
			canManage: true,
			canRemove: true,
			resources: [
				{ id, step: "stream:video", attempt: 1, hasFilterCollection: true },
			],
		};
	});
	const user = userEvent.setup();
	const { client } = renderWithQuery(<ProviderResources endpoint={endpoint} />);
	await user.click(screen.getByText("Inspect provider resources"));
	await user.selectOptions(
		await screen.findByRole("combobox", { name: "Resource" }),
		screen.getByRole("option", { name: `stream:video · ${id}` }),
	);
	await user.click(
		screen.getByRole("button", { name: "Remove all filter attachments" }),
	);
	const confirm = await screen.findByRole("button", {
		name: "Remove all attachments",
	});
	expect(await screen.findByText(filterId)).toBeVisible();
	expect(confirm).toBeDisabled();
	await user.type(screen.getByRole("textbox", { name: "Stream ID" }), id);
	listedId = replacement;
	await act(async () =>
		client.invalidateQueries({ queryKey: ["provider-resources", endpoint] }),
	);
	expect(await screen.findByText(replacement)).toBeVisible();
	const newConfirm = screen.getByRole("button", {
		name: "Remove all attachments",
	});
	expect(screen.getByRole("textbox", { name: "Stream ID" })).toHaveValue("");
	expect(newConfirm).toBeDisabled();
	await user.type(screen.getByRole("textbox", { name: "Stream ID" }), id);
	await user.click(newConfirm);
	const write = apiFetch.mock.calls.find(
		([, request]) => request?.method === "DELETE",
	);
	expect(write?.[0]).toBe(endpoint);
	expect(JSON.parse(write?.[1].body)).toEqual({
		step: "stream:video",
		attempt: 1,
		confirmResourceId: id,
		filters: {
			mode: "collection",
			filterIds: [replacement],
			operationId: expect.any(String),
		},
	});
});

it("reads measurements only after selecting Output information and resets to details for another muxing", async () => {
	apiFetch.mockReset();
	const endpoint = "/api/encoding-jobs/job/resources";
	apiFetch.mockImplementation(async (url: string) => {
		const query = new URL(url, "http://fixture.invalid").searchParams;
		if (!query.size)
			return {
				canManage: false,
				canRemove: false,
				resources: [
					{
						step: "muxing:wav",
						id: "recorded-wav",
						attempt: 2,
						hasList: true,
						hasInformation: true,
					},
					{
						step: "muxing:webm",
						id: "recorded-webm",
						attempt: 0,
						hasList: true,
					},
				],
			};
		if (query.get("view") === "information")
			return { fields: { fileSizeBytes: 0, containerBitrateBps: 64000 } };
		return {
			fields: {
				id:
					query.get("step") === "muxing:wav" ? "recorded-wav" : "recorded-webm",
			},
		};
	});
	const user = userEvent.setup();
	renderWithQuery(<ProviderResources endpoint={endpoint} />);
	await user.click(screen.getByText("Inspect provider resources"));
	const options = await screen.findByRole("combobox", { name: "Resource" });
	await user.selectOptions(
		options,
		screen.getByRole("option", { name: "muxing:wav · recorded-wav" }),
	);
	expect(await screen.findByText("recorded-wav")).toBeVisible();
	expect(apiFetch).toHaveBeenCalledTimes(2);
	await user.click(screen.getByRole("button", { name: "Output information" }));
	expect(await screen.findByText("Size (bytes)")).toBeVisible();
	expect(screen.getByText("0")).toBeVisible();
	expect(screen.queryByText("Duration (seconds)")).not.toBeInTheDocument();
	expect(apiFetch).toHaveBeenLastCalledWith(
		`${endpoint}?step=muxing%3Awav&attempt=2&view=information&offset=0`,
		expect.objectContaining({ signal: expect.anything() }),
	);
	await user.selectOptions(
		options,
		screen.getByRole("option", { name: "muxing:webm · recorded-webm" }),
	);
	expect(await screen.findByText("recorded-webm")).toBeVisible();
	expect(
		screen.queryByRole("button", { name: "Output information" }),
	).not.toBeInTheDocument();
});

it("pages short provider diagnostics in both directions without skipping results", async () => {
	const endpoint = "/api/encoding-jobs/job/resources";
	apiFetch.mockReset();
	apiFetch.mockImplementation(async (url: string) => {
		const query = new URL(url, "http://fixture.invalid").searchParams;
		if (!query.size)
			return {
				canManage: false,
				canRemove: false,
				resources: [
					{
						step: "stream:video",
						id: "recorded-video",
						attempt: 2,
						diagnostics: [
							{
								key: "psnr",
								label: "Provider PSNR",
								labelJa: "BitmovinのPSNR",
							},
						],
					},
				],
			};
		if (query.get("view") === "diagnostic") {
			const pages: Record<
				string,
				{ scores: number[]; nextOffset: number | null }
			> = {
				"0": { scores: [39], nextOffset: 1 },
				"1": { scores: [41, 42], nextOffset: 3 },
				"3": { scores: [46], nextOffset: null },
			};
			const page = pages[query.get("offset") ?? ""];
			if (!page) throw new Error("Unexpected diagnostic page");
			return {
				items: page.scores.map((psnrDb) => ({ id: `psnr:${psnrDb}`, psnrDb })),
				total: 4,
				nextOffset: page.nextOffset,
			};
		}
		return { fields: { id: "recorded-video" } };
	});
	const user = userEvent.setup();
	renderWithQuery(<ProviderResources endpoint={endpoint} />);
	await user.click(screen.getByText("Inspect provider resources"));
	await user.selectOptions(
		await screen.findByRole("combobox", { name: "Resource" }),
		screen.getByRole("option", { name: "stream:video · recorded-video" }),
	);
	expect(await screen.findByText("recorded-video")).toBeVisible();
	expect(apiFetch).toHaveBeenCalledTimes(2);

	await user.selectOptions(
		screen.getByRole("combobox", { name: "Diagnostics" }),
		"psnr",
	);
	expect(await screen.findByText("39")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Next page" }));
	expect(await screen.findByText("41")).toBeVisible();
	expect(await screen.findByText("42")).toBeVisible();
	expect(apiFetch).toHaveBeenLastCalledWith(
		`${endpoint}?step=stream%3Avideo&attempt=2&view=diagnostic&diagnostic=psnr&offset=1`,
		expect.objectContaining({ signal: expect.anything() }),
	);
	await user.click(screen.getByRole("button", { name: "Next page" }));
	expect(await screen.findByText("46")).toBeVisible();
	expect(apiFetch).toHaveBeenLastCalledWith(
		`${endpoint}?step=stream%3Avideo&attempt=2&view=diagnostic&diagnostic=psnr&offset=3`,
		expect.objectContaining({ signal: expect.anything() }),
	);
	expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
	await user.click(screen.getByRole("button", { name: "Previous page" }));
	expect(await screen.findByText("41")).toBeVisible();
	expect(await screen.findByText("42")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Previous page" }));
	expect(await screen.findByText("39")).toBeVisible();
	expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
});

it.each([
	true,
	false,
])("localizes Nielsen diagnostics when enabled is %s", async (enabled) => {
	apiFetch.mockReset();
	apiFetch.mockResolvedValue({ fields: { pcmToId3TaggingEnabled: enabled } });
	renderWithQuery(
		<ResourceDiagnostics
			endpoint="/api/encoding-jobs/job/resources"
			subject={{ id: "encoding", step: "encoding", attempt: 1 }}
			choices={[{ key: "nielsen", label: "Nielsen", labelJa: "Nielsen" }]}
			fixedDiagnostic="nielsen"
		/>,
		"ja",
	);
	expect(
		await screen.findByText("Nielsen PCM から ID3 への変換"),
	).toBeVisible();
	expect(screen.getByText(enabled ? "有効" : "無効")).toBeVisible();
	expect(screen.queryByText(String(enabled))).not.toBeInTheDocument();
});
