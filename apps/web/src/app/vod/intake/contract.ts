import type {
	WorkOrderEstimate,
	WorkOrderFormat,
	WorkOrderMapping,
	WorkOrderPricing,
} from "@bitovp/core/work-order";

export const WORK_ORDER_ENDPOINT = "/api/work-orders";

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
