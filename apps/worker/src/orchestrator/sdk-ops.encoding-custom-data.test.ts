import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type CompiledOperation,
	compileLiveChannel,
	compilePlan,
	encodingPlanSchema,
	liveChannelPlanSchema,
	verificationKeyLabel,
} from "@bitovp/core";
import { afterEach, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { createBitmovinSdkOps } from "./sdk-ops";

afterEach(() => vi.unstubAllGlobals());

const customData = {
	demo: "InterBEE",
	reviewed: false,
	priority: 0,
	playlist: { tags: ["sd", null], locale: "ja" },
};

function compiledCreate(workflow: "vod" | "live"): CompiledOperation {
	const fixture =
		workflow === "vod"
			? "plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json"
			: "live/__fixtures__/live-rtmp-simple.plan.json";
	const raw = JSON.parse(
		readFileSync(
			join(__dirname, "../../../../packages/core/src", fixture),
			"utf8",
		),
	);
	raw.bitmovin.customData = customData;
	const operations =
		workflow === "vod"
			? compilePlan(encodingPlanSchema.parse(raw))
			: compileLiveChannel(liveChannelPlanSchema.parse(raw));
	const create = operations.find(
		(operation) => operation.kind === "CREATE_ENCODING",
	);
	if (!create) throw new Error("Missing compiled encoding creation");
	return create;
}

it.each([
	"vod",
	"live",
] as const)("POSTs %s custom metadata alongside the ownership stamp", async (workflow) => {
	const operation = compiledCreate(workflow);
	const fetch = vi.fn(async (url: string, init: RequestInit) => {
		expect(new URL(url).pathname).toBe("/v1/encoding/encodings");
		expect(init.method).toBe("POST");
		expect(JSON.parse(String(init.body))).toMatchObject({
			customData: {
				...customData,
				bitovp: { job: "synthetic-job", step: operation.step },
			},
		});
		return Response.json({ data: { result: { id: "synthetic-encoding" } } });
	});
	vi.stubGlobal("fetch", fetch);
	const result = await executeStep(operation, {
		sdk: createBitmovinSdkOps(
			{
				apiKey: "synthetic-only",
				stamp: { jobId: "synthetic-job", currentStep: () => operation.step },
			},
			async () => {},
		),
		ids: new Map(),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: vi.fn() },
	});
	expect(fetch).toHaveBeenCalledOnce();
	expect(result.resourceId).toBe("synthetic-encoding");
});

it("rejects caller-supplied ownership metadata before SDK transport", async () => {
	const operation = compiledCreate("vod");
	operation.payload.customData = { ...customData, bitovp: { job: "wrong" } };
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	await expect(
		executeStep(operation, {
			sdk: createBitmovinSdkOps({ apiKey: "synthetic-only" }, async () => {}),
			ids: new Map(),
			resolveCredential: vi.fn(),
			poll: { intervalMs: 1, timeoutMs: 50, sleep: vi.fn() },
		}),
	).rejects.toThrow();
	expect(fetch).not.toHaveBeenCalled();
});

it("preserves the verification marker and explicit metadata in one POST", async () => {
	const verification = {
		key: "verify:run-1:scenario-1:VOD_JOB",
		requestSha256: "a".repeat(64),
	};
	const operation = compiledCreate("vod");
	operation.payload.labels = [verificationKeyLabel(verification.key)];
	const persist = vi.fn(async () => "PERSISTED" as const);
	const transport = vi.fn(async (url: string, init: RequestInit) => {
		expect(new URL(url).pathname).toBe("/v1/encoding/encodings");
		expect(init.method).toBe("POST");
		expect(JSON.parse(String(init.body)).customData).toEqual({
			...customData,
			bitovp: { job: "verification-job", step: operation.step, verification },
		});
		return Response.json({ data: { result: { id: "verified" } } });
	});
	vi.stubGlobal("fetch", transport);
	await executeStep(operation, {
		sdk: createBitmovinSdkOps(
			{
				apiKey: "synthetic-only",
				stamp: {
					jobId: "verification-job",
					currentStep: () => operation.step,
					verification,
					onEncodingCreated: persist,
				},
			},
			async () => {},
		),
		ids: new Map(),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 50, sleep: vi.fn() },
	});
	expect(transport).toHaveBeenCalledOnce();
	expect(persist).toHaveBeenCalledExactlyOnceWith("verified", "created");
});
