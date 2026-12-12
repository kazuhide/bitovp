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
