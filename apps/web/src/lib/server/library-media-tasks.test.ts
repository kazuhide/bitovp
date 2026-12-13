import { randomUUID } from "node:crypto";
import {
	LOCAL_SEMANTIC_TARGET_SETTING_KEY,
	type LocalSemanticTarget,
	TRANSCRIPTION_POLICY_FINGERPRINT,
} from "@bitovp/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "./context";
import {
	cancelMediaTask,
	createMediaTask,
	readMediaTask,
	retryMediaTask,
} from "./library-media-tasks";

const holder = vi.hoisted(() => ({
	context: null as unknown as ServerContext,
	readInventory: vi.fn(),
	choiceReady: vi.fn(),
}));
vi.mock("./context", () => ({ getServerContext: async () => holder.context }));
vi.mock("./local-semantic-readiness", () => ({
	diagnoseLocalSemanticReadiness: holder.readInventory,
}));
vi.mock("./local-story-choice-readiness", () => ({
	isLocalStoryChoiceReady: holder.choiceReady,
}));
const org = randomUUID(),
	mediaId = randomUUID();
type Row = Record<string, unknown>;
let rows: Row[], media: Row;
let modelSetting: Row | null;
const matches = (row: Row, where: Row): boolean =>
	Object.entries(where).every(([key, value]) => {
		if (key === "organizationId_requestKey")
			return !!value && typeof value === "object" && matches(row, value as Row);
		if (value && typeof value === "object") {
			const filter = value as Row;
			if (Array.isArray(filter.in)) return filter.in.includes(row[key]);
		}
		return row[key] === value;
	});
beforeEach(() => {
	rows = [];
	modelSetting = null;
	holder.readInventory.mockReset().mockResolvedValue({});
	holder.choiceReady.mockReset().mockResolvedValue(true);
	media = {
		id: mediaId,
		organizationId: org,
		sourceId: randomUUID(),
		state: "READY",
		sha256: "a".repeat(64),
		durationUs: 2_000_000n,
		timeMap: {
			id: mediaId,
			mediaVersionId: mediaId,
			kind: "CFR",
			sourceStartUs: 0,
			sourceEndUs: 2_000_000,
			editingStartFrame: 0,
			editingEndFrame: 60,
			fps: { num: 30, den: 1 },
		},
	};
	const task = {
		findUnique: vi.fn(
			async ({ where }: { where: Row }) =>
				rows.find((row) => matches(row, where)) ?? null,
		),
		findFirst: vi.fn(
			async ({ where }: { where: Row }) =>
				rows.find((row) => matches(row, where)) ?? null,
		),
		create: vi.fn(async ({ data }: { data: Row }) => {
			const row = {
				id: randomUUID(),
				state: "PENDING",
				phase: "QUEUED",
				progress: null,
				result: null,
				error: null,
				attempts: 0,
				analysisRevisionId: null,
				parentTaskId: null,
				createdAt: new Date(),
				finishedAt: null,
				...data,
			};
			rows.push(row);
			return row;
		}),
		updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
			let count = 0;
			for (const row of rows)
				if (matches(row, where)) {
					Object.assign(row, data);
					count++;
				}
			return { count };
		}),
	};
	let queue = Promise.resolve();
	const delegates = {
		libraryMediaTask: task,
		libraryMediaVersion: { findUnique: vi.fn(async () => media) },
		appSetting: {
			findUnique: vi.fn(async ({ where }: { where: Row }) => {
				expect(where).toEqual({ key: LOCAL_SEMANTIC_TARGET_SETTING_KEY });
				return modelSetting;
			}),
		},
		sceneAnalysisRevision: {
			findUnique: vi.fn(async () => ({
				organizationId: org,
				sourceId: media.sourceId,
				document: {},
				rawHash: "a".repeat(64),
			})),
		},
		contentRevision: { findFirst: vi.fn(async () => ({ id: randomUUID() })) },
		$executeRaw: vi.fn(async () => 1),
	};
	const prisma = {
		...delegates,
		$transaction: async <T>(fn: (tx: typeof delegates) => Promise<T>) => {
			const result = queue.then(() => fn(delegates));
			queue = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		},
	};
	holder.context = {
		prisma,
		tenant: { organizationId: org },
	} as unknown as ServerContext;
});
const input = (requestKey = randomUUID()) => ({
	kind: "TRANSCRIBE",
	mediaVersionId: mediaId,
	requestKey,
	parameters: { language: "ja" },
});
afterEach(() => vi.unstubAllEnvs());
describe("media task intent and lifecycle boundary", () => {
	it("pins the verified tenant GPU and model on create, and preserves it on retry after reset", async () => {
		const target: LocalSemanticTarget = {
			runtimeId: "amd-vulkan",
			profile: "amd",
			backend: "Vulkan",
			model: "qwen4:8b-q8_0",
			modelDigest: "c".repeat(64),
			bindingDigest: "b".repeat(64),
			runtimeVersion: "0.41.0",
		};
		for (const [key, value] of Object.entries({
			ENABLED: "1",
			PROFILE: "nvidia",
			GATEWAY_URL: "https://fixture.invalid:11437",
			CA_FILE: "/fixture/ca.pem",
			GATEWAY_TOKEN: "x".repeat(48),
			CONFIG_ID: randomUUID(),
		}))
			vi.stubEnv(`BITOVP_LOCAL_SEMANTIC_${key}`, value);
		vi.stubEnv("BITOVP_LOCAL_STORY_CHOICE_ENABLED", undefined);
		vi.stubEnv("BITOVP_LOCAL_CAPTION_PROVIDER", undefined);
		vi.stubEnv("BITOVP_LOCAL_CAPTION_MANIFEST_FILE", undefined);
		media.state = "PENDING";
		modelSetting = { value: { target, version: randomUUID() } };
		const value = {
			...input(),
			kind: "GENERATE",
			analysisRevisionId: randomUUID(),
			parameters: {
				policy: "LOCAL_STORY",
				renderMode: "DRAFT",
				contentId: randomUUID(),
				targetDurationFrames: 30,
				captions: "JAPANESE",
			},
		};
		await expect(createMediaTask(value, null)).rejects.toMatchObject({
			code: "LOCAL_SEMANTIC_TARGET_UNAVAILABLE",
		});
		holder.readInventory.mockResolvedValue({
			inventory: {
				observedAt: Date.now(),
				runtimes: [
					{
						runtimeId: target.runtimeId,
						profile: target.profile,
						backend: target.backend,
						bindingDigest: target.bindingDigest,
						models: [
							{
								name: target.model,
								digest: target.modelDigest,
								runtimeVersion: target.runtimeVersion,
								available: true,
							},
						],
					},
				],
			},
		});
		vi.stubEnv("BITOVP_LOCAL_STORY_CHOICE_ENABLED", "1");
		holder.choiceReady.mockResolvedValue(false);
		await expect(createMediaTask(value, null)).rejects.toMatchObject({
			code: "LOCAL_STORY_ENGINE_UNAVAILABLE",
		});
		expect(holder.choiceReady).toHaveBeenCalledExactlyOnceWith(
			process.env,
			"registry",
		);
		holder.choiceReady.mockResolvedValue(true);
		const first = await createMediaTask(value, null);
		expect(holder.readInventory).toHaveBeenLastCalledWith({
			organizationId: org,
		});
		expect(rows[0]?.parameters).toMatchObject({
			identity: {
				localStoryModel: { target, profile: "amd", model: target.model },
				captionTranslationModel: {
					target,
					profile: "amd",
					model: target.model,
				},
			},
		});
		await cancelMediaTask(first.taskId);
		modelSetting = { value: { target: null, version: randomUUID() } };
		const retry = await retryMediaTask(
			first.taskId,
			{ requestKey: randomUUID() },
			null,
		);
		expect(
			rows.find((row) => row.id === retry.taskId)?.parameters,
		).toMatchObject({
			identity: {
				localStoryModel: { target },
				captionTranslationModel: { target },
			},
		});
		expect(await createMediaTask(value, null)).toMatchObject({
			taskId: first.taskId,
		});
	});
	it("requires the configured CUDA executable for whole-source stories and prevents retry drift", async () => {
		for (const [key, value] of Object.entries({
			ENABLED: "1",
			PROFILE: "nvidia",
			GATEWAY_URL: "https://fixture.invalid:11437",
			CA_FILE: "/fixture/ca.pem",
			GATEWAY_TOKEN: "x".repeat(48),
			CONFIG_ID: randomUUID(),
		}))
			vi.stubEnv(`BITOVP_LOCAL_SEMANTIC_${key}`, value);
		vi.stubEnv("BITOVP_LOCAL_STORY_CHOICE_ENABLED", undefined);
		media.state = "PENDING";
		const value = {
			...input(),
			kind: "GENERATE",
			analysisRevisionId: randomUUID(),
			parameters: {
				policy: "LOCAL_STORY",
				renderMode: "DRAFT",
				contentId: randomUUID(),
				targetDurationFrames: 30,
				asrBackend: "cuda",
			},
		};
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", undefined);
		await expect(createMediaTask(value, null)).rejects.toMatchObject({
			code: "ASR_CUDA_NOT_CONFIGURED",
		});
		const digest = "3".repeat(64);
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
		const first = await createMediaTask(value, null);
		expect(rows[0]?.parameters).toMatchObject({
			identity: {
				asrCudaBinarySha256: digest,
				transcriptionPolicyFingerprint: TRANSCRIPTION_POLICY_FINGERPRINT,
			},
		});
		await cancelMediaTask(first.taskId);
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", "4".repeat(64));
		const requestKey = randomUUID();
		await expect(
			retryMediaTask(first.taskId, { requestKey }, null),
		).rejects.toMatchObject({ code: "ASR_CUDA_CONFIGURATION_CHANGED" });
		expect(rows).toHaveLength(1);
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
		await retryMediaTask(first.taskId, { requestKey }, null);
		expect(rows[1]?.parameters).toMatchObject({
			identity: { asrCudaBinarySha256: digest },
		});
	});
	it("pins VAD/admission quality policy independently of ASR model bytes", async () => {
		await createMediaTask(input(), null);
		expect(
			(rows[0]?.parameters as { identity: unknown }).identity,
		).toMatchObject({
			transcriptionPolicyFingerprint: TRANSCRIPTION_POLICY_FINGERPRINT,
		});
	});
	it("admits experimental CUDA only with a server-pinned executable", async () => {
		const request = {
			...input(),
			parameters: { language: "ja", asrBackend: "cuda" },
		};
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", undefined);
		await expect(createMediaTask(request, null)).rejects.toMatchObject({
			code: "ASR_CUDA_NOT_CONFIGURED",
		});
		expect(rows).toHaveLength(0);
		const digest = "3".repeat(64);
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
		const cuda = await createMediaTask(request, null);
		const original = rows.find((row) => row.id === cuda.taskId);
		expect(original?.parameters).toMatchObject({
			identity: { asrCudaBinarySha256: digest },
		});
		await createMediaTask(input(), null);
		expect(rows.at(-1)?.cacheKey).not.toBe(original?.cacheKey);
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", "4".repeat(64));
		await createMediaTask({ ...request, requestKey: randomUUID() }, null);
		expect(rows.at(-1)?.cacheKey).not.toBe(original?.cacheKey);
	});
	it("creates a durable task and replays a simultaneous request exactly once", async () => {
		const value = input();
		const [a, b] = await Promise.all([
			createMediaTask(value, "fixture"),
			createMediaTask(value, "fixture"),
		]);
		expect(a.taskId).toBe(b.taskId);
		expect(rows).toHaveLength(1);
		expect(await readMediaTask(a.taskId)).toMatchObject({
			taskId: a.taskId,
			state: "PENDING",
			kind: "TRANSCRIBE",
			cached: false,
		});
	});
	it("rejects a key reused with altered normalized parameters", async () => {
		const value = input();
		await createMediaTask(value, null);
		await expect(
			createMediaTask({ ...value, parameters: { language: "en" } }, null),
		).rejects.toMatchObject({ code: "REQUEST_KEY_REUSED" });
		expect(rows).toHaveLength(1);
	});
	it("does not accept paths or client proof", async () => {
		await expect(
			createMediaTask(
				{ ...input(), parameters: { language: "ja", sourcePath: "/private" } },
				null,
			),
		).rejects.toThrow();
		expect(rows).toHaveLength(0);
	});
	it("copies an exact same-organization success without creating another active job", async () => {
		const first = await createMediaTask(input(), null);
		const original = rows[0];
		if (!original) throw new Error("Missing fixture");
		Object.assign(original, {
			state: "SUCCEEDED",
			phase: "COMPLETE",
			result: { segments: [{ text: "こんにちは" }] },
			finishedAt: new Date(),
		});
		const second = await createMediaTask(input(), null);
		expect(second).toMatchObject({ state: "SUCCEEDED", cached: true });
		expect(second.taskId).not.toBe(first.taskId);
		expect((await readMediaTask(second.taskId)).result).toEqual(
			original.result,
		);
	});
	it("does not reuse a cache entry from a foreign organization", async () => {
		await createMediaTask(input(), null);
		const row = rows[0];
		if (!row) throw new Error("Missing fixture");
		Object.assign(row, {
			organizationId: randomUUID(),
			state: "SUCCEEDED",
			result: { private: true },
		});
		expect(await createMediaTask(input(), null)).toMatchObject({
			state: "PENDING",
			cached: false,
		});
	});
	it("queues incomplete preparation without pretending the key contains verified media bytes", async () => {
		Object.assign(media, {
			state: "PENDING",
			sha256: null,
			durationUs: null,
			timeMap: null,
		});
		const created = await createMediaTask(input(), null);
		const row = rows[0];
		expect(created.state).toBe("PENDING");
		expect(row?.phase).toBe("WAITING_FOR_MEDIA");
		expect(row?.parameters).toMatchObject({
			identity: { mediaSha256: null, timeMapHash: null },
		});
	});
	it("refuses foreign media even if an unscoped test delegate returns it", async () => {
		media.organizationId = randomUUID();
		await expect(createMediaTask(input(), null)).rejects.toMatchObject({
			code: "MEDIA_NOT_FOUND",
		});
		expect(rows).toHaveLength(0);
	});
	it("cancels a pending task while keeping success immutable", async () => {
		const created = await createMediaTask(input(), null);
		expect(await cancelMediaTask(created.taskId)).toMatchObject({
			state: "CANCELED",
		});
		const second = await createMediaTask(input(), null);
		const row = rows.find((entry) => entry.id === second.taskId);
		if (!row) throw new Error("Missing fixture");
		Object.assign(row, { state: "SUCCEEDED", result: { text: "retained" } });
		expect(await cancelMediaTask(second.taskId)).toMatchObject({
			state: "SUCCEEDED",
			result: { text: "retained" },
		});
	});
	it("retries as a fresh child intent and preserves the original canceled task", async () => {
		const first = await createMediaTask(input(), null);
		await cancelMediaTask(first.taskId);
		const key = randomUUID();
		const retry = await retryMediaTask(
			first.taskId,
			{ requestKey: key },
			"fixture",
		);
		expect(retry.taskId).not.toBe(first.taskId);
		expect(rows.find((row) => row.id === first.taskId)?.state).toBe("CANCELED");
		expect(await readMediaTask(retry.taskId)).toMatchObject({
			parentTaskId: first.taskId,
			state: "PENDING",
		});
		expect(
			await retryMediaTask(first.taskId, { requestKey: key }, "fixture"),
		).toEqual(retry);
	});
	it("does not reuse a partial success that explicitly disabled caching", async () => {
		await createMediaTask(input(), null);
		const row = rows[0];
		if (!row) throw new Error("Missing fixture");
		Object.assign(row, {
			state: "SUCCEEDED",
			result: { cacheable: false, warnings: ["ASR_MODEL_NOT_CONFIGURED"] },
		});
		expect(await createMediaTask(input(), null)).toMatchObject({
			state: "PENDING",
			cached: false,
		});
	});
});
