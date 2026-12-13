import { webcrypto } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { apiFetch } from "@/lib/api";
import { openWorkOrderBatch } from "./batch-receipts";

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
