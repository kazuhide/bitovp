import { webcrypto } from "node:crypto";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_SESSION_HEADER,
} from "@/lib/creation-submission-contract";
import { renderWithQuery } from "@/test/render";
import type { WorkOrderPreview, WorkOrderPreviewRequest } from "./contract";
import { IntakeClient } from "./intake-client";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const firstJob = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
const secondJob = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
const oldDigest = "a".repeat(64);
const newDigest = "b".repeat(64);
const alpha = "<workOrder><source>alpha.mov</source></workOrder>";
const beta = "<workOrder><source>beta.mov</source></workOrder>";
const commonRow = {
	id: "edit-1",
	template: "Example preset",
	priority: 90,
	aisa: false,
	regions: ["AWS_AP_NORTHEAST_1"],
	errors: [],
	warnings: [],
	launchDigest: oldDigest,
};

function fixture(
	name: string,
	rows?: WorkOrderPreview["rows"],
): WorkOrderPreview {
	const empty = { inputMinutes: null, contractAddend: null, costUsd: null };
	return {
		rows: rows ?? [{ ...commonRow, name }],
		regionAllowlistActive: true,
		bundles: [],
		monthlyAisa: { all: empty, flagged: empty },
	};
}

type SubmitRequest = WorkOrderPreviewRequest & {
	submit: { id: string; digest: string };
};
type TestNetwork = {
	preview?: (
		request: WorkOrderPreviewRequest,
	) => Promise<WorkOrderPreview> | WorkOrderPreview;
	queue?: (
		request: SubmitRequest,
		headers: Headers,
	) => Promise<{ id: string }> | { id: string };
	lookup?: (headers: Headers) => Promise<{ id: string }> | { id: string };
};

function network({ preview, queue, lookup }: TestNetwork = {}) {
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") {
			return {
				mode: "password",
				configured: true,
				authenticated: true,
				loginKind: "password-form",
			};
		}
		if (url === "/api/presets") return [];
		if (url === "/api/work-orders") {
			const request = JSON.parse(String(init?.body));
			if (request.submit) return queue?.(request, new Headers(init?.headers));
			return await (preview?.(request) ??
				fixture(request.document === alpha ? "Alpha" : "Beta"));
		}
		if (url === "/api/encoding-jobs" && init?.method === "GET")
			return lookup?.(new Headers(init.headers));
		throw new Error(`Unexpected test request ${url}`);
	});
}

function form() {
	return renderWithQuery(<IntakeClient />);
}

function documentField() {
	return screen.getByLabelText("Work order document");
}

async function previewButton() {
	const button = screen.getByRole("button", { name: "Preview work orders" });
	await waitFor(() => expect(button).toBeEnabled());
	fireEvent.click(button);
}

function forRow(name: string) {
	const row = screen.getByRole("heading", { name }).closest("li");
	if (!row) throw new Error("Work order row unavailable");
	return within(row);
}

beforeEach(() => {
	vi.stubGlobal("crypto", webcrypto);
	vi.clearAllMocks();
	sessionStorage.clear();
});

describe("work order intake batch and file identity", () => {
	it("keeps reused order IDs independent across two documents in one mounted form", async () => {
		const sent: { seed: string; key: string | null }[] = [];
		network({
			queue: (request, headers) => {
				sent.push({ seed: request.seed, key: headers.get("Idempotency-Key") });
				return { id: request.document === alpha ? firstJob : secondJob };
			},
		});
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		fireEvent.click(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		);
		expect(
			await forRow("Alpha").findByRole("link", { name: "Open queued job" }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);

		fireEvent.change(documentField(), { target: { value: beta } });
		await previewButton();
		await screen.findByRole("heading", { name: "Beta" });
		expect(
			forRow("Beta").queryByRole("link", { name: "Open queued job" }),
		).toBeNull();
		fireEvent.click(
			forRow("Beta").getByRole("button", { name: "Queue encoding" }),
		);
		expect(
			await forRow("Beta").findByRole("link", { name: "Open queued job" }),
		).toHaveAttribute("href", `/vod/jobs/${secondJob}`);
		expect(new Set(sent.map(({ seed }) => seed)).size).toBe(2);
		expect(new Set(sent.map(({ key }) => key)).size).toBe(2);

		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		expect(
			forRow("Alpha").getByRole("link", { name: "Open queued job" }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
	});

	it("refuses preview and stale queue actions while reading the replacement file", async () => {
		const seen: string[] = [];
		const queue = vi.fn(() => ({ id: firstJob }));
		network({
			preview: (request) => {
				seen.push(request.document);
				return fixture(request.document === alpha ? "Alpha" : "Beta");
			},
			queue,
		});
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		const staleQueue = forRow("Alpha").getByRole("button", {
			name: "Queue encoding",
		});

		let completeFile!: (bytes: ArrayBuffer) => void;
		const file = new File([beta], "replacement.xml", {
			type: "application/xml",
		});
		Object.defineProperty(file, "arrayBuffer", {
			value: () =>
				new Promise<ArrayBuffer>((resolve) => {
					completeFile = resolve;
				}),
		});
		fireEvent.change(
			screen.getByLabelText("Choose or drop an XML or JSON file"),
			{ target: { files: [file] } },
		);
		expect(
			screen.getByRole("button", { name: "Preview work orders" }),
		).toBeDisabled();
		expect(screen.queryByRole("heading", { name: "Alpha" })).toBeNull();
		const inputForm = documentField().closest("form");
		if (!inputForm) throw new Error("Work order form unavailable");
		fireEvent.submit(inputForm);
		fireEvent.click(staleQueue);
		expect(seen).toEqual([alpha]);
		expect(queue).not.toHaveBeenCalled();

		await act(async () =>
			completeFile(new TextEncoder().encode(beta).buffer as ArrayBuffer),
		);
		expect(documentField()).toHaveValue(beta);
		await previewButton();
		await screen.findByRole("heading", { name: "Beta" });
		expect(seen).toEqual([alpha, beta]);
	});

	it("states the source and QC folder refusals in the intake screen", async () => {
		network({
			preview: () =>
				fixture("Needs changes", [
					{
						...commonRow,
						name: "Needs changes",
						errors: [
							"SUPPLEMENT_SOURCE_UNSUPPORTED",
							"QC_MIRROR_PATH_UNSUPPORTED",
						],
						launchDigest: undefined,
					},
				]),
		});
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Needs changes" });
		expect(
			forRow("Needs changes").getByText(
				"Choose a template without a separate caption source supplement.",
			),
		).toBeInTheDocument();
		expect(
			forRow("Needs changes").getByText(
				"Set a relative, non-empty QC mirror folder in the template.",
			),
		).toBeInTheDocument();
		expect(
			forRow("Needs changes").getByRole("button", { name: "Queue encoding" }),
		).toBeDisabled();
	});
});

describe("work order receipt recovery before a new template preview", () => {
	it("recovers the acknowledged job with the old digest after a template edit and reload", async () => {
		let currentDigest = oldDigest;
		let acceptedKey: string | null;
		let queued = 0;
		const calls: string[] = [];
		network({
			preview: () => {
				calls.push("preview");
				return fixture("Alpha", [
					{ ...commonRow, name: "Alpha", launchDigest: currentDigest },
				]);
			},
			queue: (request, headers) => {
				calls.push("submit");
				queued++;
				expect(request.submit.digest).toBe(oldDigest);
				acceptedKey = headers.get("Idempotency-Key");
				throw new Error("The response was lost.");
			},
			lookup: (headers) => {
				calls.push("lookup");
				expect(headers.get("Idempotency-Key")).toBe(acceptedKey);
				expect(headers.get(CREATE_REQUEST_DIGEST_HEADER)).toBe(oldDigest);
				expect(headers.has(CREATE_SESSION_HEADER)).toBe(true);
				return { id: firstJob };
			},
		});
		const initial = form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		fireEvent.click(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		);
		await screen.findByRole("alert");
		currentDigest = newDigest;
		initial.unmount();

		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		expect(calls).toEqual(["preview", "submit", "lookup", "preview"]);
		expect(queued).toBe(1);
		expect(
			forRow("Alpha").getByRole("link", { name: "Open queued job" }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		expect(
			forRow("Alpha").queryByRole("button", { name: "Queue encoding" }),
		).toBeNull();
	});

	it("leaves an unresolved earlier request sealed when the new preview uses different bytes", async () => {
		let currentDigest = oldDigest;
		const queue = vi.fn(() => {
			throw new Error("The response was lost.");
		});
		network({
			preview: () =>
				fixture("Alpha", [
					{ ...commonRow, name: "Alpha", launchDigest: currentDigest },
				]),
			queue,
			lookup: () => {
				throw new ApiError(404, "Receipt unavailable", {
					code: "CREATE_REQUEST_NOT_FOUND",
				});
			},
		});
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		fireEvent.click(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		);
		await screen.findByRole("alert");
		currentDigest = newDigest;

		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		expect(
			forRow("Alpha").getByText(
				"An earlier submission is still unresolved. Preview again to check its receipt.",
			),
		).toBeInTheDocument();
		expect(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		).toBeDisabled();
		expect(queue).toHaveBeenCalledTimes(1);

		currentDigest = oldDigest;
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		expect(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		).toBeEnabled();
	});
});
