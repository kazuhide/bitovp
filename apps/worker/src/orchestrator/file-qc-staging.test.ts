import {
	compileFileQcStagingOperations,
	type EncodingPlanInput,
	expectedFileQcStagingOperations,
	type FileQcStagingTarget,
	initStepLog,
	type StepLogEntry,
} from "@bitovp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeStep } from "./executor";
import { verifyFileQcStagingStepLog } from "./file-qc-staging";
import { createBitmovinSdkOps } from "./sdk-ops";

vi.mock("@bitovp/core", async (original) => {
	const core = await original<typeof import("@bitovp/core")>();
	return {
		...core,
		expectedFileQcStagingOperations: vi.fn(
			core.expectedFileQcStagingOperations,
		),
	};
});

const sourceCredential = "00000000-0000-4000-8000-000000000001";
const deliveryCredential = "00000000-0000-4000-8000-000000000002";
const stage: FileQcStagingTarget = {
	credentialId: "00000000-0000-4000-8000-000000000003",
	bucket: "private-staging",
	objectKey: "org/run/encoding.mp4",
};
const requested: EncodingPlanInput = {
	planVersion: 1,
	name: "Single file",
	bitmovin: {},
	inputs: [
		{
			key: "input",
			kind: "S3",
			bucket: "source-bucket",
			credentialId: sourceCredential,
		},
	],
	outputs: [
		{
			key: "delivery",
			kind: "S3",
			bucket: "delivery-bucket",
			credentialId: deliveryCredential,
		},
	],
	ingest: [
		{
			key: "video",
			inputKey: "input",
			inputPath: "incoming/source.mp4",
			selectionMode: "VIDEO_RELATIVE",
		},
		{
			key: "audio",
			inputKey: "input",
			inputPath: "incoming/source.mp4",
			selectionMode: "AUDIO_RELATIVE",
		},
	],
	renditions: [
		{
			key: "video",
			ingestKey: "video",
			codec: "H264",
			height: 720,
			bitrate: 2_000_000,
		},
		{
			key: "audio",
			ingestKey: "audio",
			codec: "AAC",
			bitrate: 128_000,
			rate: 48_000,
		},
	],
	muxings: [
		{
			key: "download",
			kind: "MP4",
			streamKey: "video",
			additionalStreamKeys: ["audio"],
			filename: "deliverable.mp4",
			destination: {
				outputKey: "delivery",
				path: "/delivery/files/",
				acl: "PRIVATE",
			},
		},
	],
	generation: { timing: "POST_ENCODING" },
	qc: { vmaf: false, fileQc: { onFail: "BLOCK_PUBLISH" } },
};

function persistedOperations(): StepLogEntry[] {
	return JSON.parse(
		JSON.stringify(
			initStepLog(compileFileQcStagingOperations(requested, stage)),
		),
	);
}

async function configureEncoder(stored: unknown) {
	const entries = verifyFileQcStagingStepLog(requested, stage, stored);
	const sdk = createBitmovinSdkOps(
		{ apiKey: "synthetic-only" },
		async () => {},
	);
	const ctx = {
		sdk,
		ids: new Map<string, string>(),
		resolveCredential: async (id: string) => {
			expect([sourceCredential, stage.credentialId]).toContain(id);
			return {
				provider: "AWS_S3",
				config: {},
				secret: {
					accessKeyId:
						id === stage.credentialId ? "staging-access" : "source-access",
					secretAccessKey:
						id === stage.credentialId ? "staging-secret" : "source-secret",
				},
			};
		},
		poll: { intervalMs: 1, timeoutMs: 50, sleep: async () => {} },
	};
	for (const operation of entries) {
		if (operation.kind === "AWAIT_ENCODING") break;
		const result = await executeStep(operation, ctx);
		if (result.resourceId) ctx.ids.set(operation.step, result.resourceId);
	}
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("File QC staging before VOD encoder setup", () => {
	it("passes the worker egress policy into retained staging validation", () => {
		const saved = persistedOperations();
		const compile = vi.mocked(expectedFileQcStagingOperations);
		compile.mockClear();
		vi.stubEnv(
			"SECRET_EGRESS_ALLOWED_HOSTS",
			"Policy.Example , .staged.example",
		);

		expect(verifyFileQcStagingStepLog(requested, stage, saved)).toEqual(saved);
		expect(compile).toHaveBeenCalledExactlyOnceWith(requested, stage, {
			secretEgressAllowedHosts: ["policy.example", ".staged.example"],
		});
	});

	it("writes one private MP4 to the server's S3 key using the real SDK facade", async () => {
		const saved = persistedOperations();
		expect(saved.at(-1)).toMatchObject({
			kind: "AWAIT_ENCODING",
			refs: { encodingId: "encoding" },
		});
		expect(JSON.stringify(saved)).not.toMatch(
			/delivery-bucket|delivery\/files|deliverable\.mp4/u,
		);
		const posts: { path: string; body: unknown }[] = [];
		vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
			expect(init.method).toBe("POST");
			const path = new URL(url).pathname;
			posts.push({ path, body: JSON.parse(String(init.body)) });
			return Promise.resolve(
				Response.json({
					data: {
						result: {
							id:
								path === "/v1/encoding/outputs/s3"
									? "staging-output"
									: `fake-${posts.length}`,
						},
					},
				}),
			);
		});
		await configureEncoder(saved);
		expect(
			posts.filter(({ path }) => path.startsWith("/v1/encoding/outputs/")),
		).toEqual([
			{
				path: "/v1/encoding/outputs/s3",
				body: expect.objectContaining({
					bucketName: stage.bucket,
					accessKey: "staging-access",
				}),
			},
		]);
		const muxings = posts.filter(({ path }) => path.includes("/muxings/"));
		expect(muxings).toHaveLength(1);
		expect(muxings[0]).toMatchObject({
			path: expect.stringMatching(/\/muxings\/mp4$/u),
			body: {
				filename: "encoding.mp4",
				outputs: [
					{
						outputId: "staging-output",
						outputPath: "org/run/",
						acl: [{ permission: "PRIVATE" }],
					},
				],
				streams: [
					{ streamId: expect.any(String) },
					{ streamId: expect.any(String) },
				],
			},
		});
		expect(muxings[0]?.body).not.toHaveProperty("fragmentDuration");
		expect(JSON.stringify(posts)).not.toMatch(
			/delivery-bucket|delivery\/files|deliverable\.mp4|\/manifests\//u,
		);
		expect(requested.outputs[0]).toMatchObject({
			bucket: "delivery-bucket",
			credentialId: deliveryCredential,
		});
	});

	it("rejects unsupported destinations and file topology", () => {
		const [muxing] = requested.muxings;
		if (muxing?.kind !== "MP4" || !muxing.destination)
			throw new Error("Fixture needs MP4");
		const [output] = requested.outputs;
		if (output?.kind !== "S3") throw new Error("Fixture needs S3");
		for (const plan of [
			{ ...requested, outputs: [output, { ...output, key: "extra" }] },
			{ ...requested, deliveryMirrors: [{ outputKey: "delivery" }] },
			{ ...requested, muxings: [muxing, { ...muxing, key: "other" }] },
			{ ...requested, muxings: [{ ...muxing, fragmentDuration: 4_000 }] },
			{
				...requested,
				muxings: [
					{
						...muxing,
						destination: { ...muxing.destination, acl: "PUBLIC_READ" },
					},
				],
			},
			{ ...requested, qc: { ...requested.qc, vmaf: true } },
			{
				...requested,
				aiSceneAnalysis: {
					assetDescription: {
						filename: "extra.json",
						destination: muxing.destination,
					},
				},
			},
		]) {
			expect(() => compileFileQcStagingOperations(plan, stage)).toThrow(
				/one private progressive S3 MP4/u,
			);
		}
		expect(() =>
			compileFileQcStagingOperations(requested, {
				...stage,
				bucket: "delivery-bucket",
				objectKey: "delivery/files/deliverable.mp4",
			}),
		).toThrow(/independent destination/u);
		expect(() =>
			compileFileQcStagingOperations(requested, {
				...stage,
				bucket: "source-bucket",
				objectKey: "incoming/source.mp4",
			}),
		).toThrow(/independent destination/u);
		expect(() =>
			compileFileQcStagingOperations(requested, {
				...stage,
				objectKey: "org/run/../encoding.mp4",
			}),
		).toThrow();
	});

	it.each([
		[
			"output",
			(entries: StepLogEntry[]) => {
				const output = entries.find(
					(entry) => entry.kind === "CREATE_OUTPUT_S3",
				);
				if (!output) throw new Error("Fixture needs output");
				output.payload.bucketName = "delivery-bucket";
				output.payload.credentialId = deliveryCredential;
			},
		],
		[
			"MP4",
			(entries: StepLogEntry[]) => {
				const muxing = entries.find(
					(entry) => entry.kind === "CREATE_MUXING_MP4",
				);
				if (!muxing) throw new Error("Fixture needs MP4");
				muxing.payload.outputPath = "delivery/files/";
				muxing.payload.filename = "deliverable.mp4";
				muxing.payload.acl = "PUBLIC_READ";
			},
		],
		[
			"output reference",
			(entries: StepLogEntry[]) => {
				const muxing = entries.find(
					(entry) => entry.kind === "CREATE_MUXING_MP4",
				);
				if (!muxing) throw new Error("Fixture needs MP4");
				muxing.refs.outputId = "output:delivery";
				muxing.refs.mirrorOutputIds = ["output:delivery"];
			},
		],
		[
			"manifest operation",
			(entries: StepLogEntry[]) => {
				entries.push({
					step: "manifest:ad",
					status: "PENDING",
					kind: "CREATE_MANIFEST_HLS",
					payload: {},
					refs: {},
				});
			},
		],
	])("rejects altered %s before provider setup", async (_name, alter) => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const saved = persistedOperations();
		alter(saved);
		await expect(configureEncoder(saved)).rejects.toThrow(
			/do not match the authorized plan/u,
		);
		expect(fetch).not.toHaveBeenCalled();
	});
});
