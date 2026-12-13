import { webcrypto } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError, apiFetch } from "@/lib/api";
import {
	openWorkOrderBatch,
	type WorkOrderMemory,
	workOrderRowKey,
} from "./batch-receipts";

vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: vi.fn(),
}));

beforeEach(() => {
	vi.stubGlobal("crypto", webcrypto);
	vi.clearAllMocks();
});
const input = {
	format: "XML" as const,
	document: "<workOrder />",
	aisaSelection: "OFF" as const,
};
const authority = {
	scope: ["organization", "principal"],
	headers: {},
	beforeSend: () => {},
};

it("refuses to open a batch when its seed cannot be persisted", async () => {
	await expect(
		openWorkOrderBatch(input, authority, {
			getItem: () => null,
			setItem: () => {
				throw new DOMException("Storage unavailable", "SecurityError");
			},
		}),
	).rejects.toMatchObject({ details: { code: "WORK_ORDER_RECEIPT_STORAGE" } });
	expect(apiFetch).not.toHaveBeenCalled();
});

it.each([
	"quota",
	"unreadable",
] as const)("refuses dispatch when its row seal is %s", async (kind) => {
	const values = new Map<string, string>();
	let failing = false;
	vi.mocked(apiFetch).mockImplementationOnce(async (_url, init) => ({
		seed: JSON.parse(String(init?.body)).seed,
		rows: {},
	}));
	const batch = await openWorkOrderBatch(input, authority, {
		getItem: (key) => values.get(key) ?? null,
		setItem: (key, value) => {
			if (!failing) {
				values.set(key, value);
				return;
			}
			if (kind === "quota")
				throw new DOMException("No space", "QuotaExceededError");
		},
	});
	expect(apiFetch).toHaveBeenCalledTimes(1);
	vi.clearAllMocks();
	failing = true;
	await expect(
		batch.submit(
			{
				...input,
				seed: batch.seed,
				pricing: {
					aisaBilling: "CONTRACT",
					monthlyRepeats: 1,
					paygAisaAllowanceMinutes: 0,
				},
			},
			"row",
			"a".repeat(64),
		),
	).rejects.toMatchObject({ details: { code: "WORK_ORDER_RECEIPT_STORAGE" } });
	expect(apiFetch).not.toHaveBeenCalled();
});

it("reopens server receipts in a new tab and verifies the original launch digest", async () => {
	const seed = "c".repeat(32);
	const key = "a".repeat(64);
	const requestSha256 = "b".repeat(64);
	const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	const storage = new Map<string, string>();
	vi.mocked(apiFetch)
		.mockResolvedValueOnce({ seed, rows: { [key]: { requestSha256 } } })
		.mockResolvedValueOnce({ id, status: "FINISHED" });
	const batch = await openWorkOrderBatch(input, authority, {
		getItem: (key) => storage.get(key) ?? null,
		setItem: (key, value) => {
			storage.set(key, value);
		},
	});
	expect(batch.seed).toBe(seed);
	expect((await batch.recover()).get(key)).toEqual({
		status: "accepted",
		resourceId: id,
	});
	const lookup = vi.mocked(apiFetch).mock.calls[1];
	expect(lookup?.[0]).toBe("/api/encoding-jobs");
	expect(new Headers(lookup?.[1]?.headers).get("Idempotency-Key")).toBe(key);
	expect(JSON.stringify([...storage.values()])).not.toContain(input.document);
});

it("retains the acknowledged link and stops if storing it fails after launch", async () => {
	const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	let bytes: string | null = null;
	const store = {
		getItem: () => bytes,
		setItem: (_key: string, value: string) => {
			if (value.includes(id))
				throw new DOMException("No space", "QuotaExceededError");
			bytes = value;
		},
	};
	vi.mocked(apiFetch)
		.mockImplementationOnce(async (_, init) => ({
			seed: JSON.parse(String(init?.body)).seed,
			rows: {},
		}))
		.mockResolvedValueOnce({ id, status: "QUEUED", enqueueConfirmed: true });
	const batch = await openWorkOrderBatch(input, authority, store);
	expect(
		await batch.submit(
			{
				...input,
				seed: batch.seed,
				pricing: {
					aisaBilling: "CONTRACT",
					monthlyRepeats: 1,
					paygAisaAllowanceMinutes: 0,
				},
			},
			"A",
			"a".repeat(64),
		),
	).toEqual({ status: "quarantined", resourceId: id });
	expect(apiFetch).toHaveBeenCalledTimes(2);
});

it("never replaces a locally observed job with a conflicting server seal", async () => {
	const seed = "c".repeat(32);
	const key = await workOrderRowKey(seed, "A");
	const resourceId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	let bytes = JSON.stringify({
		seed,
		rows: { [key]: { requestSha256: "a".repeat(64), resourceId } },
	});
	vi.mocked(apiFetch).mockResolvedValueOnce({
		seed,
		rows: {
			[key]: {
				requestSha256: "b".repeat(64),
				resourceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
			},
		},
	});
	const batch = await openWorkOrderBatch(input, authority, {
		getItem: () => bytes,
		setItem: (_, value) => {
			bytes = value;
		},
	});
	expect((await batch.recover()).get(key)).toEqual({
		status: "quarantined",
		resourceId,
	});
	expect(apiFetch).toHaveBeenCalledOnce();
});

it.each([
	[409, "CREATE_REQUEST_CONFLICT"],
	[503, "WORK_ORDER_RECEIPT_PENDING"],
	[503, "WORK_ORDER_PREVIEW_CHANGED"],
] as const)("keeps a sole attempt sealed after %s %s", async (status, code) => {
	const seed = "c".repeat(32);
	const key = await workOrderRowKey(seed, "A");
	const requestSha256 = "a".repeat(64);
	let bytes: string | null = null;
	const rejection = new ApiError(status, "Request failed", { code });
	vi.mocked(apiFetch)
		.mockResolvedValueOnce({ seed, rows: {} })
		.mockRejectedValueOnce(rejection)
		.mockRejectedValueOnce(
			new ApiError(404, "Missing", { code: "CREATE_REQUEST_NOT_FOUND" }),
		);
	const batch = await openWorkOrderBatch(input, authority, {
		getItem: () => bytes,
		setItem: (_, value) => {
			bytes = value;
		},
	});
	const request = {
		...input,
		seed,
		pricing: {
			aisaBilling: "CONTRACT" as const,
			monthlyRepeats: 1,
			paygAisaAllowanceMinutes: 0,
		},
	};
	await expect(batch.submit(request, "A", requestSha256)).rejects.toBe(
		rejection,
	);
	expect((await batch.recover()).get(key)).toEqual({
		status: "pending",
		requestSha256,
	});
	await expect(
		batch.submit(request, "A", "b".repeat(64)),
	).rejects.toMatchObject({
		details: { code: "WORK_ORDER_RECEIPT_PENDING" },
	});
	expect(apiFetch).toHaveBeenCalledTimes(3);
});

it("forwards only fresh confirmed enqueues from this open batch", async () => {
	const seed = "1".repeat(32);
	const ids = Array.from(
		{ length: 8 },
		(_, index) => `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${index}`,
	);
	const seal = "a".repeat(64);
	const bodies: Record<string, unknown>[] = [];
	const outcomes = [
		{ id: ids[1], status: "QUEUED", enqueueConfirmed: true },
		{ id: ids[2], status: "QUEUED", enqueueConfirmed: true, replayed: true },
		{ id: ids[3], status: "QUEUED" },
		{ id: ids[4], status: "RUNNING", replayed: true },
		{ id: ids[5], status: "QUEUED", enqueueConfirmed: true },
		{ id: ids[6], status: "QUEUED", enqueueConfirmed: true },
		{ id: ids[7], status: "QUEUED", enqueueConfirmed: true },
	];
	const key = await workOrderRowKey(seed, "prior");
	vi.mocked(apiFetch).mockImplementation(async (url, init) => {
		if (url === "/api/encoding-jobs")
			return { id: ids[0], status: "RUNNING", enqueueConfirmed: true };
		const body = JSON.parse(String(init?.body));
		if (body.operation === "OPEN_BATCH")
			return {
				seed,
				rows: { [key]: { requestSha256: seal, resourceId: ids[0] } },
			};
		bodies.push(body);
		if (body.submit.id === "lost") throw new Error("Lost reply");
		return outcomes.shift();
	});
	let bytes: string | null = null;
	const storage = {
		getItem: () => bytes,
		setItem: (_: string, value: string) => {
			if (value.includes(String(ids[5])))
				throw new DOMException("Full", "QuotaExceededError");
			bytes = value;
		},
	};
	const batch = await openWorkOrderBatch(input, authority, storage);
	await batch.recover();
	const request = {
		...input,
		seed,
		pricing: {
			aisaBilling: "CONTRACT" as const,
			monthlyRepeats: 1,
			paygAisaAllowanceMinutes: 0,
		},
	};
	await expect(batch.submit(request, "lost", seal)).rejects.toThrow(
		"Lost reply",
	);
	for (const id of [
		"confirmed",
		"replay",
		"unknown",
		"running",
		"quota",
		"another",
	])
		await batch.submit(request, id, seal);
	expect(bodies).toHaveLength(7);
	for (const body of bodies.slice(0, 2))
		expect(body).not.toHaveProperty("confirmedEnqueues");
	for (const body of bodies.slice(2))
		expect(body.confirmedEnqueues).toEqual([ids[1]]);
	const reopened = await openWorkOrderBatch(input, authority, storage);
	await reopened.recover();
	await expect(reopened.submit(request, "reopened", seal)).resolves.toEqual({
		status: "accepted",
		resourceId: ids[7],
	});
	expect(bodies.at(-1)).not.toHaveProperty("confirmedEnqueues");
});

it("keeps a server-only seal scoped to its organization, operator and document despite a late registration", async () => {
	const first = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	const other = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
	const seed = "a".repeat(32);
	const key = await workOrderRowKey(seed, "row");
	const memory: WorkOrderMemory = new Map();
	const onKnownJobs = vi.fn();
	const session = { ...authority, memory, onKnownJobs };
	let bytes: string | null = null;
	let unavailable = false;
	const storage = {
		getItem: () => {
			if (unavailable) throw new Error("Offline");
			return bytes;
		},
		setItem: (_: string, value: string) => {
			if (value.includes(first)) throw new Error("Full");
			bytes = value;
		},
	};
	const row = (resourceId: string) => ({
		requestSha256: "f".repeat(64),
		resourceId,
	});
	vi.mocked(apiFetch).mockResolvedValueOnce({
		seed,
		rows: { [key]: row(first) },
	});
	await expect(
		openWorkOrderBatch(input, session, storage),
	).rejects.toMatchObject({ details: { code: "WORK_ORDER_RECEIPT_STORAGE" } });
	expect(onKnownJobs).toHaveBeenLastCalledWith([first]);

	let active = true;
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		active = false;
		return { seed: "b".repeat(32), rows: { [key]: row(other) } };
	});
	await expect(
		openWorkOrderBatch(
			input,
			{
				...session,
				beforeSend() {
					if (!active) throw new Error("The page or account changed");
				},
			},
			storage,
		),
	).rejects.toThrow("The page or account changed");
	expect(onKnownJobs).not.toHaveBeenCalledWith([other]);

	unavailable = true;
	for (const [scope, document] of [
		[["different", "principal"], input.document],
		[["organization", "different"], input.document],
		[authority.scope, `${input.document} `],
	] as [string[], string][]) {
		onKnownJobs.mockClear();
		await expect(
			openWorkOrderBatch(
				{ ...input, document },
				{ ...session, scope },
				storage,
			),
		).rejects.toMatchObject({
			details: { code: "WORK_ORDER_RECEIPT_STORAGE" },
		});
		expect(onKnownJobs).not.toHaveBeenCalled();
	}
	await expect(
		openWorkOrderBatch(input, session, storage),
	).rejects.toMatchObject({ details: { code: "WORK_ORDER_RECEIPT_STORAGE" } });
	expect(onKnownJobs).toHaveBeenCalledExactlyOnceWith([first]);
	expect(apiFetch).toHaveBeenCalledTimes(2);
});
