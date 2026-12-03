import { hashEditingEvidence, VodClipProviderError } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import { createVodClippingSweep, type VodClipProvider } from "./vod-clipping";

const readCapture = vi.hoisted(() => vi.fn());
vi.mock("@bitovp/db", () => ({ resolveVodClipCapturedInput: readCapture }));

const id = (number: number) =>
	`17000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const now = new Date("2026-12-03T01:00:00Z");
const origin = "https://capture.example.test:7443";
const receiptId = id(5);
const exactPath = `/api/encoding-input-captures/${receiptId}/content`;
const proof = {
	organizationId: id(1),
	jobId: id(6),
	encodingId: id(7),
	expiresAt: now.getTime() / 1000 + 60,
	storage: {
		credentialId: id(8),
		bucket: "source",
		key: "mutable-match.mp4",
		size: 5,
		expect: { versionId: "v1" },
	},
};
const source = {
	id: id(9),
	receiptId,
	gatewayOrigin: origin,
	proofHash: hashEditingEvidence(proof),
};

function fixture(
	override: Record<string, unknown> = {},
	state = "QUEUED",
	target = { host: "capture.example.test", port: 7443 },
) {
	const destination = {
		id: "private-output",
		kind: "S3",
		prefix: "clips",
		bucket: "destination",
		credentialId: id(10),
	};
	const task = {
		id: id(2),
		organizationId: id(1),
		contentId: id(3),
		contentRevisionId: id(4),
		kind: "ANALYSIS",
		state,
		providerId: id(11),
		providerEncodingId: id(12),
		binding: {
			accountId: id(13),
			scopeVersion: id(14),
			contentRevisionId: id(4),
			source: { ...source, ...override },
			destination,
		},
	};
	const created = {
		analysisId: task.providerId,
		encodingId: task.providerEncodingId,
		origin: "STANDALONE",
		status: "CREATED",
		inputId: source.id,
		inputPath: exactPath,
	};
	const provider = {
		readHttpsInputTarget: vi.fn(async () => target),
		readBucket: vi.fn(async (kind: string) =>
			kind === "outputs" ? destination.bucket : "source",
		),
		analysis: vi.fn(async () => created),
		createAnalysis: vi.fn(async (_body: unknown) => created),
		startAnalysis: vi.fn(async () => ({ ...created, status: "QUEUED" })),
	};
	const updateMany = vi.fn(async (_args: { data: { state?: string } }) => ({
		count: 1,
	}));
	const browserFor = vi.fn(async () => ({
		headObject: async () => ({ size: 5, etag: "matching" }),
	}));
	const run = createVodClippingSweep({
		prisma: {
			vodClipOperation: { findMany: async () => [task], updateMany },
		} as never,
		providerFor: async () => provider as unknown as VodClipProvider,
		browserFor: browserFor as never,
		organizationId: task.organizationId,
		captureGatewayOrigin: origin,
		now: () => now,
	} as Parameters<typeof createVodClippingSweep>[0]);
	readCapture
		.mockReset()
		.mockResolvedValue({ receiptId, providerInputId: source.id, proof });
	return { run, task, provider, updateMany, browserFor };
}

it("passes only the immutable capture's Input and private path to the Analysis API", async () => {
	const f = fixture();
	await f.run();
	expect(readCapture).toHaveBeenCalledWith(
		expect.objectContaining({
			organizationId: id(1),
			contentId: id(3),
			contentRevisionId: id(4),
			accountId: id(13),
			scopeVersion: id(14),
		}),
	);
	expect(f.provider.readHttpsInputTarget).toHaveBeenCalledWith(source.id);
	expect(f.provider.createAnalysis).toHaveBeenCalledWith(
		expect.objectContaining({
			input: { inputId: source.id, inputPath: exactPath },
			renderSource: expect.objectContaining({
				acl: [{ permission: "PRIVATE" }],
			}),
		}),
	);
	expect(f.browserFor).not.toHaveBeenCalled();
});

it("does not dispatch a bucket-relative legacy source even when its current HEAD matches", async () => {
	const f = fixture();
	f.task.binding.source = {
		id: "raw-input",
		kind: "S3",
		credentialId: id(8),
		bucket: "source",
		key: proof.storage.key,
		identity: { size: 5, etag: "matching" },
	} as never;
	await f.run();
	expect(f.provider.createAnalysis).not.toHaveBeenCalled();
});

it.each([
	["wrong gateway", "QUEUED", { host: "other.example.test", port: 7443 }],
	[
		"wrong HTTPS port",
		"START_PENDING",
		{ host: "capture.example.test", port: 443 },
	],
])("rejects the %s before dispatch", async (_name, state, target) => {
	const f = fixture({}, state, target);
	await f.run();
	expect(f.provider.createAnalysis).not.toHaveBeenCalled();
	expect(f.provider.startAnalysis).not.toHaveBeenCalled();
});

it("does not start after the capture lifetime expires", async () => {
	const expired = { ...proof, expiresAt: now.getTime() / 1000 };
	const f = fixture(
		{ proofHash: hashEditingEvidence(expired) },
		"START_PENDING",
	);
	readCapture.mockResolvedValue({
		receiptId,
		providerInputId: source.id,
		proof: expired,
	});
	await f.run();
	expect(f.provider.startAnalysis).not.toHaveBeenCalled();
});

it.each([
	[
		"definitive validation 422",
		new VodClipProviderError(422),
		["CREATING", "FAILED"],
	],
	["ambiguous server error", new VodClipProviderError(503), ["CREATING"]],
	["transport error", new Error("connection closed"), ["CREATING"]],
])("journals the correct state after %s from the Analysis create POST", async (_label, error, states) => {
	const f = fixture();
	f.provider.createAnalysis.mockRejectedValueOnce(error);
	await f.run();
	expect(f.provider.createAnalysis).toHaveBeenCalledTimes(1);
	expect(
		f.updateMany.mock.calls.flatMap(([{ data }]) => data.state ?? []),
	).toEqual(states);
});

it("does not treat a 422 from an input validation read as a create rejection", async () => {
	const f = fixture();
	f.provider.readHttpsInputTarget.mockRejectedValueOnce(
		new VodClipProviderError(422),
	);
	await f.run();
	expect(f.provider.createAnalysis).not.toHaveBeenCalled();
	expect(
		f.updateMany.mock.calls.flatMap(([{ data }]) => data.state ?? []),
	).toEqual([]);
});
