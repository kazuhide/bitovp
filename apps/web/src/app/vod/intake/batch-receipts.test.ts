import { webcrypto } from "node:crypto";
import { workOrderAttemptFingerprint } from "@bitovp/core/work-order";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError, apiFetch } from "@/lib/api";
import { CREATE_REQUEST_DIGEST_HEADER } from "@/lib/creation-submission-contract";
import { creationIntentDigest } from "@/lib/creation-submission-digest";
import {
	observeWorkOrderSettlements,
	openWorkOrderBatch,
	reportWorkOrderRevocation,
	type WorkOrderMemory,
	workOrderRowKey,
} from "./batch-receipts";

vi.mock("@/lib/api", async (original) => ({
	...(await original<Record<string, unknown>>()),
	apiFetch: vi.fn(),
}));

beforeEach(() => {
	vi.stubGlobal("crypto", webcrypto);
	// Each test starts a new browser document, without earlier hints.
	vi.stubGlobal("document", document.implementation.createHTMLDocument());
	vi.clearAllMocks();
});
it("matches existing Web Crypto tab fingerprints exactly", async () => {
	const key = JSON.stringify(["日本語", "operator", "d".repeat(64)]);
	const seed = "b".repeat(32);
	const attempt = JSON.stringify([
		"a".repeat(64),
		"f".repeat(64),
		crypto.randomUUID(),
	]);
	expect(workOrderAttemptFingerprint(key, seed, attempt)).toBe(
		await creationIntentDigest([key, JSON.stringify([seed, attempt])]),
	);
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

async function rejectionFixture(firstCheck = authority.beforeSend) {
	vi.mocked(apiFetch).mockReset();
	const seed = "e".repeat(32);
	const key = await workOrderRowKey(seed, "A");
	const digest = "b".repeat(64);
	const session = { ...authority, memory: new Map() as WorkOrderMemory };
	const request = {
		...input,
		seed,
		pricing: {
			aisaBilling: "CONTRACT" as const,
			monthlyRepeats: 1,
			paygAisaAllowanceMinutes: 0,
		},
	};
	const tab = {
		bytes: null as null | string,
		failure: "none" as "none" | "blocked" | "veto" | "quota" | "readback",
		getItem() {
			if (tab.failure === "blocked")
				throw new DOMException("Read blocked", "SecurityError");
			return tab.bytes;
		},
		setItem(_key: string, value: string) {
			if (tab.failure === "quota")
				throw new DOMException("Full", "QuotaExceededError");
			if (tab.failure === "veto") return;
			tab.bytes = value;
			if (tab.failure === "readback") tab.failure = "blocked";
		},
	};
	const open = async (rows = {}, beforeSend = authority.beforeSend) => {
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed, rows });
		return openWorkOrderBatch(input, { ...session, beforeSend }, tab);
	};
	const batch = await open({}, firstCheck);
	const rejection = new ApiError(409, "Rejected", {
		code: "WORK_ORDER_PREVIEW_CHANGED",
	});
	const missing = new ApiError(404, "Missing", {
		code: "CREATE_REQUEST_NOT_FOUND",
	});
	return { batch, open, tab, request, key, digest, rejection, missing };
}

const storageFailure = { details: { code: "WORK_ORDER_RECEIPT_STORAGE" } };
it.each([
	"erased",
	"blocked",
	"veto",
	"quota",
	"readback",
] as const)("retires exactly the server-rejected first attempt even if cleanup is %s", async (failure) => {
	const { batch, open, tab, request, digest, key, rejection } =
		await rejectionFixture();
	let stale: string | null = null;
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		stale = tab.bytes;
		if (failure === "erased") tab.bytes = null;
		else tab.failure = failure;
		throw rejection;
	});
	await expect(batch.submit(request, "A", digest)).rejects.toMatchObject(
		storageFailure,
	);
	tab.failure = "none";
	for (const saved of [tab.bytes, stale]) {
		tab.bytes = saved;
		const opened = await open();
		expect(await opened.recover()).toEqual(new Map());
		expect(JSON.parse(String(tab.bytes)).rows).toEqual({});
	}
	const refreshed = await open();
	vi.mocked(apiFetch).mockResolvedValueOnce({
		id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1",
		status: "RUNNING",
	});
	const changed = "c".repeat(64);
	await expect(refreshed.submit(request, "A", changed)).resolves.toMatchObject({
		status: "accepted",
	});
	expect(JSON.parse(String(tab.bytes)).rows[key]).toMatchObject({
		requestSha256: changed,
	});
});

it("excludes an unsent first seal after its verification read failed", async () => {
	const { batch, open, tab, request, digest } = await rejectionFixture();
	tab.failure = "readback";
	await expect(batch.submit(request, "A", digest)).rejects.toMatchObject(
		storageFailure,
	);
	expect(apiFetch).toHaveBeenCalledOnce();
	tab.failure = "none";
	expect(await (await open()).recover()).toEqual(new Map());
});

it.each([
	"readback",
	"quota",
] as const)("retains the first uncertain seal across a failed retry %s and remount", async (failure) => {
	const { batch, request, tab, digest, missing, key } =
		await rejectionFixture();
	vi.mocked(apiFetch).mockRejectedValueOnce(new Error("Lost reply"));
	await expect(batch.submit(request, "A", digest)).rejects.toThrow(
		"Lost reply",
	);
	tab.failure = failure;
	await expect(batch.submit(request, "A", digest)).rejects.toMatchObject(
		storageFailure,
	);
	expect(apiFetch).toHaveBeenCalledTimes(2);
	tab.failure = "none";
	vi.mocked(apiFetch)
		.mockResolvedValueOnce({ seed: request.seed, rows: {} })
		.mockRejectedValueOnce(missing);
	const review = await openWorkOrderBatch(input, authority, tab);
	expect((await review.recover()).get(key)).toEqual({
		status: "pending",
		requestSha256: digest,
	});
});

it.each([
	"WORK_ORDER_PREVIEW_CHANGED",
	"WORK_ORDER_RECEIPT_PENDING",
])("retains the earlier unknown result when a repeat gets 409 %s after storage loss", async (code) => {
	const { batch, open, tab, request, key, digest, missing } =
		await rejectionFixture();
	vi.mocked(apiFetch).mockRejectedValueOnce(new Error("Lost response"));
	await expect(batch.submit(request, "A", digest)).rejects.toThrow(
		"Lost response",
	);
	const rejected = new ApiError(409, "Rejected", { code });
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		tab.bytes = null;
		throw rejected;
	});
	await expect(batch.submit(request, "A", digest)).rejects.toBe(rejected);
	const reopened = await open();
	vi.mocked(apiFetch).mockRejectedValueOnce(missing);
	expect((await reopened.recover()).get(key)).toEqual({
		status: "pending",
		requestSha256: digest,
	});
	await expect(
		reopened.submit(request, "A", "f".repeat(64)),
	).rejects.toMatchObject({ details: { code: "WORK_ORDER_RECEIPT_PENDING" } });
});

it.each([
	"different attempt",
	"legacy",
	"repeat",
	"changed digest",
	"acknowledged",
	"server",
] as const)("preserves independent evidence (%s) when the first attempt is rejected", async (replacement) => {
	const { batch, open, tab, request, key, digest, missing, rejection } =
		await rejectionFixture();
	const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	const latestDigest =
		replacement === "changed digest" ? "f".repeat(64) : digest;
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		const snapshot = JSON.parse(String(tab.bytes));
		const row = snapshot.rows[key];
		if (replacement === "different attempt")
			row.localAttemptId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		if (replacement === "legacy") delete row.localAttemptId;
		if (replacement === "repeat") row.repeated = true;
		if (replacement === "acknowledged") row.resourceId = id;
		if (replacement === "server") tab.failure = "blocked";
		row.requestSha256 = latestDigest;
		tab.bytes = JSON.stringify(snapshot);
		throw rejection;
	});
	await expect(batch.submit(request, "A", digest)).rejects.toMatchObject(
		storageFailure,
	);
	tab.failure = "none";
	const reopened = await open(
		replacement === "server" ? { [key]: { requestSha256: digest } } : {},
	);
	vi.mocked(apiFetch).mockRejectedValueOnce(missing);
	expect((await reopened.recover()).get(key)).toEqual(
		replacement === "acknowledged"
			? { status: "quarantined", resourceId: id }
			: { status: "pending", requestSha256: latestDigest },
	);
});

it("retires a sole admission refusal without losing the sibling observed before a cleanup quota failure", async () => {
	const { batch, open, tab, request, digest } = await rejectionFixture();
	const sibling = await workOrderRowKey(request.seed, "B");
	const resourceId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
	vi.mocked(apiFetch).mockImplementationOnce(async (_url, init) => {
		expect(JSON.parse(String(init?.body))).not.toHaveProperty("localAttemptId");
		const snapshot = JSON.parse(String(tab.bytes));
		snapshot.rows[sibling] = { requestSha256: digest, resourceId };
		tab.bytes = JSON.stringify(snapshot);
		tab.failure = "quota";
		throw new ApiError(409, "Another job is pending", {
			code: "WORK_ORDER_RECEIPT_PENDING",
		});
	});
	await expect(batch.submit(request, "A", digest)).rejects.toMatchObject(
		storageFailure,
	);
	tab.failure = "none";
	tab.bytes = null;
	const reopened = await open();
	vi.mocked(apiFetch).mockResolvedValueOnce({
		id: resourceId,
		status: "QUEUED",
	});
	expect(await reopened.recover()).toEqual(
		new Map([
			[sibling, { status: "unconfirmed", resourceId, jobStatus: "QUEUED" }],
		]),
	);
});

async function delayedReply() {
	let active = true;
	const context = await rejectionFixture(() => {
		if (!active) throw new Error("Review closed");
	});
	const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	let finish!: (accepted: boolean) => void;
	const pending = new Promise<{
		id: string;
		status: string;
		enqueueConfirmed: boolean;
	}>((resolve, reject) => {
		finish = (accepted) =>
			accepted
				? resolve({ id, status: "QUEUED", enqueueConfirmed: true })
				: reject(context.rejection);
	});
	vi.mocked(apiFetch).mockImplementationOnce(() => pending);
	const first = context.batch
		.submit(context.request, "A", context.digest)
		.catch((error) => error);
	await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2));
	active = false;
	return {
		...context,
		id,
		settle: async (accepted = false) => {
			finish(accepted);
			expect(await first).toBeInstanceOf(Error);
		},
	};
}

it.each([
	"rejected",
	"accepted",
	"offline",
	"unavailable",
	"conflict",
	"malformed",
	"gone",
	"unauthenticated",
	"forbidden",
] as const)("settles a delayed launch while its lookup is outstanding (%s)", async (outcome) => {
	const { open, key, missing, id, settle } = await delayedReply();
	const reopened = await open();
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		await settle(outcome !== "rejected");
		switch (outcome) {
			case "offline":
				throw new Error("Unavailable");
			case "unavailable":
				throw new ApiError(503, "Unavailable");
			case "conflict":
				throw new ApiError(409, "Conflict", {
					code: "CREATE_REQUEST_CONFLICT",
				});
			case "malformed":
				return { invalid: true };
			case "gone":
				throw new ApiError(410, "Gone", { code: "CREATE_REQUEST_GONE" });
			case "unauthenticated":
				throw new ApiError(401, "Denied");
			case "forbidden":
				throw new ApiError(403, "Denied");
			default:
				throw missing;
		}
	});
	if (outcome === "unauthenticated" || outcome === "forbidden") {
		await expect(reopened.recover()).rejects.toMatchObject({
			status: outcome === "unauthenticated" ? 401 : 403,
		});
		return;
	}
	const receipts = await reopened.recover();
	if (outcome === "rejected") expect(receipts).toEqual(new Map());
	else if (outcome === "gone") {
		expect(receipts.get(key)).toEqual({ status: "gone" });
		expect((await (await open()).recover()).get(key)).toEqual({
			status: "gone",
		});
	} else
		expect(receipts.get(key)).toEqual({
			status: "quarantined",
			resourceId: id,
		});
});

it("keeps a late acknowledgement when the first lookup failed and the next row is still being checked", async () => {
	const { open, request, key, digest, id, settle } = await delayedReply();
	const sibling = await workOrderRowKey(request.seed, "B");
	const other = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
	const review = await open({ [sibling]: { requestSha256: digest } });
	vi.mocked(apiFetch)
		.mockRejectedValueOnce(new ApiError(503, "Unavailable"))
		.mockImplementationOnce(async () => {
			await settle(true);
			return { id: other, status: "RUNNING" };
		});
	const receipts = await review.recover();
	expect(receipts.get(key)).toEqual({ status: "quarantined", resourceId: id });
	expect(receipts.get(sibling)).toEqual({
		status: "accepted",
		resourceId: other,
	});
});

it.each([
	"server",
	"tab",
	"retry",
] as const)("keeps a newer %s seal with the same digest when the old review receives a late 409", async (source) => {
	const { open, key, tab, digest, request, missing, settle } =
		await delayedReply();
	if (source === "tab") {
		const snapshot = JSON.parse(String(tab.bytes));
		snapshot.rows[key].localAttemptId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		tab.bytes = JSON.stringify(snapshot);
	}
	const reopened = await open(
		source === "server" ? { [key]: { requestSha256: digest } } : {},
	);
	if (source === "retry") {
		vi.mocked(apiFetch).mockRejectedValueOnce(missing);
		expect((await reopened.recover()).get(key)?.status).toBe("pending");
		vi.mocked(apiFetch).mockRejectedValueOnce(new Error("Lost retry"));
		await expect(reopened.submit(request, "A", digest)).rejects.toThrow(
			"Lost retry",
		);
	}
	const snapshot = tab.bytes;
	await settle();
	expect(tab.bytes).toBe(snapshot);
	tab.bytes = null;
	const latest = await open();
	vi.mocked(apiFetch).mockRejectedValueOnce(missing);
	expect((await latest.recover()).get(key)).toEqual({
		status: "pending",
		requestSha256: digest,
	});
});

it.each([
	"RUNNING",
	"QUEUED",
	"ERROR",
	"missing",
	"wrong ID",
	"earlier rejection",
	"stale tab restored",
] as const)("follows the revised server job across a delayed rejection and further previews (%s)", async (mode) => {
	const { open, settle, key, tab, missing, id } = await delayedReply();
	const oldTab = tab.bytes;
	const revised = "f".repeat(64);
	const server = { [key]: { requestSha256: revised, resourceId: id } };
	if (mode === "earlier rejection") await settle();
	const first = await open(server);
	if (mode !== "earlier rejection") await settle();
	for (let index = 0; index < 2; index++) {
		if (index === 1 && mode === "stale tab restored") tab.bytes = oldTab;
		const active = index === 0 ? first : await open(server);
		const lookup = vi.fn(async (_url: unknown, _init?: RequestInit) => {
			if (mode === "missing") throw missing;
			return {
				id: mode === "wrong ID" ? "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2" : id,
				status: mode === "QUEUED" || mode === "ERROR" ? mode : "RUNNING",
			};
		});
		vi.mocked(apiFetch).mockImplementationOnce(lookup);
		const observed = (await active.recover()).get(key);
		expect(observed).toMatchObject({
			resourceId: id,
			status:
				mode === "missing" || mode === "wrong ID"
					? "quarantined"
					: mode === "QUEUED"
						? "unconfirmed"
						: mode === "ERROR"
							? "failed"
							: "accepted",
		});
		expect(lookup).toHaveBeenCalledOnce();
		const headers = new Headers(lookup.mock.calls[0]?.[1]?.headers);
		expect(headers.get("Idempotency-Key")).toBe(key);
		expect(headers.get(CREATE_REQUEST_DIGEST_HEADER)).toBe(revised);
		expect(JSON.parse(String(tab.bytes)).rows[key]).toEqual(server[key]);
	}
});

it("discards only the exact refused tab attempt after the form was disposed", async () => {
	const { tab, settle, key, missing } = await delayedReply();
	const original = JSON.parse(String(tab.bytes));
	tab.failure = "blocked";
	await settle();
	tab.failure = "none";
	for (const change of [
		"organization",
		"operator",
		"document",
		"seed",
		"row",
		"digest",
		"attempt",
		"repeated",
		"exact",
	]) {
		const batch = structuredClone(original);
		const lookupKey = change === "row" ? "a".repeat(64) : key;
		const row = batch.rows[key];
		if (change === "seed") batch.seed = "c".repeat(32);
		if (change === "digest") row.requestSha256 = "f".repeat(64);
		if (change === "attempt") row.localAttemptId = crypto.randomUUID();
		if (change === "repeated") row.repeated = true;
		tab.bytes = JSON.stringify({
			seed: batch.seed,
			rows: { [lookupKey]: row },
		});
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed: batch.seed, rows: {} });
		const review = await openWorkOrderBatch(
			change === "document" ? { ...input, document: "<other />" } : input,
			{
				...authority,
				scope: [
					change === "organization" ? "other" : "organization",
					change === "operator" ? "other" : "principal",
				],
			},
			tab,
		);
		if (change === "exact") {
			expect(await review.recover()).toEqual(new Map());
		} else {
			vi.mocked(apiFetch).mockRejectedValueOnce(missing);
			expect((await review.recover()).get(lookupKey), change).toEqual({
				status: "pending",
				requestSha256: row.requestSha256,
			});
		}
	}
});

it.each([
	"same",
	"revised",
	"repeated",
] as const)("checks a replayed job with the %s digest even if the original tab snapshot returns", async (mode) => {
	const { batch, request, digest, open, key, tab } = await rejectionFixture();
	const resourceId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";
	const requestSha256 = mode === "same" ? digest : "f".repeat(64);
	for (let i = 0; i < (mode === "repeated" ? 2 : 1); i++) {
		vi.mocked(apiFetch).mockRejectedValueOnce(new Error("Lost"));
		await expect(batch.submit(request, "A", digest)).rejects.toThrow("Lost");
	}
	const stale = tab.bytes;
	for (const status of ["QUEUED", "RUNNING"]) {
		tab.bytes = stale;
		const reopened = await open(
			status === "QUEUED" ? { [key]: { requestSha256, resourceId } } : {},
		);
		vi.mocked(apiFetch).mockResolvedValueOnce({
			id: resourceId,
			status,
			replayed: true,
		});
		expect((await reopened.recover()).get(key)).toMatchObject({
			resourceId,
			status: status === "QUEUED" ? "unconfirmed" : "accepted",
		});
		expect(
			new Headers(vi.mocked(apiFetch).mock.calls.at(-1)?.[1]?.headers).get(
				CREATE_REQUEST_DIGEST_HEADER,
			),
		).toBe(requestSha256);
		expect(JSON.parse(String(tab.bytes)).rows[key]).toEqual({
			requestSha256,
			resourceId,
		});
	}
});

it.each([
	"before",
	"after",
] as const)("restores the first attempt after unsent retry readback failure when the refusal arrives %s remount", async (timing) => {
	const { open, request, key, tab, digest, missing, settle } =
		await delayedReply();
	const original = JSON.parse(String(tab.bytes)).rows[key];
	const retry = await open();
	vi.mocked(apiFetch).mockRejectedValueOnce(missing);
	expect((await retry.recover()).get(key)?.status).toBe("pending");
	const calls = vi.mocked(apiFetch).mock.calls.length;
	tab.failure = "readback";
	await expect(retry.submit(request, "A", digest)).rejects.toMatchObject(
		storageFailure,
	);
	expect(apiFetch).toHaveBeenCalledTimes(calls);
	const failedWrite = tab.bytes;
	if (timing === "before") await settle();
	tab.failure = "none";
	const remount = () => {
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
		return openWorkOrderBatch(input, authority, tab);
	};
	if (timing === "after") {
		const current = await remount();
		vi.mocked(apiFetch).mockRejectedValueOnce(missing);
		expect((await current.recover()).get(key)?.status).toBe("pending");
		expect(JSON.parse(String(tab.bytes)).rows[key]).toEqual(original);
		await settle();
	}
	for (const stored of [tab.bytes, failedWrite]) {
		tab.bytes = stored;
		const fresh = await remount();
		expect(JSON.parse(String(tab.bytes)).rows).toEqual({});
		expect(await fresh.recover()).toEqual(new Map());
	}
	const fresh = await remount();
	vi.mocked(apiFetch).mockResolvedValueOnce({
		id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3",
		status: "RUNNING",
	});
	await expect(
		fresh.submit(request, "A", "f".repeat(64)),
	).resolves.toMatchObject({ status: "accepted" });
});

it.each([
	"local",
	"registered",
	"retry",
] as const)("persists delayed acceptance of a matching %s seal before a remount with failed registration", async (mode) => {
	const { open, request, key, tab, digest, id, missing, settle } =
		await delayedReply();
	const review = await open(
		mode === "registered" ? { [key]: { requestSha256: digest } } : {},
	);
	if (mode === "retry") {
		vi.mocked(apiFetch).mockRejectedValueOnce(missing);
		await review.recover();
		vi.mocked(apiFetch).mockRejectedValueOnce(new Error("Lost retry"));
		await expect(review.submit(request, "A", digest)).rejects.toThrow(
			"Lost retry",
		);
	}
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		await settle(true);
		throw new ApiError(503, "Unavailable");
	});
	expect((await review.recover()).get(key)).toEqual({
		status: "quarantined",
		resourceId: id,
	});
	expect(JSON.parse(String(tab.bytes)).rows[key]).toMatchObject({
		requestSha256: digest,
		resourceId: id,
	});
	const onKnownJobs = vi.fn();
	vi.mocked(apiFetch).mockRejectedValueOnce(new Error("Cannot register"));
	await expect(
		openWorkOrderBatch(input, { ...authority, onKnownJobs }, tab),
	).rejects.toThrow("Cannot register");
	expect(onKnownJobs).toHaveBeenLastCalledWith([id]);
});

it("propagates CREATE_SESSION_CHANGED without presenting an earlier principal's acknowledgement", async () => {
	const { open, settle } = await delayedReply();
	const review = await open();
	const changed = new ApiError(409, "Changed", {
		code: "CREATE_SESSION_CHANGED",
	});
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		await settle(true);
		throw changed;
	});
	await expect(review.recover()).rejects.toBe(changed);
});

it.each([
	["first then retry", [0, 1]],
	["retry then first", [1, 0]],
	["overlapping retries", [2, 0, 3, 1]],
	["reverse order", [3, 2, 1, 0]],
	["unanswered retry", [0, 2]],
	["unanswered first", [1, 2]],
] as const)("releases an issued digest only after every local launch was explicitly refused (%s)", async (mode, order) => {
	const { key, tab, digest, open, request, rejection, missing } =
		await rejectionFixture();
	const deferred: Array<() => Promise<void>> = [];
	const total = Math.max(...order) + 1;
	for (let index = 0; index < total; index++) {
		const review = await open();
		if (index) {
			vi.mocked(apiFetch).mockRejectedValueOnce(missing);
			expect((await review.recover()).get(key)).toEqual({
				status: "pending",
				requestSha256: digest,
			});
		}
		let decline!: (error: Error) => void;
		const pending = new Promise<never>((_, reject) => {
			decline = reject;
		});
		const submit = vi.fn(() => pending);
		vi.mocked(apiFetch).mockImplementationOnce(submit);
		const sent = review.submit(request, "A", digest).catch((error) => error);
		await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce(), {
			interval: 5,
		});
		deferred.push(async () => {
			decline(
				index % 2 === 0
					? rejection
					: new ApiError(409, "Pending", {
							code: "WORK_ORDER_RECEIPT_PENDING",
						}),
			);
			expect(await sent).toBeInstanceOf(Error);
		});
	}
	const stale = tab.bytes;
	for (const [index, attempt] of order.entries()) {
		await deferred[attempt]?.();
		if (index < total - 1)
			expect(JSON.parse(String(tab.bytes)).rows[key].requestSha256).toBe(
				digest,
			);
	}
	const outstanding = mode.startsWith("unanswered");
	if (!outstanding) expect(JSON.parse(String(tab.bytes)).rows).toEqual({});
	for (const saved of [tab.bytes, stale]) {
		tab.bytes = saved;
		const review = await open();
		if (outstanding) {
			vi.mocked(apiFetch).mockRejectedValueOnce(missing);
			expect((await review.recover()).get(key)).toEqual({
				status: "pending",
				requestSha256: digest,
			});
			await expect(
				review.submit(request, "A", "d".repeat(64)),
			).rejects.toMatchObject({
				details: { code: "WORK_ORDER_RECEIPT_PENDING" },
			});
		} else expect(await review.recover()).toEqual(new Map());
	}
	if (!outstanding) {
		const review = await open();
		vi.mocked(apiFetch).mockResolvedValueOnce({
			id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3",
			status: "RUNNING",
		});
		await expect(
			review.submit(request, "A", "d".repeat(64)),
		).resolves.toMatchObject({ status: "accepted" });
	}
});

it("cleans the durable tab record if storage is restored between a failed retry readback and first rejection", async () => {
	const { request, key, tab, digest, missing, settle } = await delayedReply();
	vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
	const retry = await openWorkOrderBatch(input, authority, tab);
	vi.mocked(apiFetch).mockRejectedValueOnce(missing);
	expect((await retry.recover()).get(key)?.status).toBe("pending");
	tab.failure = "readback";
	await expect(retry.submit(request, "A", digest)).rejects.toMatchObject(
		storageFailure,
	);
	tab.failure = "none";
	await settle();
	expect(JSON.parse(String(tab.bytes)).rows).toEqual({});
	vi.stubGlobal("document", document.implementation.createHTMLDocument());
	vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
	const reloaded = await openWorkOrderBatch(input, authority, tab);
	expect(await reloaded.recover()).toEqual(new Map());
});

it.each([
	"available",
	"blocked",
] as const)("settles rejections across three live form lifetimes when final cleanup storage is %s", async (storage) => {
	const { request, key, tab, digest, missing, settle, rejection } =
		await delayedReply();
	async function review(memory: WorkOrderMemory) {
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
		return openWorkOrderBatch(input, { ...authority, memory }, tab);
	}
	const retry = await review(new Map());
	vi.mocked(apiFetch).mockRejectedValueOnce(missing);
	await retry.recover();
	let refuse!: (reason: Error) => void;
	const send = vi.fn(
		() =>
			new Promise<never>((_, reject) => {
				refuse = reject;
			}),
	);
	vi.mocked(apiFetch).mockImplementationOnce(send);
	const posting = retry.submit(request, "A", digest).catch((error) => error);
	await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 5 });
	await settle();
	const memory: WorkOrderMemory = new Map();
	const unsubscribe = observeWorkOrderSettlements(memory, {
		refresh: vi.fn(),
		revoke: vi.fn(),
	});
	try {
		const waiting = await review(memory);
		vi.mocked(apiFetch).mockRejectedValueOnce(missing);
		expect((await waiting.recover()).get(key)?.status).toBe("pending");
		if (storage === "blocked") tab.failure = "blocked";
		refuse(rejection);
		expect(await posting).toBeInstanceOf(Error);
		tab.failure = "none";
		const clean = await review(memory);
		expect(await clean.recover()).toEqual(new Map());
		expect(JSON.parse(String(tab.bytes)).rows).toEqual({});
	} finally {
		unsubscribe();
	}
});

it.each([
	"before registration",
	"after registration",
] as const)("preserves an observed pending receipt when tab storage is cleared immediately after reading it %s", async (phase) => {
	const { request, tab, batch, digest, missing, key } =
		await rejectionFixture();
	vi.mocked(apiFetch).mockRejectedValueOnce(new Error("No acknowledgement"));
	await expect(batch.submit(request, "A", digest)).rejects.toThrow(
		"No acknowledgement",
	);
	const saved = tab.bytes;
	if (phase === "after registration")
		tab.bytes = JSON.stringify({ seed: request.seed, rows: {} });
	let clear = true;
	const storage = {
		getItem() {
			const bytes = tab.bytes;
			if (clear && bytes === saved) {
				clear = false;
				queueMicrotask(() => {
					tab.bytes = null;
				});
			}
			return bytes;
		},
		setItem: tab.setItem,
	};
	const session = { ...authority, memory: new Map() as WorkOrderMemory };
	vi.mocked(apiFetch).mockImplementationOnce(async () => {
		if (phase === "after registration") tab.bytes = saved;
		return { seed: request.seed, rows: {} };
	});
	const opening = openWorkOrderBatch(input, session, storage);
	if (phase === "before registration")
		await expect(opening).rejects.toMatchObject(storageFailure);
	else
		await expect((await opening).recover()).rejects.toMatchObject(
			storageFailure,
		);
	expect(clear).toBe(false);
	vi.mocked(apiFetch)
		.mockReset()
		.mockResolvedValueOnce({ seed: request.seed, rows: {} })
		.mockRejectedValueOnce(missing);
	const next = await openWorkOrderBatch(input, session, storage);
	expect((await next.recover()).get(key)).toEqual({
		status: "pending",
		requestSha256: digest,
	});
	await expect(next.submit(request, "A", "c".repeat(64))).rejects.toMatchObject(
		{ details: { code: "WORK_ORDER_RECEIPT_PENDING" } },
	);
	expect(apiFetch).toHaveBeenCalledTimes(2);
});

it.each([
	"tab",
	"server",
	"wrong digest",
	"wrong row",
	"wrong seed",
	"wrong principal",
	"absent",
] as const)("exposes an early acceptance with blocked reads only on exact corroboration (%s)", async (mode) => {
	const { request, key, tab, digest, id, settle } = await delayedReply();
	const memory: WorkOrderMemory = new Map();
	const onKnownJobs = vi.fn();
	const unsubscribe = observeWorkOrderSettlements(memory, {
		refresh: vi.fn(),
		revoke: vi.fn(),
	});
	try {
		tab.failure = "blocked";
		await settle(true);
		tab.failure = "none";
		const prior = JSON.parse(String(tab.bytes));
		if (mode === "wrong digest") prior.rows[key].requestSha256 = "e".repeat(64);
		if (mode === "wrong row")
			prior.rows = { ["b".repeat(64)]: prior.rows[key] };
		if (mode === "wrong seed") prior.seed = "d".repeat(32);
		if (mode === "server" || mode === "absent") prior.rows = {};
		tab.bytes = JSON.stringify(prior);
		const session = {
			...authority,
			memory,
			onKnownJobs,
			scope:
				mode === "wrong principal"
					? ["organization", "another"]
					: authority.scope,
		};
		if (mode === "server" || mode === "absent") {
			vi.mocked(apiFetch).mockResolvedValueOnce({
				seed: request.seed,
				rows: mode === "server" ? { [key]: { requestSha256: digest } } : {},
			});
			const active = await openWorkOrderBatch(input, session, tab);
			vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError(503, "Offline"));
			expect((await active.recover()).get(key)).toEqual(
				mode === "server"
					? { status: "quarantined", resourceId: id }
					: { status: "quarantined" },
			);
		} else {
			vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError(503, "Offline"));
			await expect(
				openWorkOrderBatch(input, session, tab),
			).rejects.toMatchObject({ status: 503 });
		}
		if (mode === "tab" || mode === "server")
			expect(onKnownJobs).toHaveBeenLastCalledWith([id]);
		else expect(onKnownJobs).not.toHaveBeenCalledWith([id]);
	} finally {
		unsubscribe();
	}
});

it.each([
	"cleared",
	"blocked",
] as const)("carries the pending original across a retry refusal with a %s tab before fresh preview", async (mode) => {
	const { key, tab, digest, request, missing, rejection, settle } =
		await delayedReply();
	let active = true;
	vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
	const retry = await openWorkOrderBatch(
		input,
		{
			...authority,
			beforeSend() {
				if (!active) throw new Error("Review closed");
			},
		},
		tab,
	);
	vi.mocked(apiFetch).mockRejectedValueOnce(missing);
	await retry.recover();
	let refuse!: (error: Error) => void;
	const send = vi.fn(
		() =>
			new Promise<never>((_, reject) => {
				refuse = reject;
			}),
	);
	vi.mocked(apiFetch).mockImplementationOnce(send);
	const posting = retry.submit(request, "A", digest).catch((error) => error);
	await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 5 });
	active = false;
	const memory: WorkOrderMemory = new Map();
	const unsubscribe = observeWorkOrderSettlements(memory, {
		refresh: vi.fn(),
		revoke: vi.fn(),
	});
	try {
		if (mode === "blocked") tab.failure = "blocked";
		refuse(rejection);
		expect(await posting).toBeInstanceOf(Error);
		tab.failure = "none";
		tab.bytes = null;
		vi.mocked(apiFetch)
			.mockResolvedValueOnce({ seed: request.seed, rows: {} })
			.mockRejectedValueOnce(missing);
		const fresh = await openWorkOrderBatch(
			input,
			{ ...authority, memory },
			tab,
		);
		expect((await fresh.recover()).get(key)).toEqual({
			status: "pending",
			requestSha256: digest,
		});
		await expect(
			fresh.submit(request, "A", "c".repeat(64)),
		).rejects.toMatchObject({
			details: { code: "WORK_ORDER_RECEIPT_PENDING" },
		});
		await settle();
		expect(JSON.parse(String(tab.bytes)).rows).toEqual({});
	} finally {
		unsubscribe();
	}
});

it("retains denial across mounts until each principal, document and seed registers again", async () => {
	const seed = "b".repeat(32);
	const key = await workOrderRowKey(seed, "A");
	const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	const subject = JSON.stringify(authority.scope);
	const dropped = new ApiError(403, "Denied");
	const other = [...authority.scope, "else"];
	const session = (scope = authority.scope) => ({
		...authority,
		scope,
		memory: new Map() as WorkOrderMemory,
	});
	async function tryOpen(
		scope = authority.scope,
		document = input.document,
		batch = seed,
		register = false,
	) {
		let data = JSON.stringify({
			seed: batch,
			rows: { [key]: { requestSha256: "a".repeat(64), resourceId: id } },
		});
		const onKnownJobs = vi.fn();
		const store = {
			getItem: () => data,
			setItem: (_: string, bytes: string) => {
				data = bytes;
			},
		};
		if (register)
			vi.mocked(apiFetch).mockResolvedValueOnce({ seed: batch, rows: {} });
		else
			vi.mocked(apiFetch).mockRejectedValueOnce(
				new ApiError(503, "Unavailable"),
			);
		const pending = openWorkOrderBatch(
			{ ...input, document },
			{ ...session(scope), onKnownJobs },
			store,
		);
		if (register) await pending;
		else await expect(pending).rejects.toMatchObject({ status: 503 });
		return onKnownJobs.mock.calls.some(([ids]) => ids.includes(id));
	}
	reportWorkOrderRevocation(subject, dropped);
	expect(await tryOpen()).toBe(false);
	expect(await tryOpen(other)).toBe(true);
	expect(await tryOpen(authority.scope, "<different/>", seed, true)).toBe(true);
	expect(await tryOpen()).toBe(false);
	expect(await tryOpen(authority.scope, input.document, seed, true)).toBe(true);
	expect(await tryOpen()).toBe(true);
	expect(await tryOpen(authority.scope, input.document, "c".repeat(32))).toBe(
		false,
	);
	reportWorkOrderRevocation(JSON.stringify(other), dropped);
	expect(await tryOpen()).toBe(true);
	reportWorkOrderRevocation(subject, new ApiError(401, "Expired"));
	expect(await tryOpen()).toBe(false);
});

it.each([
	"shorter tab",
	"shorter held",
	"divergent",
] as const)("keeps all unresolved attempts after a third refusal and %s history", async (mode) => {
	const { request, key, tab, digest, missing, rejection } =
		await rejectionFixture();
	const snapshots: string[] = [];
	const replies: Array<(error: Error) => Promise<void>> = [];
	let active = 0;
	for (let i = 0; i < 3; i++) {
		active = i;
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
		const review = await openWorkOrderBatch(
			input,
			{
				...authority,
				beforeSend() {
					if (active !== i) throw new Error("Review closed");
				},
			},
			tab,
		);
		if (i) {
			vi.mocked(apiFetch).mockRejectedValueOnce(missing);
			await review.recover();
		}
		let finish!: (error: Error) => void;
		const send = vi.fn(
			() =>
				new Promise<never>((_, reject) => {
					finish = reject;
				}),
		);
		vi.mocked(apiFetch).mockImplementationOnce(send);
		const result = review.submit(request, "A", digest).catch((error) => error);
		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), {
			interval: 5,
		});
		snapshots.push(String(tab.bytes));
		replies.push(async (error) => {
			finish(error);
			expect(await result).toBeInstanceOf(Error);
		});
	}
	active = -1;
	const memory: WorkOrderMemory = new Map();
	const unsubscribe = observeWorkOrderSettlements(memory, {
		refresh: vi.fn(),
		revoke: vi.fn(),
	});
	const reopen = async () => {
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
		return openWorkOrderBatch(input, { ...authority, memory }, tab);
	};
	try {
		if (mode === "shorter held") tab.bytes = String(snapshots[0]);
		await replies[2]?.(rejection);
		const snapshot = JSON.parse(
			String(snapshots[mode === "shorter held" ? 1 : 0]),
		);
		if (mode === "divergent")
			snapshot.rows[key].localAttemptId = crypto.randomUUID();
		tab.bytes = JSON.stringify(snapshot);
		await reopen();
		await replies[0]?.(rejection);
		vi.mocked(apiFetch).mockReset();
		const pending = await reopen();
		vi.mocked(apiFetch).mockRejectedValueOnce(missing);
		expect((await pending.recover()).get(key)).toEqual({
			status: "pending",
			requestSha256: digest,
		});
		await expect(
			pending.submit(request, "A", "c".repeat(64)),
		).rejects.toMatchObject({
			details: { code: "WORK_ORDER_RECEIPT_PENDING" },
		});
		await replies[1]?.(rejection);
		if (mode === "divergent") {
			const last = await reopen();
			vi.mocked(apiFetch).mockRejectedValueOnce(missing);
			expect((await last.recover()).get(key)?.status).toBe("pending");
			expect(JSON.parse(String(tab.bytes)).rows[key]).toEqual({
				requestSha256: digest,
				repeated: true,
			});
		} else expect(await (await reopen()).recover()).toEqual(new Map());
	} finally {
		unsubscribe();
	}
});

it.each([
	"acknowledged",
	"restored pending",
	"restored job",
] as const)("stops a stale sibling submission on %s evidence missing from the review", async (mode) => {
	const { tab, request, key, digest, id, settle } = await delayedReply();
	const snapshot = JSON.parse(String(tab.bytes));
	tab.bytes = null;
	const memory: WorkOrderMemory = new Map();
	const unsubscribe = observeWorkOrderSettlements(memory, {
		refresh: vi.fn(),
		revoke: vi.fn(),
	});
	try {
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
		const review = await openWorkOrderBatch(
			input,
			{ ...authority, memory },
			tab,
		);
		const entries = await review.recover();
		expect(entries.size).toBe(0);
		if (mode === "restored job") snapshot.rows[key].resourceId = id;
		tab.bytes = JSON.stringify(snapshot);
		if (mode === "acknowledged") await settle(true);
		vi.mocked(apiFetch).mockClear();
		await expect(review.submit(request, "B", digest)).rejects.toMatchObject({
			details: { code: "WORK_ORDER_RECEIPT_PENDING" },
		});
		expect(apiFetch).not.toHaveBeenCalled();
		expect(review.reconcile(entries).get(key)).toEqual({
			status: "quarantined",
			...(mode !== "restored pending" && { resourceId: id }),
		});
		if (mode !== "acknowledged") await settle(true);
		expect(review.reconcile(entries).get(key)).toEqual({
			status: "quarantined",
			resourceId: id,
		});
		vi.mocked(apiFetch).mockResolvedValueOnce({ id, status: "RUNNING" });
		const verified = await review.recover();
		expect(review.reconcile(verified).get(key)).toEqual({
			status: "accepted",
			resourceId: id,
		});
		vi.mocked(apiFetch).mockResolvedValueOnce({
			id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
			status: "RUNNING",
		});
		await expect(review.submit(request, "B", digest)).resolves.toMatchObject({
			status: "accepted",
		});
	} finally {
		unsubscribe();
	}
});

it("exempts the first POST only while in flight and only in the review that sent it", async () => {
	const { batch, open, request, key, digest } = await rejectionFixture();
	let fail!: (error: Error) => void;
	const send = vi.fn(
		() =>
			new Promise<never>((_, reject) => {
				fail = reject;
			}),
	);
	vi.mocked(apiFetch).mockImplementationOnce(send);
	const posting = batch.submit(request, "A", digest).catch((error) => error);
	await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { interval: 5 });
	const observer = await open();
	const receipts = new Map();
	expect(observer.reconcile(receipts).get(key)).toEqual({
		status: "quarantined",
	});
	expect(batch.reconcile(receipts).has(key)).toBe(false);
	const unknown = new Error("Lost response");
	fail(unknown);
	expect(await posting).toBe(unknown);
	expect(batch.reconcile(receipts).get(key)).toEqual({ status: "quarantined" });
});

it.each([
	"new job",
	"conflicting job",
] as const)("retains every restored sibling while stopping a submission with a %s", async (mode) => {
	const { batch, request, key, tab, digest } = await rejectionFixture();
	const id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
	const other = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
	const sibling = await workOrderRowKey(request.seed, "B");
	if (mode === "conflicting job") {
		vi.mocked(apiFetch).mockResolvedValueOnce({ id, status: "RUNNING" });
		await batch.submit(request, "A", digest);
	}
	tab.bytes = JSON.stringify({
		seed: request.seed,
		rows: {
			[key]: {
				requestSha256: digest,
				resourceId: mode === "new job" ? id : other,
			},
			[sibling]: { requestSha256: digest, localAttemptId: crypto.randomUUID() },
		},
	});
	vi.mocked(apiFetch).mockClear();
	const receipt = await batch.submit(request, "A", digest);
	expect(receipt).toEqual({ status: "quarantined", resourceId: id });
	tab.failure = "blocked";
	const result = batch.reconcile(new Map([[key, receipt]]));
	expect(result.get(key)).toEqual(receipt);
	expect(result.get(sibling)).toEqual({ status: "quarantined" });
	expect(apiFetch).not.toHaveBeenCalled();
});

it.each([
	"original",
	"revised",
	"no proof",
] as const)("holds a different plan's acceptance through refusal and a failed registration with %s tab evidence", async (mode) => {
	const { tab, request, key, id, digest, settle, rejection } =
		await delayedReply();
	const original = tab.bytes;
	tab.bytes = null;
	const memory: WorkOrderMemory = new Map();
	const unsubscribe = observeWorkOrderSettlements(memory, {
		refresh: vi.fn(),
		revoke: vi.fn(),
	});
	try {
		vi.mocked(apiFetch).mockResolvedValueOnce({ seed: request.seed, rows: {} });
		const review = await openWorkOrderBatch(
			input,
			{ ...authority, memory },
			tab,
		);
		const entries = await review.recover();
		let revised: string | null = null;
		vi.mocked(apiFetch).mockImplementationOnce(async () => {
			revised = tab.bytes;
			await settle(true);
			throw rejection;
		});
		await expect(review.submit(request, "A", "f".repeat(64))).rejects.toBe(
			rejection,
		);
		expect(review.reconcile(entries).get(key)).toEqual({
			status: "quarantined",
		});
		vi.mocked(apiFetch).mockClear();
		await expect(review.submit(request, "B", digest)).rejects.toMatchObject({
			details: { code: "WORK_ORDER_RECEIPT_PENDING" },
		});
		expect(apiFetch).not.toHaveBeenCalled();
		tab.bytes =
			mode === "original" ? original : mode === "revised" ? revised : null;
		const onKnownJobs = vi.fn();
		vi.mocked(apiFetch).mockRejectedValueOnce(new ApiError(503, "Offline"));
		await expect(
			openWorkOrderBatch(input, { ...authority, memory, onKnownJobs }, tab),
		).rejects.toMatchObject({ status: 503 });
		expect(onKnownJobs).toHaveBeenLastCalledWith(
			mode === "original" ? [id] : [],
		);
		expect(apiFetch).toHaveBeenCalledOnce();
	} finally {
		unsubscribe();
	}
});
