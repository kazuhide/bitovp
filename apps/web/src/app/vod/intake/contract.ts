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
	| { status: "gone" | "quarantined" | "stale" };

export type WorkOrderReviewedBatch = {
	request: WorkOrderPreviewRequest;
	result: WorkOrderPreview;
	rowDigests: ReadonlyMap<string, string>;
};

export function workOrderCanQueue(
	launchDigest: string | undefined,
	receipt: WorkOrderReceipt | undefined,
) {
	return (
		launchDigest !== undefined &&
		(!receipt ||
			(receipt.status === "pending" && receipt.requestSha256 === launchDigest))
	);
}
