import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";
import { NativeEncodingClient } from "./native-encoding-client";

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/api")>()),
	apiFetch,
}));

const primaryId = "00000000-0000-4000-8000-000000000001";
const secondaryId = "00000000-0000-4000-8000-000000000002";
const resourceId = "00000000-0000-4000-8000-000000000003";
const template = { id: resourceId, name: "Studio template", type: "LIVE" };

beforeEach(() => {
	apiFetch.mockReset();
	apiFetch.mockImplementation(async (url: string) => {
		if (url === "/api/auth/session") {
			return { mode: "none", configured: true, authenticated: true };
		}
		if (url.startsWith("/api/encoding-native/operations?")) {
			return {
				scopeVersion: primaryId,
				rows: [
					{
						id: secondaryId,
						action: "create-template",
						providerId: resourceId,
						state: "ACCEPTED",
						createdAt: "2026-12-01T00:00:00.000Z",
					},
				],
			};
		}
		if (url === "/api/bitmovin-accounts") {
			return [
				{ id: primaryId, label: "Studio" },
				{ id: secondaryId, label: "Archive" },
			];
		}
		const params = new URL(url, "https://test").searchParams;
		if (params.get("view") === "metadata") return { keyCount: 0 };
		if (params.get("view") === "type") return { resourceType: "S3" };
		if (params.get("kind") === "video-codecs") {
			const item = {
				id: resourceId,
				name: "Main encoder",
				width: 1920,
				height: 1080,
				bitrateBps: 1800000,
				frameRate: 29.97,
				...(params.get("protocol") === "h264"
					? { slices: 135, presetConfiguration: "VOD_STANDARD" }
					: {
							accessUnitDelimiter: true,
							bPyramid: false,
							encodingMode: "SINGLE_PASS",
						}),
			};
			return params.has("id")
				? { item }
				: { offset: 0, totalCount: 1, items: [item] };
		}
		if (params.get("kind") === "filters") {
			return {
				offset: 0,
				totalCount: 1,
				items: [{ id: resourceId, name: "Scale filter" }],
			};
		}
		if (params.has("id")) return { item: template };
		if (params.get("bitmovinAccountId") === secondaryId) {
			return { offset: 0, totalCount: 0, items: [] };
		}
		if (params.get("kind") === "watch-folders") {
			return {
				offset: 0,
				totalCount: 1,
				items: [{ id: resourceId, name: "Incoming", status: "STARTED" }],
			};
		}
		if (params.get("kind") === "outputs") {
			return {
				offset: 0,
				totalCount: 1,
				items: [
					{
						...template,
						name: params.get("protocol") === "cdn" ? "CDN output" : "S3 output",
					},
				],
			};
		}
		if (params.get("offset") === "1")
			throw new ApiError(502, "Raw provider response", {
				code: "PROVIDER_READ_FAILED",
			});
		return { offset: 0, totalCount: 2, items: [template] };
	});
});

describe("NativeEncodingClient", () => {
	it("links catalog creation and verified removal to the selected account and resource", async () => {
		renderWithQuery(<NativeEncodingClient />);
		expect(
			await screen.findByRole("link", { name: "Create resource" }),
		).toHaveAttribute(
			"href",
			`/settings/encoding-native/operations?group=templates&account=${primaryId}&action=create-template`,
		);
		expect(
			screen.queryByRole("link", { name: "Review deletion" }),
		).not.toBeInTheDocument();
		fireEvent.click(
			await screen.findByRole("button", { name: /Studio template/ }),
		);
		expect(
			await screen.findByRole("link", { name: "Review deletion" }),
		).toHaveAttribute(
			"href",
			`/settings/encoding-native/operations?group=templates&account=${primaryId}&action=delete-template&resource=${resourceId}`,
		);
		fireEvent.change(
			screen.getByRole("combobox", { name: "Bitmovin account" }),
			{ target: { value: secondaryId } },
		);
		expect(
			screen.queryByRole("link", { name: "Review deletion" }),
		).not.toBeInTheDocument();
	});

	it("opens account-bound details and closes them when switching resources and accounts", async () => {
		renderWithQuery(<NativeEncodingClient />);
		fireEvent.click(
			await screen.findByRole("button", { name: /Studio template/ }),
		);
		expect(await screen.findByText(resourceId)).toBeInTheDocument();
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/encoding-native?kind=templates&bitmovinAccountId=${primaryId}&id=${resourceId}`,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		fireEvent.change(screen.getByRole("combobox", { name: "Resource" }), {
			target: { value: "watch-folders" },
		});
		expect(
			await screen.findByRole("button", { name: /Incoming/ }),
		).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText(resourceId)).toBeNull();
		fireEvent.change(
			screen.getByRole("combobox", { name: "Bitmovin account" }),
			{ target: { value: secondaryId } },
		);
		expect(
			await screen.findByText("No resources on this page."),
		).toBeInTheDocument();
		expect(screen.queryByText("Incoming")).toBeNull();
	});

	it("uses the actual page size to advance and offers Back when a following page fails", async () => {
		renderWithQuery(<NativeEncodingClient />);
		await screen.findByText("Studio template");
		fireEvent.change(screen.getByRole("combobox", { name: "Template type" }), {
			target: { value: "LIVE" },
		});
		await waitFor(() =>
			expect(apiFetch).toHaveBeenCalledWith(
				`/api/encoding-native?kind=templates&bitmovinAccountId=${primaryId}&offset=0&type=LIVE`,
				expect.anything(),
			),
		);
		fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Could not load resources from Bitmovin.",
		);
		const disclosure = screen.getByText("Error code", { selector: "summary" });
		expect(disclosure.closest("details")).not.toHaveAttribute("open");
		expect(screen.queryByText("Raw provider response")).not.toBeInTheDocument();
		fireEvent.click(disclosure);
		expect(
			screen.getByRole("button", { name: /copy.*PROVIDER_READ_FAILED/i }),
		).toBeVisible();
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/encoding-native?kind=templates&bitmovinAccountId=${primaryId}&offset=1&type=LIVE`,
			expect.anything(),
		);
		fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
		expect(await screen.findByText("Studio template")).toBeInTheDocument();
	});

	it("keeps the selected output protocol in list and detail requests", async () => {
		renderWithQuery(<NativeEncodingClient />);
		await screen.findByText("Studio template");
		fireEvent.change(screen.getByRole("combobox", { name: "Resource" }), {
			target: { value: "outputs" },
		});
		fireEvent.click(await screen.findByRole("button", { name: /S3 output/ }));
		await screen.findByText(resourceId);
		fireEvent.change(
			screen.getByRole("combobox", { name: "Storage or protocol" }),
			{ target: { value: "cdn" } },
		);
		const cdnRow = await screen.findByRole("button", { name: /CDN output/ });
		expect(cdnRow).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText(resourceId)).toBeNull();
		fireEvent.click(cdnRow);
		await screen.findByText(resourceId);
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/encoding-native?kind=outputs&bitmovinAccountId=${primaryId}&protocol=cdn&id=${resourceId}`,
			expect.anything(),
		);
	});

	it("opens metadata counts and generic output types on demand in the selected account", async () => {
		renderWithQuery(<NativeEncodingClient />);
		await screen.findByText("Studio template");
		fireEvent.change(screen.getByRole("combobox", { name: "Resource" }), {
			target: { value: "outputs" },
		});
		fireEvent.click(await screen.findByRole("button", { name: /S3 output/ }));
		const metadata = await screen.findByRole("button", {
			name: "Check metadata",
		});
		expect(apiFetch.mock.calls.some(([url]) => url.includes("view="))).toBe(
			false,
		);
		fireEvent.click(metadata);
		expect(
			await screen.findByText("Custom metadata fields"),
		).toBeInTheDocument();
		expect(screen.getByText("0")).toBeInTheDocument();
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/encoding-native?kind=outputs&bitmovinAccountId=${primaryId}&protocol=s3&id=${resourceId}&view=metadata`,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);

		fireEvent.change(
			screen.getByRole("combobox", { name: "Storage or protocol" }),
			{ target: { value: "" } },
		);
		expect(screen.queryByText("Custom metadata fields")).toBeNull();
		fireEvent.click(await screen.findByRole("button", { name: /S3 output/ }));
		fireEvent.click(await screen.findByRole("button", { name: "Check type" }));
		expect(
			await screen.findByText("S3", { selector: "dd" }),
		).toBeInTheDocument();
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/encoding-native?kind=outputs&bitmovinAccountId=${primaryId}&id=${resourceId}&view=type`,
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});

	it("opens readable codec fields and requests unfiltered resources when switching to Filters", async () => {
		renderWithQuery(<NativeEncodingClient />);
		await screen.findByText("Studio template");
		const resource = screen.getByRole("combobox", { name: "Resource" });
		fireEvent.change(resource, { target: { value: "video-codecs" } });
		expect(screen.getByRole("combobox", { name: "Type" })).toHaveValue("h264");
		fireEvent.click(
			await screen.findByRole("button", { name: /Main encoder/ }),
		);
		expect(await screen.findByText("1920 × 1080")).toBeInTheDocument();
		expect(screen.getByText("1.8 Mbps")).toBeInTheDocument();
		expect(screen.getByText("29.97 fps")).toBeInTheDocument();
		expect(screen.getByText("VOD_STANDARD")).toBeInTheDocument();
		expect(screen.getByText("135")).toBeInTheDocument();
		fireEvent.change(screen.getByRole("combobox", { name: "Type" }), {
			target: { value: "h265" },
		});
		fireEvent.click(
			await screen.findByRole("button", { name: /Main encoder/ }),
		);
		expect(await screen.findByText("SINGLE_PASS")).toBeInTheDocument();
		expect(screen.queryByText("135")).toBeNull();
		expect(
			screen.getByText("Access unit delimiter (AUD)").nextElementSibling,
		).toHaveTextContent("On");
		expect(
			screen.getByText("B-frame pyramid").nextElementSibling,
		).toHaveTextContent("Off");
		fireEvent.change(resource, { target: { value: "filters" } });
		expect(screen.getByRole("combobox", { name: "Type" })).toHaveValue("");
		expect(
			await screen.findByRole("button", { name: /Scale filter/ }),
		).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText("29.97 fps")).toBeNull();
		expect(apiFetch).toHaveBeenCalledWith(
			`/api/encoding-native?kind=filters&bitmovinAccountId=${primaryId}&offset=0`,
			expect.anything(),
		);
	});
});
