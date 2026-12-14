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
import { SESSION_QUERY_KEY } from "@/lib/auth/use-session";
import {
	CREATE_REQUEST_DIGEST_HEADER,
	CREATE_SESSION_HEADER,
} from "@/lib/creation-submission-contract";
import { renderWithQuery } from "@/test/render";
import { workOrderRowKey } from "./batch-receipts";
import type { WorkOrderPreview, WorkOrderPreviewRequest } from "./contract";
import { intakeCopy } from "./copy";
import { IntakeClient } from "./intake-client";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const firstJob = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
const thirdJob = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";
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
	openBatch?: (proposal: string) => {
		seed: string;
		rows: Record<string, { requestSha256: string; resourceId?: string }>;
	};
	readSession?: () => Promise<void>;
	preview?: (
		request: WorkOrderPreviewRequest,
	) => Promise<WorkOrderPreview> | WorkOrderPreview;
	queue?: (
		request: SubmitRequest,
		headers: Headers,
	) => Promise<{ id: string }> | { id: string };
	lookup?: (headers: Headers) => Promise<{ id: string }> | { id: string };
};

function network({
	openBatch,
	preview,
	queue,
	lookup,
	readSession,
}: TestNetwork = {}) {
	apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
		if (url === "/api/auth/session") {
			await readSession?.();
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
			if (request.operation === "OPEN_BATCH")
				return openBatch?.(request.seed) ?? { seed: request.seed, rows: {} };
			if (request.submit)
				return {
					status: "QUEUED",
					enqueueConfirmed: true,
					...(await queue?.(request, new Headers(init?.headers))),
				};
			return await (preview?.(request) ??
				fixture(request.document === alpha ? "Alpha" : "Beta"));
		}
		if (url === "/api/encoding-jobs" && init?.method === "GET")
			return {
				status: "RUNNING",
				replayed: true,
				...(await lookup?.(new Headers(init.headers))),
			};
		throw new Error(`Unexpected test request ${url}`);
	});
}

function form() {
	return renderWithQuery(<IntakeClient copy={intakeCopy("en")} />);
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
		const accepted = new Map<string | null, string>();
		network({
			queue: (request, headers) => {
				const key = headers.get("Idempotency-Key");
				const id = request.document === alpha ? firstJob : secondJob;
				sent.push({ seed: request.seed, key });
				accepted.set(key, id);
				return { id };
			},
			lookup: (headers) => {
				const id = accepted.get(headers.get("Idempotency-Key"));
				if (!id) throw new Error("Missing accepted fixture");
				return { id };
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
	it.each([
		"accepted",
		"conflict",
	] as const)("keeps A and gates C on recovery of B (%s) after auth refresh and template drift", async (bReceipt) => {
		let currentDigest = oldDigest;
		const requests: SubmitRequest[] = [];
		const recorded = new Map<
			string | null,
			{ letter: string; digest: string; jobId: string }
		>();
		const calls: string[] = [];
		let finishRefresh: (() => void) | undefined;
		let holdRefresh = false;
		network({
			readSession: async () => {
				if (holdRefresh)
					await new Promise<void>((done) => {
						finishRefresh = done;
					});
			},
			preview: () => {
				calls.push("preview");
				return fixture(
					"Batch",
					["A", "B", "C"].map((letter) => ({
						...commonRow,
						id: letter,
						name: letter,
						launchDigest: currentDigest,
					})),
				);
			},
			queue: (request, headers) => {
				const { id: letter, digest: seal } = request.submit;
				calls.push(`submit ${letter}`);
				requests.push(request);
				const jobId =
					letter === "A" ? firstJob : letter === "B" ? secondJob : thirdJob;
				recorded.set(headers.get("Idempotency-Key"), {
					letter,
					digest: seal,
					jobId,
				});
				if (letter === "B") throw new Error("The response was lost.");
				return { id: jobId };
			},
			lookup: (headers) => {
				const prior = recorded.get(headers.get("Idempotency-Key"));
				if (!prior) throw new Error("Missing submitted test receipt");
				calls.push(`lookup ${prior.letter}`);
				expect(headers.get(CREATE_REQUEST_DIGEST_HEADER)).toBe(prior.digest);
				expect(prior.digest).toBe(oldDigest);
				expect(headers.has(CREATE_SESSION_HEADER)).toBe(true);
				if (prior.letter === "B" && bReceipt === "conflict")
					throw new ApiError(409, "Conflicting receipt", {
						code: "CREATE_REQUEST_CONFLICT",
					});
				return { id: prior.jobId };
			},
		});
		const initial = form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		fireEvent.click(
			forRow("A").getByRole("button", { name: "Queue encoding" }),
		);
		await forRow("A").findByRole("link", { name: "Open queued job" });

		const queueB = forRow("B").getByRole("button", { name: "Queue encoding" });
		holdRefresh = true;
		const refreshing = initial.client.refetchQueries({
			queryKey: SESSION_QUERY_KEY,
		});
		await waitFor(() => expect(queueB).toBeDisabled());
		holdRefresh = false;
		await act(async () => {
			finishRefresh?.();
			await refreshing;
		});
		expect(
			apiFetch.mock.calls.filter(([url]) => url === "/api/auth/session"),
		).toHaveLength(2);
		await waitFor(() => expect(queueB).toBeEnabled());
		fireEvent.click(queueB);
		await screen.findByText("The work order request failed.", { exact: true });

		currentDigest = newDigest;
		initial.unmount();
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		expect(calls).toEqual([
			"preview",
			"submit A",
			"submit B",
			"lookup A",
			"lookup B",
			"preview",
		]);
		expect(
			forRow("A").getByRole("link", { name: "Open queued job" }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		if (bReceipt === "accepted") {
			expect(
				forRow("B").getByRole("link", { name: "Open queued job" }),
			).toHaveAttribute("href", `/vod/jobs/${secondJob}`);
			expect(
				forRow("B").queryByRole("button", { name: "Queue encoding" }),
			).toBeNull();
		} else {
			expect(
				forRow("B").getByText(
					"This row’s receipt could not be verified. Preview again to check it.",
				),
			).toBeInTheDocument();
			expect(
				forRow("B").getByRole("button", { name: "Queue encoding" }),
			).toBeDisabled();
		}
		const next = forRow("C").getByRole("button", { name: "Queue encoding" });
		if (bReceipt === "conflict") {
			expect(next).toBeDisabled();
			fireEvent.click(next);
			fireEvent.click(
				screen.getByRole("button", { name: /Queue all eligible orders/ }),
			);
			expect(requests.map((request) => request.submit.id)).toEqual(["A", "B"]);
			return;
		}
		fireEvent.click(next);
		expect(
			await forRow("C").findByRole("link", { name: "Open queued job" }),
		).toHaveAttribute("href", `/vod/jobs/${thirdJob}`);
		expect(requests.map((request) => request.submit)).toEqual([
			{ id: "A", digest: oldDigest },
			{ id: "B", digest: oldDigest },
			{ id: "C", digest: newDigest },
		]);
		expect(new Set(requests.map(({ seed }) => seed)).size).toBe(1);
	});

	it("releases the sole rejected seal and launches the refreshed plan with the same batch identity", async () => {
		let currentDigest = oldDigest;
		const attempts: { seed: string; key: string | null; digest: string }[] = [];
		const lookup = vi.fn(() => ({ id: firstJob }));
		network({
			preview: () =>
				fixture("Alpha", [
					{ ...commonRow, name: "Alpha", launchDigest: currentDigest },
				]),
			queue: (request, headers) => {
				attempts.push({
					seed: request.seed,
					key: headers.get("Idempotency-Key"),
					digest: request.submit.digest,
				});
				if (attempts.length === 1) {
					currentDigest = newDigest;
					throw new ApiError(409, "Plan changed before submission", {
						code: "WORK_ORDER_PREVIEW_CHANGED",
					});
				}
				return { id: firstJob };
			},
			lookup,
		});
		const initial = form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		fireEvent.click(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		);
		await waitFor(() =>
			expect(screen.getByRole("alert")).toHaveTextContent("The plan changed."),
		);
		initial.unmount();

		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		expect(lookup).not.toHaveBeenCalled();
		fireEvent.click(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		);
		await forRow("Alpha").findByRole("link", { name: "Open queued job" });
		expect(attempts).toHaveLength(2);
		expect(attempts[1]).toEqual({ ...attempts[0], digest: newDigest });
	});

	it("releases B after the server refuses admission because another tab submitted A", async () => {
		const seed = "c".repeat(32);
		const keyA = await workOrderRowKey(seed, "A");
		const keyB = await workOrderRowKey(seed, "B");
		let otherTabStatus: "QUEUED" | "RUNNING" | undefined;
		const lookupKeys: (string | null)[] = [];
		const requests: { id: string; digest: string; key: string | null }[] = [];
		network({
			openBatch: () => ({
				seed,
				rows: otherTabStatus
					? { [keyA]: { requestSha256: oldDigest, resourceId: firstJob } }
					: {},
			}),
			preview: () =>
				fixture("Batch", [
					{ ...commonRow, id: "A", name: "A" },
					{
						...commonRow,
						id: "B",
						name: "B",
						launchDigest: otherTabStatus ? newDigest : oldDigest,
					},
				]),
			queue: (request, headers) => {
				requests.push({
					...request.submit,
					key: headers.get("Idempotency-Key"),
				});
				if (!otherTabStatus) {
					otherTabStatus = "QUEUED";
					throw new ApiError(409, "Refresh the batch", {
						code: "WORK_ORDER_RECEIPT_PENDING",
					});
				}
				return { id: secondJob };
			},
			lookup: (headers) => {
				const key = headers.get("Idempotency-Key");
				lookupKeys.push(key);
				if (key !== keyA)
					throw new ApiError(404, "Missing receipt", {
						code: "CREATE_REQUEST_NOT_FOUND",
					});
				return { id: firstJob, status: otherTabStatus };
			},
		});
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "B" });
		fireEvent.click(forRow("B").getByRole("button"));
		expect(await screen.findByRole("alert")).toHaveTextContent("Preview again");
		expect(
			screen.getByRole("button", { name: "Queue all eligible orders (0)" }),
		).toBeDisabled();
		expect(forRow("A").getByRole("button")).toBeDisabled();

		await previewButton();
		expect(
			await screen.findByRole("link", { name: "Review job (QUEUED)" }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		expect(forRow("B").getByRole("button")).toBeDisabled();
		expect(lookupKeys).toEqual([keyA]);

		otherTabStatus = "RUNNING";
		await previewButton();
		expect(
			await screen.findByRole("link", { name: "Open queued job" }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		expect(lookupKeys).toEqual([keyA, keyA]);
		expect(requests).toHaveLength(1);
		const next = forRow("B").getByRole("button");
		expect(next).toBeEnabled();
		fireEvent.click(next);
		expect(await forRow("B").findByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${secondJob}`,
		);
		expect(requests).toEqual([
			{ id: "B", digest: oldDigest, key: keyB },
			{ id: "B", digest: newDigest, key: keyB },
		]);
	});

	it.each([
		["WORK_ORDER_PREVIEW_CHANGED", "The plan changed."],
		[
			"WORK_ORDER_RECEIPT_PENDING",
			"An earlier submission is still unresolved.",
		],
	] as const)("preserves the earlier unresolved request after a retry returns 409 %s", async (code, message) => {
		let currentDigest = oldDigest;
		const queue = vi
			.fn()
			.mockRejectedValueOnce(new Error("The response was lost."))
			.mockRejectedValueOnce(new ApiError(409, "Submission refused", { code }));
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
		fireEvent.click(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		);
		await waitFor(() =>
			expect(screen.getByRole("alert")).toHaveTextContent(message),
		);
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
		expect(queue).toHaveBeenCalledTimes(2);

		currentDigest = oldDigest;
		await previewButton();
		await screen.findByRole("heading", { name: "Alpha" });
		expect(
			forRow("Alpha").getByRole("button", { name: "Queue encoding" }),
		).toBeEnabled();
	});
});

it("queues eligible rows serially, stops at an uncertain response and preserves accepted links", async () => {
	const sent: string[] = [];
	network({
		preview: () =>
			fixture(
				"Batch",
				["A", "Blocked", "B", "C"].map((id) => ({
					...commonRow,
					id,
					name: id,
					...(id === "Blocked" && {
						errors: ["PUBLIC_READ"],
						launchDigest: undefined,
					}),
				})),
			),
		queue: (request) => {
			sent.push(request.submit.id);
			if (request.submit.id === "B") throw new Error("Response unavailable");
			return { id: firstJob };
		},
	});
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	const button = await screen.findByRole("button", {
		name: "Queue all eligible orders (3)",
	});
	fireEvent.click(button);
	fireEvent.click(button);
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"B · The work order request failed.",
	);
	expect(sent).toEqual(["A", "B"]);
	expect(
		forRow("A").getByRole("link", { name: "Open queued job" }),
	).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
	expect(forRow("Blocked").getByRole("button")).toBeDisabled();
	expect(forRow("B").getByRole("button")).toBeEnabled();
	expect(forRow("C").getByRole("button")).toBeDisabled();
	fireEvent.click(forRow("C").getByRole("button"));
	expect(sent).toEqual(["A", "B"]);
	expect(screen.getByRole("status")).toHaveTextContent("Queued 1 / 4");
});

it.each([
	"blocked storage",
	"remount with blocked storage",
	"return after refusal with blocked storage",
	"restored tab",
	"remount",
	"new review",
] as const)("releases the first digest after a delayed 409 across navigation (%s)", async (mode) => {
	const seed = "e".repeat(32);
	let reject!: (error: Error) => void;
	const pending = new Promise<never>((_, refuse) => {
		reject = refuse;
	});
	let current = oldDigest;
	const queue = vi
		.fn<NonNullable<TestNetwork["queue"]>>()
		.mockImplementationOnce(() => pending)
		.mockResolvedValueOnce({ id: firstJob });
	const lookup = vi.fn(() => {
		throw new ApiError(404, "Missing", { code: "CREATE_REQUEST_NOT_FOUND" });
	});
	network({
		openBatch: () => ({ seed, rows: {} }),
		preview: () =>
			fixture(
				"Batch",
				["A", "B"].map((id) => ({
					...commonRow,
					id,
					name: id,
					launchDigest: current,
				})),
			),
		queue,
		lookup,
	});
	const view = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	const stale = await screen.findByRole("button", {
		name: "Queue all eligible orders (2)",
	});
	fireEvent.click(stale);
	await waitFor(() => expect(queue).toHaveBeenCalledOnce());
	if (mode === "return after refusal with blocked storage") {
		view.unmount();
	} else if (mode.startsWith("remount") || mode === "new review") {
		view.unmount();
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		if (mode === "new review") {
			await previewButton();
			await screen.findByRole("heading", { name: "A" });
			expect(forRow("B").getByRole("button")).toBeDisabled();
			expect(lookup).toHaveBeenCalledOnce();
			lookup.mockClear();
		}
	} else {
		fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
		fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
	}
	const read = Storage.prototype.getItem;
	const storage = vi
		.spyOn(Storage.prototype, "getItem")
		.mockImplementation(function (this: Storage, key) {
			if (this === sessionStorage && mode.endsWith("blocked storage"))
				throw new DOMException("Blocked", "SecurityError");
			return read.call(this, key);
		});
	try {
		current = newDigest;
		await act(async () => {
			reject(
				new ApiError(409, "Changed", { code: "WORK_ORDER_PREVIEW_CHANGED" }),
			);
			await pending.catch(() => {});
		});
	} finally {
		storage.mockRestore();
	}
	if (mode === "return after refusal with blocked storage") {
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
	}
	fireEvent.click(stale);
	expect(queue).toHaveBeenCalledOnce();
	expect(screen.queryByRole("alert")).toBeNull();
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	expect(forRow("A").getByRole("button")).toBeEnabled();
	expect(forRow("B").getByRole("button")).toBeEnabled();
	expect(
		screen.getByRole("button", { name: "Queue all eligible orders (2)" }),
	).toBeEnabled();
	expect(lookup).not.toHaveBeenCalled();
	fireEvent.click(forRow("A").getByRole("button"));
	await forRow("A").findByRole("link");
	expect(queue.mock.calls.map(([r]) => r.submit)).toEqual([
		{ id: "A", digest: oldDigest },
		{ id: "A", digest: newDigest },
	]);
	expect(queue.mock.calls[0]?.[1].get("Idempotency-Key")).toBe(
		queue.mock.calls[1]?.[1].get("Idempotency-Key"),
	);
});

it.each([
	"unmount",
	"pagehide",
] as const)("leaves later rows unsubmitted after %s during a launch", async (mode) => {
	let accept!: (value: { id: string }) => void;
	const firstLaunch = new Promise<{ id: string }>((resolve) => {
		accept = resolve;
	});
	const queue = vi.fn(() => firstLaunch);
	network({
		preview: () =>
			fixture(
				"Batch",
				["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
			),
		queue,
	});
	const view = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	fireEvent.click(
		await screen.findByRole("button", {
			name: "Queue all eligible orders (2)",
		}),
	);
	await waitFor(() => expect(queue).toHaveBeenCalledTimes(1));
	if (mode === "unmount") view.unmount();
	else {
		fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
		fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
		expect(screen.queryByRole("heading", { name: "A" })).toBeNull();
		expect(
			screen.getByRole("button", { name: "Preview work orders" }),
		).toBeEnabled();
	}
	await act(async () => {
		accept({ id: firstJob });
		await firstLaunch;
	});
	expect(queue).toHaveBeenCalledTimes(1);
});

it.each([
	"ERROR",
	"CANCELED",
	"QC_FAILED",
	"DRAFT",
])("stops a bulk retry on a replayed %s receipt and keeps the existing job link", async (status) => {
	const queue = vi
		.fn()
		.mockRejectedValueOnce(new Error("queue.add failed"))
		.mockResolvedValueOnce({ id: firstJob, status, replayed: true });
	const preview = () =>
		fixture(
			"Batch",
			["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
		);
	network({ preview, queue, lookup: () => ({ id: firstJob, status }) });
	const view = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	const all = await screen.findByRole("button", {
		name: "Queue all eligible orders (2)",
	});
	fireEvent.click(all);
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"The work order request failed.",
	);
	fireEvent.click(all);
	const link = { name: `Review job (${status})` };
	expect(await forRow("A").findByRole("link", link)).toHaveAttribute(
		"href",
		`/vod/jobs/${firstJob}`,
	);
	expect(screen.getByRole("alert")).toHaveTextContent(
		`Check the existing job before continuing. (${status})`,
	);
	expect(screen.getByRole("status")).toHaveTextContent("Queued 0 / 2");
	expect(queue).toHaveBeenCalledTimes(2);
	const assertBlocked = () => {
		const sibling = forRow("B").getByRole("button");
		const bulk = screen.getByRole("button", {
			name: "Queue all eligible orders (0)",
		});
		expect(sibling).toBeDisabled();
		expect(bulk).toBeDisabled();
		fireEvent.click(sibling);
		fireEvent.click(bulk);
		expect(queue).toHaveBeenCalledTimes(2);
	};
	assertBlocked();
	view.unmount();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	expect(await screen.findByRole("link", link)).toHaveAttribute(
		"href",
		`/vod/jobs/${firstJob}`,
	);
	expect(screen.getByRole("status")).toHaveTextContent("Queued 0 / 2");
	expect(
		forRow("A").getByText(
			status === "CANCELED" ? /only unsent orders/ : /preview again/i,
		),
	).toBeVisible();
	assertBlocked();
});

it("keeps A’s link and blocks C when B was deleted, including after recovery", async () => {
	const removed = new ApiError(410, "Removed", { code: "CREATE_REQUEST_GONE" });
	const sent: string[] = [];
	let keyB: string | null = null;
	network({
		preview: () =>
			fixture(
				"Batch",
				["A", "B", "C"].map((id) => ({ ...commonRow, id, name: id })),
			),
		queue: (request, headers) => {
			sent.push(request.submit.id);
			if (request.submit.id === "B") {
				keyB = headers.get("Idempotency-Key");
				throw removed;
			}
			return { id: firstJob };
		},
		lookup: (headers) => {
			if (headers.get("Idempotency-Key") === keyB) throw removed;
			return { id: firstJob };
		},
	});
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	fireEvent.click(
		await screen.findByRole("button", {
			name: "Queue all eligible orders (3)",
		}),
	);
	await screen.findByRole("alert");
	const assertBlocked = () => {
		expect(forRow("A").getByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${firstJob}`,
		);
		expect(forRow("B").getByRole("button")).toBeDisabled();
		expect(forRow("C").getByRole("button")).toBeDisabled();
		expect(forRow("B").getByText(/removed.*only unsent orders/)).toBeVisible();
		expect(screen.getByRole("status")).toHaveTextContent("Queued 1 / 3");
		expect(
			screen.getByRole("button", { name: "Queue all eligible orders (0)" }),
		).toBeDisabled();
		expect(sent).toEqual(["A", "B"]);
	};
	assertBlocked();
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	assertBlocked();
});

it.each([
	"replayed",
	"legacy",
] as const)("holds the batch while a %s QUEUED job could still fail enqueue", async (kind) => {
	const queue = vi
		.fn()
		.mockRejectedValueOnce(new Error("lost response"))
		.mockResolvedValueOnce({
			id: firstJob,
			status: "QUEUED",
			...(kind === "replayed"
				? { replayed: true }
				: { enqueueConfirmed: undefined }),
		})
		.mockResolvedValueOnce({ id: secondJob, status: "QUEUED" });
	const preview = () =>
		fixture(
			"Batch",
			["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
		);
	let state = "QUEUED";
	const lookup = vi.fn(() => ({ id: firstJob, status: state }));
	network({ preview, queue, lookup });
	const initial = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	const all = await screen.findByRole("button", {
		name: "Queue all eligible orders (2)",
	});
	fireEvent.click(all);
	await screen.findByRole("alert");
	fireEvent.click(all);
	await waitFor(() => expect(queue).toHaveBeenCalledTimes(2));
	const blocked = async () => {
		const link = await screen.findByRole("link", {
			name: "Review job (QUEUED)",
		});
		expect(link).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		expect(screen.getByRole("status")).toHaveTextContent("Queued 0 / 2");
		expect(
			screen.getByRole("button", { name: /Queue all eligible orders/ }),
		).toBeDisabled();
		expect(forRow("B").getByRole("button")).toBeDisabled();
		expect(screen.getByText(/Queue delivery is unconfirmed/)).toBeVisible();
	};
	await blocked();
	expect(queue.mock.calls[0]?.[1].get("Idempotency-Key")).toBe(
		queue.mock.calls[1]?.[1].get("Idempotency-Key"),
	);
	initial.unmount();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await blocked();
	expect(queue).toHaveBeenCalledTimes(2);
	state = kind === "legacy" ? "ERROR" : "RUNNING";
	await previewButton();
	if (state === "ERROR") {
		await screen.findByRole("link", { name: "Review job (ERROR)" });
		expect(screen.getByRole("status")).toHaveTextContent("Queued 0 / 2");
		expect(queue).toHaveBeenCalledTimes(2);
	} else {
		const next = await screen.findByRole("button", {
			name: "Queue all eligible orders (1)",
		});
		expect(next).toBeEnabled();
		fireEvent.click(next);
		await waitFor(() =>
			expect(screen.getByRole("status")).toHaveTextContent("Queued 2 / 2"),
		);
		expect(queue.mock.calls.map(([request]) => request.submit.id)).toEqual([
			"A",
			"A",
			"B",
		]);
	}
});

it.each([
	["same tab", 503],
	["new browser", 503],
	["same tab", 404],
	["same tab", 409],
] as const)("retains the paused job link during an inconclusive %s lookup (%s) and resumes only after proof", async (mode, status) => {
	let persisted: { seed: string; key: string } | undefined;
	let delivered = false;
	const queue = vi.fn((request: SubmitRequest, headers: Headers) => {
		if (request.submit.id === "B") return { id: secondJob };
		persisted = {
			seed: request.seed,
			key: String(headers.get("Idempotency-Key")),
		};
		return { id: firstJob, status: "QUEUED", replayed: true };
	});
	network({
		openBatch(proposal) {
			if (mode === "new browser" && persisted)
				return {
					seed: persisted.seed,
					rows: {
						[persisted.key]: { requestSha256: oldDigest, resourceId: firstJob },
					},
				};
			return { seed: proposal, rows: {} };
		},
		preview: () =>
			fixture(
				"Batch",
				["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
			),
		queue,
		lookup() {
			if (delivered) return { id: firstJob, status: "RUNNING" };
			throw new ApiError(status, "Unavailable", {
				code:
					status === 409
						? "CREATE_REQUEST_CONFLICT"
						: status === 404
							? "CREATE_REQUEST_NOT_FOUND"
							: "UNAVAILABLE",
			});
		},
	});
	const initial = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	fireEvent.click(
		await screen.findByRole("button", {
			name: "Queue all eligible orders (2)",
		}),
	);
	await screen.findByRole("link", { name: "Review job (QUEUED)" });
	const assertHeld = async () => {
		await previewButton();
		await screen.findByRole("heading", { name: "B" });
		expect(forRow("A").getByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${firstJob}`,
		);
		expect(
			forRow("A").getByText(/receipt could not be verified/),
		).toBeVisible();
		expect(screen.getByRole("status")).toHaveTextContent("Queued 0 / 2");
		for (const button of [
			forRow("B").getByRole("button"),
			screen.getByRole("button", { name: /Queue all eligible orders/ }),
		]) {
			expect(button).toBeDisabled();
			fireEvent.click(button);
		}
		expect(queue).toHaveBeenCalledOnce();
	};
	await assertHeld();
	initial.unmount();
	if (mode === "new browser") sessionStorage.clear();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await assertHeld();
	delivered = true;
	await previewButton();
	await screen.findByRole("link", { name: "Open queued job" });
	fireEvent.click(forRow("B").getByRole("button"));
	await waitFor(() =>
		expect(screen.getByRole("status")).toHaveTextContent("Queued 2 / 2"),
	);
	expect(queue.mock.calls.map(([request]) => request.submit.id)).toEqual([
		"A",
		"B",
	]);
});

it("limits an unacknowledged batch to the original pending row until the same-key retry is accepted", async () => {
	const queue = vi
		.fn()
		.mockRejectedValueOnce(new Error("lost response"))
		.mockResolvedValueOnce({ id: firstJob });
	network({
		preview: () =>
			fixture(
				"Batch",
				["B", "A"].map((id) => ({ ...commonRow, id, name: id })),
			),
		lookup: () => {
			throw new ApiError(404, "Missing", { code: "CREATE_REQUEST_NOT_FOUND" });
		},
		queue,
	});
	const initial = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	fireEvent.click(forRow("A").getByRole("button"));
	await screen.findByRole("alert");
	initial.unmount();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	expect(forRow("B").getByRole("button")).toBeDisabled();
	fireEvent.click(
		screen.getByRole("button", { name: "Queue all eligible orders (1)" }),
	);
	await forRow("A").findByRole("link");
	expect(queue.mock.calls.map(([r]) => r.submit.id)).toEqual(["A", "A"]);
	expect(queue.mock.calls[1]?.[1].get("Idempotency-Key")).toBe(
		queue.mock.calls[0]?.[1].get("Idempotency-Key"),
	);
	expect(forRow("B").getByRole("button")).toBeEnabled();
});

it.each([
	"open",
	"quota",
	"quota after remount",
	"open after remount",
] as const)("keeps a scoped job link without dispatch authority during %s failure", async (failure) => {
	let failing = false;
	let persisted: { seed: string; key: string } | undefined;
	const quota = failure.startsWith("quota");
	const queue = vi.fn((request: SubmitRequest, headers: Headers) => {
		persisted = {
			seed: request.seed,
			key: String(headers.get("Idempotency-Key")),
		};
		failing = true;
		return { id: firstJob };
	});
	const preview = vi.fn(() =>
		fixture(
			"Batch",
			["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
		),
	);
	network({
		openBatch(proposal) {
			if (failing && !quota) throw new ApiError(503, "Batch unavailable");
			if (persisted && proposal === persisted.seed)
				return {
					seed: persisted.seed,
					rows: {
						[persisted.key]: { requestSha256: oldDigest, resourceId: firstJob },
					},
				};
			return { seed: proposal, rows: {} };
		},
		queue,
		preview,
		lookup: () => ({ id: firstJob }),
	});
	const write = Storage.prototype.setItem;
	const storage = vi
		.spyOn(Storage.prototype, "setItem")
		.mockImplementation(function (this: Storage, key, value) {
			if (quota && failing && this === sessionStorage)
				throw new DOMException("Full", "QuotaExceededError");
			write.call(this, key, value);
		});
	try {
		let view = form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		const stale = [
			forRow("B").getByRole("button"),
			screen.getByRole("button", { name: /Queue all eligible orders/ }),
		];
		fireEvent.click(forRow("A").getByRole("button"));
		expect(await forRow("A").findByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${firstJob}`,
		);
		if (failure.endsWith("remount")) {
			view.unmount();
			view = form();
			fireEvent.change(documentField(), { target: { value: alpha } });
		}
		for (let attempt = 0; attempt < 2; attempt++) {
			await previewButton();
			expect(await screen.findByRole("alert")).toHaveTextContent(
				quota ? "saved work order batch" : "Batch unavailable",
			);
			expect(
				screen.getByRole("link", { name: "Open recovered job" }),
			).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
			expect(screen.queryByRole("button", { name: /Queue/ })).toBeNull();
			for (const button of stale) fireEvent.click(button);
			expect(queue).toHaveBeenCalledOnce();
			expect(preview).toHaveBeenCalledOnce();
		}
		fireEvent.change(documentField(), { target: { value: beta } });
		expect(
			screen.queryByRole("link", { name: "Open recovered job" }),
		).toBeNull();
		await previewButton();
		await screen.findByRole("alert");
		expect(
			screen.queryByRole("link", { name: "Open recovered job" }),
		).toBeNull();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("alert");
		expect(
			screen.getByRole("link", { name: "Open recovered job" }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		view.client.setQueryData(SESSION_QUERY_KEY, {
			mode: "users",
			configured: true,
			authenticated: true,
			organizationId: "another",
			effectiveUserId: "another",
			role: "ADMIN",
		});
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: "Preview work orders" }),
			).toBeDisabled(),
		);
		expect(
			screen.queryByRole("link", { name: "Open recovered job" }),
		).toBeNull();
		expect(queue).toHaveBeenCalledOnce();
	} finally {
		storage.mockRestore();
	}
});

it("keeps an unpersisted acknowledgement through a failed open and a missing receipt, then resumes only after proof", async () => {
	let phase: "initial" | "offline" | "missing" | "confirmed" = "initial";
	const queue = vi.fn(() => ({ id: firstJob }));
	network({
		openBatch(proposal) {
			if (phase === "offline") throw new ApiError(503, "Offline");
			return { seed: proposal, rows: {} };
		},
		preview: () =>
			fixture(
				"Batch",
				["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
			),
		queue,
		lookup() {
			if (phase === "missing")
				throw new ApiError(404, "Missing", {
					code: "CREATE_REQUEST_NOT_FOUND",
				});
			return { id: firstJob };
		},
	});
	const write = Storage.prototype.setItem;
	const storage = vi
		.spyOn(Storage.prototype, "setItem")
		.mockImplementation(function (this: Storage, key, value) {
			if (value.includes(firstJob))
				throw new DOMException("Full", "QuotaExceededError");
			write.call(this, key, value);
		});
	const view = form();
	try {
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		fireEvent.click(
			await screen.findByRole("button", { name: /Queue all eligible orders/ }),
		);
		await screen.findByRole("link", { name: "Review job" });
	} finally {
		storage.mockRestore();
	}
	phase = "offline";
	await previewButton();
	await screen.findByRole("alert");
	expect(
		screen.getByRole("link", { name: "Open recovered job" }),
	).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
	phase = "missing";
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	expect(forRow("A").getByRole("link")).toHaveAttribute(
		"href",
		`/vod/jobs/${firstJob}`,
	);
	expect(forRow("B").getByRole("button")).toBeDisabled();
	expect(
		screen.getByRole("button", { name: /Queue all eligible orders/ }),
	).toBeDisabled();
	phase = "confirmed";
	await previewButton();
	await screen.findByRole("link", { name: "Open queued job" });
	expect(forRow("B").getByRole("button")).toBeEnabled();
	expect(queue).toHaveBeenCalledOnce();
	view.client.setQueryData(SESSION_QUERY_KEY, {
		mode: "password",
		configured: true,
		authenticated: false,
	});
	await waitFor(() =>
		expect(screen.queryByRole("link", { name: "Open queued job" })).toBeNull(),
	);
	expect(screen.queryByRole("heading", { name: "A" })).toBeNull();
});

it.each([
	[
		"en",
		/Select a credential for the intended storage account, save the template and preview again/,
	],
	[
		"ja",
		/対象のストレージ アカウントに合う認証情報を選び、テンプレートを保存してから再度投入前確認/,
	],
] as const)("explains a stale Azure binding in %s during dispatch and the next preview", async (locale, remedy) => {
	const copy = intakeCopy(locale);
	let rotated = false;
	const queue = vi.fn(() => {
		rotated = true;
		throw new ApiError(409, "Stale binding", {
			code: "WORK_ORDER_PREVIEW_CHANGED",
			errors: ["AZURE_OUTPUT_ACCOUNT_CHANGED"],
		});
	});
	network({
		preview: () =>
			fixture("Alpha", [
				{
					...commonRow,
					name: "Alpha",
					...(rotated && {
						launchDigest: undefined,
						errors: ["AZURE_OUTPUT_ACCOUNT_CHANGED"],
					}),
				},
			]),
		queue,
	});
	renderWithQuery(<IntakeClient copy={copy} />, locale);
	fireEvent.change(screen.getByLabelText(copy.sourceDocument), {
		target: { value: alpha },
	});
	const preview = screen.getByRole("button", { name: copy.preview });
	await waitFor(() => expect(preview).toBeEnabled());
	fireEvent.click(preview);
	await screen.findByRole("heading", { name: "Alpha" });
	fireEvent.click(forRow("Alpha").getByRole("button", { name: copy.queue }));
	expect(await screen.findByRole("alert")).toHaveTextContent(remedy);
	await waitFor(() => expect(preview).toBeEnabled());
	fireEvent.click(preview);
	await screen.findByRole("heading", { name: "Alpha" });
	expect(forRow("Alpha").getByText(remedy)).toBeVisible();
	expect(
		screen.queryByText("AZURE_OUTPUT_ACCOUNT_CHANGED"),
	).not.toBeInTheDocument();
	expect(queue).toHaveBeenCalledOnce();
});

async function queueAlpha() {
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "Alpha" });
	fireEvent.click(forRow("Alpha").getByRole("button"));
	await forRow("Alpha").findByRole("link");
}

it.each([
	"en",
	"ja",
] as const)("keeps only the verified batch’s links in %s if reading session storage fails", async (locale) => {
	const copy = intakeCopy(locale);
	const queue = vi.fn(() => ({ id: firstJob }));
	const openBatch = vi.fn((seed: string) => ({ seed, rows: {} }));
	const preview = vi.fn(() =>
		fixture(
			"Batch",
			["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
		),
	);
	network({ queue, preview, openBatch });
	const { client } = renderWithQuery(<IntakeClient copy={copy} />, locale);
	const document = screen.getByLabelText(copy.sourceDocument);
	const submit = screen.getByRole("button", { name: copy.preview });
	fireEvent.change(document, { target: { value: alpha } });
	await waitFor(() => expect(submit).toBeEnabled());
	fireEvent.click(submit);
	await screen.findByRole("heading", { name: "A" });
	const stale = [
		forRow("B").getByRole("button", { name: copy.queue }),
		screen.getByRole("button", {
			name: (name) => name.startsWith(copy.queueReady),
		}),
	];
	fireEvent.click(forRow("A").getByRole("button", { name: copy.queue }));
	const href = `/vod/jobs/${firstJob}`;
	expect(
		await forRow("A").findByRole("link", { name: copy.queued }),
	).toHaveAttribute("href", href);

	const read = Storage.prototype.getItem;
	const storage = vi
		.spyOn(Storage.prototype, "getItem")
		.mockImplementation(function (this: Storage, key) {
			if (this === sessionStorage)
				throw new DOMException("Read blocked", "SecurityError");
			return read.call(this, key);
		});
	const recovered = () => screen.queryByRole("link", { name: copy.recovered });
	async function blockedPreview() {
		await waitFor(() => expect(submit).toBeEnabled());
		fireEvent.click(submit);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			copy.receiptStorage,
		);
		expect(screen.queryByRole("button", { name: copy.queue })).toBeNull();
		expect(
			screen.queryByRole("button", {
				name: (name) => name.startsWith(copy.queueReady),
			}),
		).toBeNull();
		for (const button of stale) fireEvent.click(button);
	}
	try {
		await blockedPreview();
		expect(recovered()).toHaveAttribute("href", href);
		fireEvent.change(document, { target: { value: `${alpha} ` } });
		expect(recovered()).toBeNull();
		await blockedPreview();
		expect(recovered()).toBeNull();
		fireEvent.change(document, { target: { value: alpha } });
		const selection = screen.getByLabelText(copy.selection);
		fireEvent.change(selection, { target: { value: "ALL" } });
		await blockedPreview();
		expect(recovered()).toBeNull();
		fireEvent.change(selection, { target: { value: "FLAGGED" } });
		fireEvent.change(screen.getByLabelText(copy.contractRate), {
			target: { value: "1.5" },
		});
		await blockedPreview();
		expect(recovered()).toHaveAttribute("href", href);
		client.setQueryData(SESSION_QUERY_KEY, {
			mode: "users",
			configured: true,
			authenticated: true,
			organizationId: "another",
			effectiveUserId: "another",
			role: "ADMIN",
		});
		await waitFor(() => expect(submit).toBeDisabled());
		expect(recovered()).toBeNull();
		expect(queue).toHaveBeenCalledOnce();
		expect(openBatch).toHaveBeenCalledOnce();
		expect(preview).toHaveBeenCalledOnce();
	} finally {
		storage.mockRestore();
	}
});

it.each([
	"tab changed",
	"server changed",
	"page hidden",
	"access denied",
	"lookup denied",
] as const)("does not restore an obsolete receipt after the %s during recovery", async (cause) => {
	let reopening = false;
	const queue = vi.fn(() => ({ id: firstJob }));
	network({
		queue,
		lookup() {
			if (cause === "lookup denied") throw new ApiError(403, "Denied");
			return { id: firstJob };
		},
		openBatch(seed) {
			if (!reopening) return { seed, rows: {} };
			const replacement =
				seed === "a".repeat(32) ? "b".repeat(32) : "a".repeat(32);
			if (cause === "access denied") throw new ApiError(403, "Denied");
			if (cause === "server changed") return { seed: replacement, rows: {} };
			if (cause === "tab changed") {
				const key = sessionStorage.key(0);
				if (!key) throw new Error("Missing batch fixture");
				sessionStorage.setItem(
					key,
					JSON.stringify({ seed: replacement, rows: {} }),
				);
			}
			return { seed, rows: {} };
		},
	});
	await queueAlpha();
	reopening = true;
	const recovered = () =>
		screen.queryByRole("link", { name: "Open recovered job" });
	if (cause !== "page hidden") {
		await previewButton();
		await screen.findByRole("alert");
		expect(recovered()).toBeNull();
	}
	let hide = cause === "page hidden";
	const storage = vi
		.spyOn(Storage.prototype, "getItem")
		.mockImplementation(() => {
			if (hide) {
				hide = false;
				window.dispatchEvent(new Event("pagehide"));
			}
			throw new DOMException("Read blocked", "SecurityError");
		});
	try {
		if (hide) {
			await previewButton();
			await waitFor(() => expect(hide).toBe(false));
			expect(recovered()).toBeNull();
			expect(screen.queryByRole("alert")).toBeNull();
		}
		await previewButton();
		await screen.findByRole("alert");
		expect(recovered()).toBeNull();
		expect(queue).toHaveBeenCalledOnce();
	} finally {
		storage.mockRestore();
	}
});

it.each([
	"write",
	"open",
	"readback",
] as const)("keeps the mounted receipt after clearing the tab when %s fails until a replacement is registered", async (failure) => {
	let clearing = false;
	let replacement = false;
	let seed = "";
	const queue = vi.fn(() => ({ id: firstJob }));
	network({
		queue,
		openBatch(proposal) {
			if (!clearing) seed = proposal;
			if (replacement) return { seed: proposal, rows: {} };
			if (clearing && failure === "open") throw new ApiError(503, "Offline");
			return { seed, rows: {} };
		},
	});
	await queueAlpha();
	clearing = true;
	sessionStorage.clear();
	const read = Storage.prototype.getItem;
	const write = Storage.prototype.setItem;
	let reads = 0;
	const readsSpy = vi
		.spyOn(Storage.prototype, "getItem")
		.mockImplementation(function (this: Storage, key) {
			if (failure === "readback" && this === sessionStorage && ++reads === 3)
				throw new DOMException("Read blocked", "SecurityError");
			return read.call(this, key);
		});
	const writesSpy = vi
		.spyOn(Storage.prototype, "setItem")
		.mockImplementation(function (this: Storage, key, value) {
			if (failure === "write" && this === sessionStorage)
				throw new DOMException("Write blocked", "QuotaExceededError");
			return write.call(this, key, value);
		});
	try {
		for (let i = 0; i < (failure === "open" ? 2 : 1); i++) {
			await previewButton();
			await screen.findByRole("alert");
			expect(
				screen.getByRole("link", { name: "Open recovered job" }),
			).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
			expect(screen.queryByRole("button", { name: /Queue/ })).toBeNull();
		}
	} finally {
		readsSpy.mockRestore();
		writesSpy.mockRestore();
	}
	replacement = true;
	await previewButton();
	await screen.findByRole("heading", { name: "Alpha" });
	expect(forRow("Alpha").queryByRole("link")).toBeNull();
	expect(queue).toHaveBeenCalledOnce();
});

it("ignores a successful lookup of the old document after navigation and preview of a replacement", async () => {
	let complete!: (job: { id: string }) => void;
	const pending = new Promise<{ id: string }>((resolve) => {
		complete = resolve;
	});
	const lookup = vi.fn(() => pending);
	const queue = vi.fn(() => ({ id: firstJob }));
	network({ queue, lookup });
	await queueAlpha();
	await previewButton();
	await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
	expect(
		screen.getByRole("link", { name: "Open recovered job" }),
	).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
	fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
	fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
	fireEvent.change(documentField(), { target: { value: beta } });
	await previewButton();
	await screen.findByRole("heading", { name: "Beta" });
	await act(async () => {
		complete({ id: firstJob });
		await pending;
	});
	expect(forRow("Beta").getByRole("button")).toBeEnabled();
	expect(screen.queryByRole("heading", { name: "Alpha" })).toBeNull();
	expect(screen.queryByRole("link", { name: "Open recovered job" })).toBeNull();
	expect(queue).toHaveBeenCalledOnce();
});

describe("work order evidence in the mounted page", () => {
	const seed = "d".repeat(32);
	const twoRows = (launchDigest = oldDigest) =>
		fixture(
			"Batch",
			["B", "A"].map((id) => ({ ...commonRow, id, name: id, launchDigest })),
		);
	const missing = () =>
		new ApiError(404, "Missing receipt", { code: "CREATE_REQUEST_NOT_FOUND" });
	const bulk = () =>
		screen.getByRole("button", { name: /Queue all eligible orders/ });

	it.each([
		"refused",
		"blocked storage",
		"unknown",
		"refused first",
	] as const)("holds a delayed acceptance while the same row has a revised launch (%s)", async (mode) => {
		const key = await workOrderRowKey(seed, "A");
		let accept!: (job: { id: string }) => void;
		const original = new Promise<{ id: string }>((resolve) => {
			accept = resolve;
		});
		let decline!: (error: Error) => void;
		const revision = new Promise<never>((_, reject) => {
			decline = reject;
		});
		const queue = vi
			.fn()
			.mockImplementationOnce(() => original)
			.mockImplementationOnce(() => revision)
			.mockResolvedValue({ id: secondJob });
		const lookup = vi
			.fn()
			.mockRejectedValueOnce(missing())
			.mockResolvedValue({ id: firstJob });
		let published = false;
		network({
			queue,
			lookup,
			preview: vi
				.fn()
				.mockReturnValueOnce(twoRows(oldDigest))
				.mockReturnValue(twoRows(newDigest)),
			openBatch: () => ({
				seed,
				rows: published
					? { [key]: { requestSha256: oldDigest, resourceId: firstJob } }
					: {},
			}),
		});
		const first = form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		fireEvent.click(forRow("A").getByRole("button"));
		await waitFor(() => expect(queue).toHaveBeenCalledOnce());
		first.unmount();
		sessionStorage.clear();
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		fireEvent.click(forRow("A").getByRole("button"));
		await waitFor(() => expect(queue).toHaveBeenCalledTimes(2));
		expect(queue.mock.calls.map(([request]) => request.submit)).toEqual([
			{ id: "A", digest: oldDigest },
			{ id: "A", digest: newDigest },
		]);
		const refuse = () =>
			act(async () => {
				decline(
					mode === "unknown"
						? new Error("Lost response")
						: new ApiError(409, "Changed", {
								code: "WORK_ORDER_PREVIEW_CHANGED",
							}),
				);
				await revision.catch(() => {});
			});
		const blocked =
			mode === "blocked storage"
				? vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
						throw new Error("Read unavailable");
					})
				: undefined;
		try {
			if (mode === "refused first") await refuse();
			await act(async () => {
				accept({ id: firstJob });
				await original;
			});
			if (mode !== "refused first") await refuse();
		} finally {
			blocked?.mockRestore();
		}
		await screen.findByRole("alert");
		const held = () => {
			expect(forRow("A").queryByRole("link")).toBeNull();
			expect(forRow("A").getByRole("button")).toBeDisabled();
			expect(forRow("B").getByRole("button")).toBeDisabled();
			expect(bulk()).toBeDisabled();
			expect(queue).toHaveBeenCalledTimes(2);
		};
		held();
		sessionStorage.clear();
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		held();
		expect(lookup).not.toHaveBeenCalled();
		published = true;
		await previewButton();
		expect(
			await screen.findByRole("link", { name: intakeCopy("en").inspectFailed }),
		).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		expect(forRow("B").getByRole("button")).toBeDisabled();
		await previewButton();
		await screen.findByRole("link", { name: intakeCopy("en").queued });
		expect(lookup).toHaveBeenCalledTimes(2);
		for (const [headers] of lookup.mock.calls)
			expect(headers.get(CREATE_REQUEST_DIGEST_HEADER)).toBe(oldDigest);
		fireEvent.click(forRow("B").getByRole("button"));
		await forRow("B").findByRole("link");
		expect(queue).toHaveBeenCalledTimes(3);
	});

	it.each([
		"retry",
		"digest changed",
		"status unavailable",
		"conflict",
	] as const)("keeps the original attempt sealed after tab loss (%s)", async (mode) => {
		const key = await workOrderRowKey(seed, "A");
		let lost = false;
		let recovered = false;
		const openBatch = vi.fn(() => ({
			seed,
			rows:
				lost && !recovered && mode === "conflict"
					? { [key]: { requestSha256: newDigest } }
					: {},
		}));
		const queue = vi.fn((_request: SubmitRequest, _headers: Headers) => {
			if (!lost) {
				lost = true;
				throw new Error("Lost response");
			}
			return { id: firstJob };
		});
		const lookup = vi.fn((_headers: Headers) => {
			if (mode === "status unavailable" && !recovered)
				throw new ApiError(503, "Unavailable");
			throw missing();
		});
		network({
			openBatch,
			queue,
			lookup,
			preview: () =>
				twoRows(
					lost && !recovered && mode === "digest changed"
						? newDigest
						: oldDigest,
				),
		});
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		const stale = [forRow("B").getByRole("button"), bulk()];
		fireEvent.click(forRow("A").getByRole("button"));
		await screen.findByRole("alert");
		sessionStorage.clear();
		await previewButton();
		await screen.findByRole("heading", { name: "B" });
		expect(forRow("B").getByRole("button")).toBeDisabled();
		for (const button of stale) fireEvent.click(button);
		if (mode !== "retry") {
			expect(forRow("A").getByRole("button")).toBeDisabled();
			expect(bulk()).toBeDisabled();
			fireEvent.click(bulk());
			expect(queue).toHaveBeenCalledOnce();
			recovered = true;
			sessionStorage.clear();
			await previewButton();
			await screen.findByRole("heading", { name: "A" });
		}
		expect(lookup).toHaveBeenCalled();
		for (const [headers] of lookup.mock.calls) {
			expect(headers.get("Idempotency-Key")).toBe(key);
			expect(headers.get(CREATE_REQUEST_DIGEST_HEADER)).toBe(oldDigest);
		}
		expect(forRow("B").getByRole("button")).toBeDisabled();
		expect(bulk()).toHaveAccessibleName("Queue all eligible orders (1)");
		fireEvent.click(bulk());
		await forRow("A").findByRole("link");
		expect(
			queue.mock.calls.map(([request, headers]) => [
				request.submit,
				headers.get("Idempotency-Key"),
			]),
		).toEqual([
			[{ id: "A", digest: oldDigest }, key],
			[{ id: "A", digest: oldDigest }, key],
		]);
		expect(forRow("B").getByRole("button")).toBeEnabled();
	});

	it("does not discard the pending digest on a tab race or a rejected retry", async () => {
		const queue = vi
			.fn()
			.mockRejectedValueOnce(new Error("Lost reply"))
			.mockRejectedValueOnce(
				new ApiError(409, "Changed", { code: "WORK_ORDER_PREVIEW_CHANGED" }),
			);
		let replaced = false;
		let digest = oldDigest;
		network({
			openBatch() {
				if (replaced) {
					const key = sessionStorage.key(0);
					if (!key) throw new Error("Missing stored batch");
					sessionStorage.setItem(
						key,
						JSON.stringify({ seed: "b".repeat(32), rows: {} }),
					);
				}
				return { seed, rows: {} };
			},
			preview: () => twoRows(digest),
			lookup: () => {
				throw missing();
			},
			queue,
		});
		form();
		fireEvent.change(documentField(), { target: { value: alpha } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		fireEvent.click(forRow("A").getByRole("button"));
		await screen.findByRole("alert");
		replaced = true;
		await previewButton();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			intakeCopy("en").receiptStorage,
		);
		replaced = false;
		sessionStorage.clear();
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		expect(forRow("B").getByRole("button")).toBeDisabled();
		fireEvent.click(forRow("A").getByRole("button"));
		await screen.findByRole("alert");
		sessionStorage.clear();
		digest = newDigest;
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		expect(forRow("A").getByRole("button")).toBeDisabled();
		expect(forRow("B").getByRole("button")).toBeDisabled();
		expect(bulk()).toBeDisabled();
		expect(queue.mock.calls.map(([request]) => request.submit.id)).toEqual([
			"A",
			"A",
		]);
	});

	it.each([
		"en",
		"ja",
	] as const)("retains a server-only job in %s across a failed first save, offline open and missing lookup", async (locale) => {
		const key = await workOrderRowKey(seed, "A");
		const copy = intakeCopy(locale);
		let phase: "quota" | "offline" | "missing" | "verified" = "quota";
		const queue = vi.fn(() => ({ id: secondJob }));
		network({
			openBatch: () => {
				if (phase === "offline") throw new ApiError(503, "Offline");
				return {
					seed,
					rows:
						phase === "quota"
							? { [key]: { requestSha256: oldDigest, resourceId: firstJob } }
							: {},
				};
			},
			lookup: () => {
				if (phase !== "verified") throw missing();
				return { id: firstJob };
			},
			preview: () => twoRows(),
			queue,
		});
		renderWithQuery(<IntakeClient copy={copy} />, locale);
		const source = screen.getByLabelText(copy.sourceDocument);
		fireEvent.change(source, { target: { value: alpha } });
		const button = screen.getByRole("button", { name: copy.preview });
		const preview = async () => {
			await waitFor(() => expect(button).toBeEnabled());
			fireEvent.click(button);
		};
		const recovered = () =>
			screen.queryByRole("link", { name: copy.recovered });
		const write = Storage.prototype.setItem;
		const storage = vi
			.spyOn(Storage.prototype, "setItem")
			.mockImplementation(function (this: Storage, key, value) {
				if (this === sessionStorage && value.includes(firstJob))
					throw new DOMException("Quota", "QuotaExceededError");
				write.call(this, key, value);
			});
		try {
			await preview();
			expect(await screen.findByRole("alert")).toHaveTextContent(
				copy.receiptStorage,
			);
			expect(recovered()).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		} finally {
			storage.mockRestore();
		}
		phase = "offline";
		await preview();
		await screen.findByRole("alert");
		expect(recovered()).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
		expect(screen.queryByRole("button", { name: copy.queue })).toBeNull();
		fireEvent.change(source, { target: { value: beta } });
		await preview();
		await screen.findByRole("alert");
		expect(recovered()).toBeNull();
		fireEvent.change(source, { target: { value: alpha } });
		sessionStorage.clear();
		phase = "missing";
		await preview();
		await screen.findByRole("heading", { name: "A" });
		expect(forRow("A").getByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${firstJob}`,
		);
		expect(forRow("B").getByRole("button")).toBeDisabled();
		expect(queue).not.toHaveBeenCalled();
		phase = "verified";
		await preview();
		await screen.findByRole("link", { name: copy.queued });
		expect(forRow("B").getByRole("button")).toBeEnabled();
	});
});

it.each([
	["en", "read"],
	["ja", "read"],
	["en", "write"],
	["ja", "write"],
	["en", "readback"],
	["ja", "readback"],
] as const)("requires a fresh preview in %s after tab %s fails before queue dispatch", async (locale, failure) => {
	const copy = intakeCopy(locale);
	let launchDigest = oldDigest;
	const queue = vi.fn((_request: SubmitRequest) => ({ id: firstJob }));
	const preview = vi.fn(() =>
		fixture(
			"Batch",
			["A", "B"].map((id) => ({ ...commonRow, id, name: id, launchDigest })),
		),
	);
	network({ preview, queue });
	let view = renderWithQuery(<IntakeClient copy={copy} />, locale);
	fireEvent.change(screen.getByLabelText(copy.sourceDocument), {
		target: { value: alpha },
	});
	let submit = screen.getByRole("button", { name: copy.preview });
	await waitFor(() => expect(submit).toBeEnabled());
	fireEvent.click(submit);
	await screen.findByRole("heading", { name: "A" });
	const row = (id: string) =>
		forRow(id).getByRole("button", { name: copy.queue });
	const bulk = () =>
		screen.getByRole("button", {
			name: (name) => name.startsWith(copy.queueReady),
		});
	const buttons = [row("A"), row("B"), bulk()];
	let written = false;
	const get = Storage.prototype.getItem;
	const set = Storage.prototype.setItem;
	const read = vi
		.spyOn(Storage.prototype, "getItem")
		.mockImplementation(function (this: Storage, key) {
			if (
				this === sessionStorage &&
				(failure === "read" || (failure === "readback" && written))
			)
				throw new DOMException("Blocked", "SecurityError");
			return get.call(this, key);
		});
	const write = vi
		.spyOn(Storage.prototype, "setItem")
		.mockImplementation(function (this: Storage, key, value) {
			if (this === sessionStorage && failure === "write")
				throw new DOMException("Full", "QuotaExceededError");
			set.call(this, key, value);
			if (this === sessionStorage) written = true;
		});
	try {
		fireEvent.click(failure === "write" ? bulk() : row("A"));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			copy.receiptStorage,
		);
	} finally {
		read.mockRestore();
		write.mockRestore();
	}
	for (const button of buttons) {
		expect(button).toBeDisabled();
		fireEvent.click(button);
	}
	expect(queue).not.toHaveBeenCalled();
	if (failure === "readback") {
		expect(written).toBe(true);
		view.unmount();
		launchDigest = newDigest;
		view = renderWithQuery(<IntakeClient copy={copy} />, locale);
		fireEvent.change(screen.getByLabelText(copy.sourceDocument), {
			target: { value: alpha },
		});
		submit = screen.getByRole("button", { name: copy.preview });
		await waitFor(() => expect(submit).toBeEnabled());
	}
	fireEvent.click(submit);
	await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
	await screen.findByRole("heading", { name: "A" });
	expect(bulk()).toBeEnabled();
	expect(row("A")).toBeEnabled();
	expect(row("B")).toBeEnabled();
	fireEvent.click(row("A"));
	await forRow("A").findByRole("link", { name: copy.queued });
	expect(queue).toHaveBeenCalledTimes(1);
	expect(queue.mock.calls[0]?.[0].submit.digest).toBe(launchDigest);
	view.client.clear();
});

it.each([
	["during", 404],
	["during", 503],
	["after", 404],
	["after", 503],
	["after", 410],
] as const)("refreshes inspection without dispatch when the old acceptance arrives %s preview (lookup %s)", async (timing, status) => {
	let acknowledge!: (value: { id: string }) => void;
	const pending = new Promise<{ id: string }>((resolve) => {
		acknowledge = resolve;
	});
	let finish!: (value: WorkOrderPreview) => void;
	const refresh = new Promise<WorkOrderPreview>((resolve) => {
		finish = resolve;
	});
	const batch = fixture(
		"Batch",
		["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
	);
	const queue = vi.fn(() => pending);
	const preview = vi
		.fn()
		.mockResolvedValueOnce(batch)
		.mockImplementationOnce(() => refresh);
	network({
		queue,
		preview,
		lookup() {
			throw new ApiError(status, "Unavailable", {
				code:
					status === 404
						? "CREATE_REQUEST_NOT_FOUND"
						: status === 410
							? "CREATE_REQUEST_GONE"
							: "SERVICE_UNAVAILABLE",
			});
		},
	});
	const first = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	fireEvent.click(forRow("A").getByRole("button"));
	await waitFor(() => expect(queue).toHaveBeenCalledOnce());
	first.unmount();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
	const completePreview = async () => {
		await act(async () => {
			finish(batch);
			await refresh;
		});
		await screen.findByRole("heading", { name: "A" });
	};
	if (timing === "after") await completePreview();
	const earlier = screen.queryByRole("heading", { name: "A" })
		? forRow("A").queryByRole("button")
		: null;
	await act(async () => {
		acknowledge({ id: firstJob });
		await pending;
	});
	if (timing === "during") await completePreview();
	if (status === 410) expect(forRow("A").queryByRole("link")).toBeNull();
	else
		expect(forRow("A").getByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${firstJob}`,
		);
	expect(forRow("B").getByRole("button")).toBeDisabled();
	expect(
		screen.getByRole("button", { name: "Queue all eligible orders (0)" }),
	).toBeDisabled();
	expect(screen.getByRole("status")).toHaveTextContent("Queued 0 / 2");
	if (earlier) fireEvent.click(earlier);
	expect(queue).toHaveBeenCalledOnce();
});

it.each([
	["register", "CREATE_SESSION_CHANGED"],
	["lookup", "CREATE_SESSION_CHANGED"],
	["preview", "CREATE_SESSION_CHANGED"],
	["submit", "CREATE_SESSION_CHANGED"],
	["register", "TENANT_CHANGED"],
	["lookup", "TENANT_CHANGED"],
	["preview", "TENANT_CHANGED"],
	["submit", "TENANT_CHANGED"],
] as const)("revokes all inspection and launch permissions when %s detects %s", async (phase, code) => {
	let revoked = false;
	const changed = new ApiError(409, "Session changed", { code });
	const queue = vi.fn(() => {
		if (revoked) throw changed;
		return { id: firstJob };
	});
	network({
		queue,
		openBatch(seed) {
			if (revoked && phase === "register") throw changed;
			return { seed, rows: {} };
		},
		lookup() {
			if (revoked && phase === "lookup") throw changed;
			return { id: firstJob };
		},
		preview() {
			if (revoked && phase === "preview") throw changed;
			return fixture(
				"Batch",
				["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
			);
		},
	});
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	fireEvent.click(forRow("A").getByRole("button"));
	await forRow("A").findByRole("link");
	const stale = forRow("B").getByRole("button");
	const headers = apiFetch.mock.calls
		.filter(([url]) => url === "/api/work-orders")
		.map(([, init]) => new Headers(init.headers).get(CREATE_SESSION_HEADER));
	expect(headers[0]).toBeTruthy();
	expect(headers).toEqual([headers[0], headers[0], headers[0]]);
	revoked = true;
	if (phase === "submit") fireEvent.click(stale);
	else await previewButton();
	expect(await screen.findByRole("alert")).toHaveTextContent("Session changed");
	const noAccess = () => {
		expect(screen.queryByRole("heading", { name: "A" })).toBeNull();
		expect(screen.queryByRole("link", { name: /job$/i })).toBeNull();
		fireEvent.click(stale);
		expect(queue).toHaveBeenCalledTimes(phase === "submit" ? 2 : 1);
	};
	noAccess();
	const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
		throw new Error("Offline");
	});
	try {
		await previewButton();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			intakeCopy("en").receiptStorage,
		);
		noAccess();
	} finally {
		read.mockRestore();
	}
});

it.each([
	"expired submit",
	"expired lookup",
	"session changed locally",
] as const)("does not republish a pending preview after access revocation (%s)", async (phase) => {
	let deny!: (reason: ApiError) => void;
	let accept!: (result: { id: string }) => void;
	const launch = new Promise<{ id: string }>((resolve, reject) => {
		accept = resolve;
		deny = reject;
	});
	const queue = vi.fn(() =>
		phase === "expired lookup" ? { id: firstJob } : launch,
	);
	const batch = fixture(
		"Batch",
		["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
	);
	let show!: (value: WorkOrderPreview) => void;
	const refresh = new Promise<WorkOrderPreview>((resolve) => {
		show = resolve;
	});
	const preview = vi
		.fn()
		.mockResolvedValueOnce(batch)
		.mockImplementationOnce(() => refresh);
	const lookup = vi.fn<NonNullable<TestNetwork["lookup"]>>(() => {
		throw new ApiError(404, "Missing", { code: "CREATE_REQUEST_NOT_FOUND" });
	});
	if (phase === "expired lookup") lookup.mockImplementationOnce(() => launch);
	network({ queue, lookup, preview });
	const original = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	fireEvent.click(forRow("A").getByRole("button"));
	await waitFor(() => expect(queue).toHaveBeenCalledOnce());
	if (phase === "expired lookup") {
		await forRow("A").findByRole("link");
		await previewButton();
		await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
	}
	original.unmount();
	const { client } = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
	const session = client.getQueryData(SESSION_QUERY_KEY);
	await act(async () => {
		if (phase === "session changed locally") {
			client.setQueryData(SESSION_QUERY_KEY, {
				configured: true,
				authenticated: false,
			});
			accept({ id: firstJob });
		} else
			deny(
				new ApiError(409, "Session changed", {
					code: "CREATE_SESSION_CHANGED",
				}),
			);
		await launch.catch(() => {});
	});
	await act(async () => {
		client.setQueryData(SESSION_QUERY_KEY, session);
		show(batch);
		await refresh;
	});
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: "Preview work orders" }),
		).toBeEnabled(),
	);
	expect(screen.queryByRole("heading", { name: "A" })).toBeNull();
	expect(screen.queryByRole("link", { name: /job$/i })).toBeNull();
	expect(queue).toHaveBeenCalledOnce();
});

it.each([
	"during",
	"after",
	"revoked",
] as const)("refreshes inspection when a previous launch settles %s a failed registration", async (timing) => {
	const seed = "e".repeat(32);
	let accept!: (value: { id: string }) => void;
	const pending = new Promise<{ id: string }>((resolve) => {
		accept = resolve;
	});
	let fail!: (error: Error) => void;
	const registration = new Promise<never>((_, reject) => {
		fail = reject;
	});
	const openBatch = vi
		.fn()
		.mockReturnValueOnce({ seed, rows: {} })
		.mockImplementationOnce(() => registration);
	const queue = vi.fn(() => pending);
	const lookup = vi.fn();
	network({ queue, openBatch, lookup });
	const original = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "Alpha" });
	fireEvent.click(forRow("Alpha").getByRole("button"));
	await waitFor(() => expect(queue).toHaveBeenCalledOnce());
	original.unmount();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await waitFor(() => expect(openBatch).toHaveBeenCalledTimes(2));
	const outage = async () => {
		await act(async () => {
			fail(
				timing === "revoked"
					? new ApiError(409, "Organization changed", {
							code: "TENANT_CHANGED",
						})
					: new ApiError(503, "Unavailable"),
			);
			await registration.catch(() => {});
		});
		await screen.findByRole("alert");
	};
	if (timing === "after") await outage();
	await act(async () => {
		accept({ id: firstJob });
		await pending;
	});
	if (timing !== "after") await outage();
	const link = screen.queryByRole("link", { name: intakeCopy("en").recovered });
	if (timing === "revoked") expect(link).toBeNull();
	else expect(link).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
	expect(screen.queryByRole("heading", { name: "Alpha" })).toBeNull();
	expect(lookup).not.toHaveBeenCalled();
	expect(queue).toHaveBeenCalledOnce();
});

it.each([
	["before", "normal", true],
	["during", "normal", true],
	["after", "normal", true],
	["before", "quota", true],
	["during", "quota", true],
	["after", "blocked read", true],
	["before", "blocked read", true],
	["before", "accepted before refusal", true],
	["before", "403 before preview", false],
	["before", "401 before preview", false],
	["before", "403 between mounts", false],
	["before", "403 then other document", false],
	["before", "preview blocked read", true],
	["before", "preview blocked after quota", true],
	["before", "other document after suspension", false],
	["during", "different document", false],
	["after", "changed seed", false],
	["before", "page hidden before refusal", false],
	["after", "page hidden after refusal", false],
	["during", "revoked", false],
] as const)("handles the original acceptance %s failed registration after a rejected retry (%s)", async (timing, mode, visible) => {
	const seed = "a".repeat(32);
	let accept!: (result: { id: string }) => void;
	const original = new Promise<{ id: string }>((resolve) => {
		accept = resolve;
	});
	let decline!: (error: Error) => void;
	const retry = new Promise<never>((_, reject) => {
		decline = reject;
	});
	let fail!: (error: Error) => void;
	const registration = new Promise<never>((_, reject) => {
		fail = reject;
	});
	const queue = vi
		.fn()
		.mockImplementationOnce(() => original)
		.mockImplementationOnce(() => retry);
	const openBatch = vi
		.fn()
		.mockReturnValueOnce({ seed, rows: {} })
		.mockReturnValueOnce({ seed, rows: {} });
	const otherDocument =
		mode === "other document after suspension" ||
		mode === "403 then other document";
	if (otherDocument)
		openBatch.mockReturnValueOnce({ seed: "d".repeat(32), rows: {} });
	openBatch.mockImplementationOnce(() => registration);
	const lookup = vi.fn(() => {
		throw new ApiError(404, "Missing", { code: "CREATE_REQUEST_NOT_FOUND" });
	});
	network({
		openBatch,
		queue,
		lookup,
		preview: () =>
			fixture(
				"Batch",
				["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
			),
	});
	const enter = (value = alpha) => {
		const view = form();
		fireEvent.change(documentField(), { target: { value } });
		return view;
	};
	for (const index of [1, 2]) {
		const view = enter();
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		fireEvent.click(forRow("A").getByRole("button"));
		await waitFor(() => expect(queue).toHaveBeenCalledTimes(index));
		view.unmount();
	}
	if (mode !== "403 between mounts")
		enter(mode === "different document" ? beta : alpha);
	const hide = () => {
		fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
		fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
	};
	if (mode === "page hidden before refusal") hide();
	if (mode === "other document after suspension") {
		hide();
		fireEvent.change(documentField(), { target: { value: beta } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		fireEvent.change(documentField(), { target: { value: alpha } });
	}
	const denied = mode.startsWith("403") || mode.startsWith("401");
	const refuseRetry = async () =>
		act(async () => {
			decline(
				denied
					? new ApiError(mode.startsWith("401") ? 401 : 403, "Denied")
					: new ApiError(409, "Rejected", {
							code: "WORK_ORDER_PREVIEW_CHANGED",
						}),
			);
			await retry.catch(() => {});
		});
	if (mode !== "accepted before refusal" && !denied) await refuseRetry();
	if (mode === "page hidden after refusal") hide();
	if (mode === "changed seed") {
		const key = String(sessionStorage.key(0));
		const saved = JSON.parse(String(sessionStorage.getItem(key)));
		sessionStorage.setItem(
			key,
			JSON.stringify({ ...saved, seed: "b".repeat(32) }),
		);
	}
	const acknowledge = async () => {
		const read = Storage.prototype.getItem;
		const write = Storage.prototype.setItem;
		const get = vi
			.spyOn(Storage.prototype, "getItem")
			.mockImplementation(function (this: Storage, key) {
				if (
					this === sessionStorage &&
					(mode === "blocked read" ||
						mode === "accepted before refusal" ||
						(denied && mode !== "403 between mounts"))
				)
					throw new Error("Storage blocked");
				return read.call(this, key);
			});
		const set = vi
			.spyOn(Storage.prototype, "setItem")
			.mockImplementation(function (this: Storage, key, value) {
				if (
					this === sessionStorage &&
					(mode === "quota" || mode === "preview blocked after quota") &&
					value.includes(firstJob)
				)
					throw new Error("Storage full");
				write.call(this, key, value);
			});
		try {
			await act(async () => {
				accept({ id: firstJob });
				await original;
			});
		} finally {
			get.mockRestore();
			set.mockRestore();
		}
	};
	if (timing === "before") await acknowledge();
	if (mode === "accepted before refusal" || denied) await refuseRetry();
	if (mode === "403 between mounts") enter();
	if (mode === "403 then other document") {
		fireEvent.change(documentField(), { target: { value: beta } });
		await previewButton();
		await screen.findByRole("heading", { name: "A" });
		fireEvent.change(documentField(), { target: { value: alpha } });
	}
	if (
		mode === "preview blocked read" ||
		mode === "preview blocked after quota"
	) {
		const blocked = vi
			.spyOn(Storage.prototype, "getItem")
			.mockImplementation(() => {
				throw new Error("Read unavailable");
			});
		try {
			await previewButton();
			await screen.findByRole("alert");
			expect(
				screen.queryByRole("link", { name: intakeCopy("en").recovered }),
			).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
			expect(screen.queryByRole("button", { name: /Queue/ })).toBeNull();
		} finally {
			blocked.mockRestore();
		}
	}
	await previewButton();
	await waitFor(() =>
		expect(openBatch).toHaveBeenCalledTimes(otherDocument ? 4 : 3),
	);
	if (timing === "during") await acknowledge();
	await act(async () => {
		fail(
			mode === "revoked"
				? new ApiError(409, "Denied", { code: "TENANT_CHANGED" })
				: new ApiError(503, "Unavailable"),
		);
		await registration.catch(() => {});
	});
	await screen.findByRole("alert");
	if (timing === "after") await acknowledge();
	const link = screen.queryByRole("link", { name: intakeCopy("en").recovered });
	if (visible) expect(link).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
	else expect(link).toBeNull();
	expect(screen.queryByRole("button", { name: /Queue/ })).toBeNull();
	expect(queue).toHaveBeenCalledTimes(2);
	expect(lookup).toHaveBeenCalledOnce();
});

it.each([
	"during preview",
	"after preview",
	"before acknowledgement",
	"restore job and click A",
	"restore job and queue all",
] as const)("holds a newly observed row when its tab history returns %s", async (timing) => {
	const seed = "f".repeat(32);
	let accept!: (job: { id: string }) => void;
	const original = new Promise<{ id: string }>((resolve) => {
		accept = resolve;
	});
	const queue = vi
		.fn()
		.mockImplementationOnce(() => original)
		.mockResolvedValue({ id: secondJob });
	const lookup = vi.fn(() => ({ id: firstJob }));
	const result = fixture(
		"Batch",
		["A", "B"].map((id) => ({ ...commonRow, id, name: id })),
	);
	let finish!: () => void;
	const reviewing = new Promise<WorkOrderPreview>((resolve) => {
		finish = () => resolve(result);
	});
	const preview = vi
		.fn()
		.mockResolvedValueOnce(result)
		.mockImplementationOnce(() => reviewing)
		.mockResolvedValue(result);
	network({ queue, lookup, preview, openBatch: () => ({ seed, rows: {} }) });
	const first = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	fireEvent.click(forRow("A").getByRole("button"));
	await waitFor(() => expect(queue).toHaveBeenCalledOnce());
	const key = String(sessionStorage.key(0));
	const saved = String(sessionStorage.getItem(key));
	first.unmount();
	sessionStorage.clear();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
	expect(lookup).not.toHaveBeenCalled();
	const show = async () => {
		await act(async () => {
			finish();
			await reviewing;
		});
		await screen.findByRole("heading", { name: "A" });
	};
	if (timing !== "during preview") await show();
	const restored = timing.startsWith("restore job");
	if (restored) {
		const tab = JSON.parse(saved);
		tab.rows[await workOrderRowKey(seed, "A")].resourceId = firstJob;
		sessionStorage.setItem(key, JSON.stringify(tab));
		fireEvent.click(
			timing === "restore job and click A"
				? forRow("A").getByRole("button")
				: screen.getByRole("button", { name: "Queue all eligible orders (2)" }),
		);
		expect(await forRow("A").findByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${firstJob}`,
		);
	} else sessionStorage.setItem(key, saved);
	if (timing === "before acknowledgement") {
		fireEvent.click(forRow("B").getByRole("button"));
		await waitFor(() => expect(forRow("B").getByRole("button")).toBeDisabled());
	}
	const blocked = restored
		? vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
				throw new Error("Read unavailable");
			})
		: undefined;
	try {
		await act(async () => {
			accept({ id: firstJob });
			await original;
		});
	} finally {
		blocked?.mockRestore();
	}
	if (timing === "during preview") await show();
	expect(
		forRow("A").getByRole("link", { name: intakeCopy("en").inspectFailed }),
	).toHaveAttribute("href", `/vod/jobs/${firstJob}`);
	expect(screen.getByRole("status")).toHaveTextContent("Queued 0 / 2");
	const sibling = forRow("B").getByRole("button");
	const bulk = screen.getByRole("button", {
		name: "Queue all eligible orders (0)",
	});
	expect(sibling).toBeDisabled();
	expect(bulk).toBeDisabled();
	fireEvent.click(sibling);
	fireEvent.click(bulk);
	expect(queue).toHaveBeenCalledOnce();
	await previewButton();
	await screen.findByRole("button", { name: "Queue all eligible orders (1)" });
	expect(lookup).toHaveBeenCalledOnce();
	expect(screen.getByRole("status")).toHaveTextContent("Queued 1 / 2");
	fireEvent.click(forRow("B").getByRole("button"));
	await forRow("B").findByRole("link");
	expect(queue).toHaveBeenCalledTimes(2);
});

it.each([
	"before",
	"during",
	"during retry",
] as const)("distinguishes the current submission when A settles %s B's refused launch", async (timing) => {
	let accept!: (job: { id: string }) => void;
	const original = new Promise<{ id: string }>((resolve) => {
		accept = resolve;
	});
	let refuse!: (error: ApiError) => void;
	const second = new Promise<never>((_, reject) => {
		refuse = reject;
	});
	const retry = timing === "during retry";
	const queue = vi.fn().mockImplementationOnce(() => original);
	if (retry) queue.mockRejectedValueOnce(new Error("Outcome unknown"));
	queue
		.mockImplementationOnce(() => second)
		.mockResolvedValue({ id: thirdJob });
	const result = fixture(
		"Batch",
		["A", "B", "C"].map((id) => ({ ...commonRow, id, name: id })),
	);
	network({ queue, lookup: () => ({ id: firstJob }), preview: () => result });
	const first = form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("heading", { name: "A" });
	fireEvent.click(forRow("A").getByRole("button"));
	await waitFor(() => expect(queue).toHaveBeenCalledOnce());
	first.unmount();
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	await screen.findByRole("link", { name: intakeCopy("en").queued });
	const acknowledge = () =>
		act(async () => {
			accept({ id: firstJob });
			await original;
		});
	if (timing === "before") await acknowledge();
	if (retry) {
		fireEvent.click(forRow("B").getByRole("button"));
		await screen.findByRole("alert");
		expect(forRow("C").getByRole("button")).toBeDisabled();
	}
	fireEvent.click(forRow("B").getByRole("button"));
	await waitFor(() => expect(queue).toHaveBeenCalledTimes(retry ? 3 : 2));
	if (timing !== "before") await acknowledge();
	await act(async () => {
		refuse(
			new ApiError(409, "Rejected", { code: "WORK_ORDER_PREVIEW_CHANGED" }),
		);
		await second.catch(() => {});
	});
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"The plan changed.",
	);
	expect(forRow("A").getByRole("link")).toHaveAttribute(
		"href",
		`/vod/jobs/${firstJob}`,
	);
	expect(forRow("B").getByRole("button")).toBeDisabled();
	const sibling = forRow("C").getByRole("button");
	const bulk = screen.getByRole("button", {
		name: /Queue all eligible orders/,
	});
	if (retry) {
		expect(sibling).toBeDisabled();
		expect(bulk).toBeDisabled();
		expect(queue).toHaveBeenCalledTimes(3);
	} else {
		expect(sibling).toBeEnabled();
		expect(bulk).toHaveAccessibleName("Queue all eligible orders (1)");
		expect(bulk).toBeEnabled();
		fireEvent.click(bulk);
		expect(await forRow("C").findByRole("link")).toHaveAttribute(
			"href",
			`/vod/jobs/${thirdJob}`,
		);
		expect(queue.mock.calls.map(([request]) => request.submit.id)).toEqual([
			"A",
			"B",
			"C",
		]);
	}
});

it("keeps XML settings separate when pasting JSON, shows included names and restores XML", async () => {
	const requests: WorkOrderPreviewRequest[] = [];
	network({
		preview: (r) => {
			requests.push(r);
			return fixture("Included", [
				{
					...commonRow,
					name: "Included",
					outputAccess: [
						{ key: "archive", kind: "S3", state: "DEFAULT_PRIVATE" },
					],
				},
				{
					...commonRow,
					id: "other",
					name: "Excluded",
					errors: ["PUBLIC_READ"],
				},
			]);
		},
	});
	form();
	const profile = JSON.stringify({
		version: 1,
		orders: "Batch.Task",
		fields: { id: "ID" },
	});
	fireEvent.change(documentField(), { target: { value: alpha } });
	const mapping = screen.getByLabelText("Mapping profile (JSON)");
	fireEvent.change(mapping, { target: { value: profile } });
	fireEvent.change(documentField(), {
		target: { value: '[{"id":"a"},{"id":"b"}]' },
	});
	expect(mapping).toHaveValue("");
	expect(await screen.findByText(/2 orders/)).toBeVisible();
	fireEvent.click(screen.getByRole("checkbox", { name: /test label/ }));
	await previewButton();
	const queued = await screen.findByRole("button", {
		name: "Queue all eligible orders (1)",
	});
	expect(queued).toHaveAccessibleDescription(
		/Included.*Needs changes.*Excluded/,
	);
	expect(screen.getByText("Private ACL applied by intake")).toBeVisible();
	expect(requests[0]).toMatchObject({ format: "JSON", testBatch: true });
	expect(requests[0]?.mapping).toBeUndefined();
	fireEvent.change(documentField(), { target: { value: alpha } });
	expect(mapping).toHaveValue(profile);
	fireEvent.click(screen.getByRole("button", { name: "Use standard mapping" }));
	expect(mapping).toHaveValue("");
	fireEvent.click(screen.getByRole("button", { name: "Restore mapping" }));
	expect(mapping).toHaveValue(profile);
});
it("retries a failed profile with the standard mapping without losing edits", async () => {
	const requests: WorkOrderPreviewRequest[] = [];
	network({
		preview: (r) => {
			requests.push(r);
			return fixture("Alpha");
		},
	});
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	const profile = screen.getByLabelText("Mapping profile (JSON)");
	fireEvent.change(profile, { target: { value: "bad-profile" } });
	await previewButton();
	fireEvent.click(
		await screen.findByRole("button", {
			name: "Use standard mapping and preview again",
		}),
	);
	await waitFor(() => expect(requests).toHaveLength(1));
	expect(requests[0]?.mapping).toBeUndefined();
	await waitFor(() =>
		expect(
			screen.getByRole("button", { name: "Restore mapping" }),
		).toBeEnabled(),
	);
	fireEvent.click(screen.getByRole("button", { name: "Restore mapping" }));
	expect(profile).toHaveValue("bad-profile");
});
it.each([
	0, 41,
])("only recommends changing the mapping for zero results (count %i)", async (orderCount) => {
	network({
		openBatch: () => {
			throw new ApiError(422, "Invalid", { code: "ORDER_COUNT", orderCount });
		},
	});
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	fireEvent.change(screen.getByLabelText("Mapping profile (JSON)"), {
		target: {
			value: JSON.stringify({
				version: 1,
				orders: "Batch.Task",
				fields: { id: "ID" },
			}),
		},
	});
	await previewButton();
	await waitFor(() =>
		expect(document.activeElement?.id).toBe(
			orderCount ? "intake-text" : "intake-mapping",
		),
	);
	expect(
		!!screen.queryByRole("button", {
			name: "Use standard mapping and preview again",
		}),
	).toBe(orderCount === 0);
});
it("moves focus to the default template when the server reports a missing template ID", async () => {
	network({
		openBatch: () => {
			throw new ApiError(422, "Invalid", {
				code: "INVALID_FIELD",
				row: 1,
				field: "templateId",
			});
		},
	});
	form();
	fireEvent.change(documentField(), { target: { value: alpha } });
	await previewButton();
	const field = screen.getByRole("combobox", { name: "Default VOD template" });
	await waitFor(() => expect(field).toHaveFocus());
	expect(field).toHaveAccessibleDescription(
		/#1.*select a default VOD template/,
	);
});
