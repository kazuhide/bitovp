import type {
	WorkOrderEstimate,
	WorkOrderFormat,
	WorkOrderMapping,
	WorkOrderPricing,
} from "@bitovp/core/work-order";

export const WORK_ORDER_ENDPOINT = "/api/work-orders";
export const WORK_ORDER_PREVIEW_CHANGED = "WORK_ORDER_PREVIEW_CHANGED";
export const WORK_ORDER_RECEIPT_PENDING = "WORK_ORDER_RECEIPT_PENDING";
export const WORK_ORDER_RECEIPT_STORAGE = "WORK_ORDER_RECEIPT_STORAGE";

export type WorkOrderPreviewRequest = {
	format: WorkOrderFormat;
	document: string;
	mapping?: WorkOrderMapping;
	defaultTemplateId?: string;
	seed: string;
	aisaSelection: "OFF" | "FLAGGED" | "ALL";
	pricing: WorkOrderPricing;
};

export type WorkOrderPreviewRow = {
	id: string;
	name: string;
	template: string;
	priority: number | null;
	aisa: boolean;
	regions: string[];
	outputPrefix?: string;
	destinations?: string[];
	operationCount?: number;
	estimate?: WorkOrderEstimate;
	durationSeconds?: number;
	inputCodec?: string;
	inputBitrateMbps?: number;
	errors: string[];
	warnings: string[];
	launchDigest?: string;
};

export type AisaScenario = {
	inputMinutes: number | null;
	contractAddend: number | null;
	costUsd: number | null;
};

export type WorkOrderPreview = {
	rows: WorkOrderPreviewRow[];
	regionAllowlistActive: boolean;
	monthlyAisa: { all: AisaScenario; flagged: AisaScenario };
	bundles: { orderIds: string[]; savedBaseMilliMinutes: number | null }[];
};

export type WorkOrderReceipt =
	| { status: "accepted"; resourceId: string }
	| { status: "unconfirmed"; resourceId: string; jobStatus: "QUEUED" }
	| {
			status: "failed";
			resourceId: string;
			jobStatus: "DRAFT" | "ERROR" | "QC_FAILED" | "CANCELED";
	  }
	| { status: "pending"; requestSha256: string }
	| { status: "quarantined"; resourceId?: string }
	| { status: "gone" | "stale" };

export type WorkOrderReviewedBatch = {
	request: WorkOrderPreviewRequest;
	result: WorkOrderPreview;
	rowDigests: ReadonlyMap<string, string>;
};

/** A sealed retry can only resolve its own row. Inconclusive lookups
 * block every dispatch until the next successful recovery. */
export function workOrderQueueMode(
	receipts: ReadonlyMap<string, WorkOrderReceipt>,
) {
	let pending = false;
	for (const receipt of receipts.values()) {
		if (receipt.status === "unconfirmed" || receipt.status === "quarantined")
			return "blocked";
		if (receipt.status === "pending") pending = true;
	}
	return pending ? "retry" : "open";
}

export function workOrderCanQueue(
	launchDigest: string | undefined,
	receipt: WorkOrderReceipt | undefined,
	mode: ReturnType<typeof workOrderQueueMode>,
) {
	if (!launchDigest || mode === "blocked") return false;
	if (receipt?.status === "pending")
		return receipt.requestSha256 === launchDigest;
	return !receipt && mode === "open";
}
