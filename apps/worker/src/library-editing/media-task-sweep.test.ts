import { randomUUID } from "node:crypto";
import {
	DEFAULT_ASR_MODEL_SHA256,
	editingAnalysisBindingSchema,
	hashEditingEvidence,
	LOCAL_SPEECH_SELECTION_POLICY_VERSION,
	localCaptionIdentityForConfiguration,
	localStoryIdentityForConfiguration,
	mediaTaskCacheKey,
	mediaTaskCreateSchema,
	mediaTaskEnvelopeSchema,
	mediaTaskIntentHash,
	sceneAnalysisDocumentSchema,
	TRANSCRIPTION_POLICY_FINGERPRINT,
} from "@bitovp/core";
import { matchesWhere, orderRows } from "@bitovp/core/testing";
import type { AppPrismaClient } from "@bitovp/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLibraryMediaTaskSweep } from "./media-task-sweep";
import { MediaOperationError } from "./process";

const execute = vi.hoisted(() => vi.fn());
vi.mock("./media-task-execution", async (original) => ({
	...(await original<object>()),
	executeMediaTask: execute,
}));
beforeEach(() => {
	vi.stubEnv("WHISPER_MODEL_PATH", undefined);
	vi.stubEnv("WHISPER_CUDA_CLI_PATH", undefined);
});
afterEach(() => {
	execute.mockReset();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});
type Row = Record<string, unknown>;
type DeadlineOptions = Partial<
	Pick<
		Parameters<typeof createLibraryMediaTaskSweep>[0],
		"timeoutMs" | "localStoryTimeoutMs" | "canClaim" | "model"
	>
>;
function setup(
	mode: "TRANSCRIBE" | "LOCAL_STORY" | "DURATION" = "TRANSCRIBE",
	deadlines: DeadlineOptions = {},
	asrCudaBinarySha256?: string,
) {
	const organizationId = randomUUID(),
		mediaId = randomUUID();
	let instant = new Date("2026-11-02T00:00:00Z");
	const media = {
		id: mediaId,
		organizationId,
		sourceId: randomUUID(),
		state: "READY",
		sha256: "a".repeat(64),
		width: 1280,
		height: 720,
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
	const analysis = {
		id: randomUUID(),
		organizationId,
		sourceId: media.sourceId,
		locale: "ja",
		rawHash: "c".repeat(64),
		document: sceneAnalysisDocumentSchema.parse({
			providerVersion: "authored-sweep-regression",
			duration: 2,
			title: "対象と出来事",
			scenes: [
				{
					id: randomUUID(),
					startInSeconds: 0,
					endInSeconds: 2,
					type: "MAIN_CONTENT",
					title: "導入",
					summary: "対象が道具を見つける。",
					shots: [],
				},
			],
		}),
	};
	const binding = editingAnalysisBindingSchema.parse({
		schemaVersion: 1,
		kind: "FIXTURE_AUTHORED",
		organizationId,
		sourceId: media.sourceId,
		locale: analysis.locale,
		analysisRevisionId: analysis.id,
		analysisRawHash: analysis.rawHash,
		analysisDocumentHash: hashEditingEvidence(analysis.document),
		mediaVersionId: media.id,
		mediaSha256: media.sha256,
		timeMapId: media.timeMap.id,
		timeMapHash: hashEditingEvidence(media.timeMap),
		sourceStartUs: media.timeMap.sourceStartUs,
		sourceEndUs: media.timeMap.sourceEndUs,
		width: media.width,
		height: media.height,
	});
	const input = mediaTaskCreateSchema.parse(
		mode === "TRANSCRIBE"
			? {
					kind: "TRANSCRIBE",
					mediaVersionId: mediaId,
					requestKey: randomUUID(),
					parameters: {
						language: "ja",
						...(asrCudaBinarySha256 ? { asrBackend: "cuda" } : {}),
					},
				}
			: {
					kind: "GENERATE",
					mediaVersionId: mediaId,
					analysisRevisionId: analysis.id,
					requestKey: randomUUID(),
					parameters: {
						contentId: randomUUID(),
						targetDurationFrames: 30,
						policy: mode,
						...(asrCudaBinarySha256 ? { asrBackend: "cuda" } : {}),
						renderMode: "DRAFT",
						captions: "OFF",
						tracking: false,
					},
				},
	);
	const identity = {
		organizationId,
		mediaSha256: media.sha256,
		modelSha256: DEFAULT_ASR_MODEL_SHA256,
		analysisDocumentHash:
			mode === "TRANSCRIBE" ? null : binding.analysisDocumentHash,
		analysisRawHash: mode === "TRANSCRIBE" ? null : analysis.rawHash,
		timeMapHash: hashEditingEvidence(media.timeMap),
		bindingHash: mode === "TRANSCRIBE" ? null : hashEditingEvidence(binding),
		...(asrCudaBinarySha256
			? {
					asrCudaBinarySha256,
					transcriptionPolicyFingerprint: TRANSCRIPTION_POLICY_FINGERPRINT,
				}
			: {}),
		...(mode === "TRANSCRIBE" ? {} : { bindingSnapshot: binding }),
		...(mode === "LOCAL_STORY"
			? {
					localStoryModel: localStoryIdentityForConfiguration({
						url: "https://127.0.0.1:11437",
						token: "x".repeat(48),
						caFile: "/fixed-test-ca.pem",
						profile: "nvidia",
						configId: randomUUID(),
					}),
				}
			: {}),
	};
	const row: Row = {
		id: randomUUID(),
		organizationId,
		mediaVersionId: mediaId,
		analysisRevisionId: mode === "TRANSCRIBE" ? null : analysis.id,
		parentTaskId: null,
		kind: input.kind,
		requestKey: input.requestKey,
		requestHash: mediaTaskIntentHash(input),
		cacheKey: mediaTaskCacheKey(input, identity),
		parameters: { schemaVersion: 1, input, identity },
		state: "PENDING",
		phase: "QUEUED",
		progress: null,
		result: null,
		attempts: 0,
		availableAt: instant,
		leaseToken: null,
		leaseUntil: null,
		cancelRequestedAt: null,
		error: null,
		createdAt: instant,
		startedAt: null,
		finishedAt: null,
	};
	const rows = [row];
	const delegate = {
		findUnique: vi.fn(
			async ({ where }: { where: Row }) =>
				rows.find((r) => matchesWhere(r, where)) ?? null,
		),
		findFirst: vi.fn(
			async ({ where }: { where: Row }) =>
				rows.find((r) => matchesWhere(r, where)) ?? null,
		),
		updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
			let count = 0;
			for (const r of rows)
				if (matchesWhere(r, where)) {
					for (const [key, value] of Object.entries(data))
						r[key] =
							value && typeof value === "object" && "increment" in value
								? Number(r[key]) + Number(value.increment)
								: value;
					count++;
				}
			return { count };
		}),
	};
	const tx = {
		libraryMediaTask: delegate,
		libraryMediaVersion: { findUnique: vi.fn(async () => media) },
		sceneAnalysisRevision: { findUnique: vi.fn(async () => analysis) },
		$queryRaw: vi.fn(async () => [{ proof: binding }]),
		$executeRaw: vi.fn(async () => 1),
	};
	let serial = Promise.resolve();
	const prisma = {
		...tx,
		// Include stale candidates for both backends. PostgreSQL tests cover the SQL filter.
		$queryRaw: async (_query: TemplateStringsArray, due: Date) =>
			orderRows(
				rows.filter((row) =>
					matchesWhere(row, {
						AND: [
							{
								OR: [
									{ availableAt: { lte: due } },
									{ cancelRequestedAt: { not: null } },
								],
							},
							{
								OR: [
									{ state: "PENDING" },
									{ state: "RUNNING", leaseUntil: { lte: due } },
								],
							},
						],
					}),
				),
				[{ availableAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
			).slice(0, 20),
		$transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => {
			const result = serial.then(() => fn(tx));
			serial = result.then(
				() => undefined,
				() => undefined,
			);
			return result;
		},
	} as unknown as AppPrismaClient;
	execute.mockResolvedValue({ segments: [{ text: "実際の結果" }] });
	const controller = new AbortController();
	const sweep = createLibraryMediaTaskSweep({
		canClaim: async () => true,
		prisma,
		browserFor: vi.fn(),
		now: () => instant,
		signal: controller.signal,
		...deadlines,
	});
	return {
		row,
		rows,
		media,
		analysis,
		binding,
		delegate,
		sweep,
		controller,
		setNow: (time: number) => {
			instant = new Date(time);
		},
	};
}
describe("durable production worker fences", () => {
	it("lets later healthy work pass a full page of retired and temporarily unavailable targets", async () => {
		const f = setup("LOCAL_STORY", {
			canClaim: async (_organizationId, identity) => {
				const id = identity?.localStoryModel?.target?.runtimeId;
				if (id === "retired") return "TARGET_RETIRED";
				return id === "temporary" ? "TARGET_WAITING" : true;
			},
		});
		const old = Array.from({ length: 20 }, (_, i): Row => {
			const task = structuredClone(f.row);
			const envelope = mediaTaskEnvelopeSchema.parse(task.parameters);
			const identity = envelope.identity.localStoryModel;
			if (!identity) throw new Error("Missing story fixture");
			identity.target = {
				runtimeId: i % 2 === 0 ? "retired" : "temporary",
				profile: "nvidia",
				backend: "CUDA",
				model: identity.model,
				modelDigest: identity.modelDigest,
				runtimeVersion: identity.runtimeVersion,
				bindingDigest: "a".repeat(64),
			};
			return {
				...task,
				id: randomUUID(),
				parameters: envelope,
				createdAt: new Date(0),
			};
		});
		f.rows.push(...old);
		await f.sweep();
		expect(old[0]).toMatchObject({
			state: "ERROR",
			attempts: 0,
			error: "LOCAL_SEMANTIC_TARGET_UNAVAILABLE",
		});
		expect(old[1]).toMatchObject({ state: "PENDING", attempts: 0 });
		expect((old[1]?.availableAt as Date).getTime()).toBeGreaterThan(
			(f.row.availableAt as Date).getTime(),
		);
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row).toMatchObject({ state: "SUCCEEDED" });
	});
	it("lets a healthy selected model pass a full page of unavailable default jobs", async () => {
		const f = setup("LOCAL_STORY", {
			canClaim: async (_organizationId, identity) =>
				!!identity?.localStoryModel?.target,
		});
		const older = Array.from(
			{ length: 20 },
			(): Row => ({
				...structuredClone(f.row),
				id: randomUUID(),
				createdAt: new Date(0),
			}),
		);
		f.rows.push(...older);
		const envelope = mediaTaskEnvelopeSchema.parse(f.row.parameters);
		const identity = envelope.identity.localStoryModel;
		if (!identity) throw new Error("Missing story fixture");
		identity.target = {
			runtimeId: "healthy",
			profile: identity.profile,
			backend: "CUDA",
			model: identity.model,
			modelDigest: identity.modelDigest,
			runtimeVersion: identity.runtimeVersion,
			bindingDigest: "a".repeat(64),
		};
		f.row.parameters = envelope;
		f.row.cacheKey = mediaTaskCacheKey(envelope.input, envelope.identity);
		await f.sweep();
		await f.sweep();
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		expect(execute).toHaveBeenCalledOnce();
		for (const row of older) {
			expect(row).toMatchObject({ state: "PENDING", attempts: 0 });
			expect((row.availableAt as Date).getTime()).toBeGreaterThan(
				(f.row.availableAt as Date).getTime(),
			);
		}
	});
	it.each([
		{ state: "PENDING", cancel: "before", expected: "CANCELED" },
		{ state: "RUNNING", cancel: "before", expected: "ERROR" },
		{ state: "RUNNING", cancel: "after", expected: "ERROR" },
		{ state: "RUNNING", cancel: "none", expected: "SUCCEEDED" },
	] as const)("recovers selected caption task in $state with cancellation $cancel reclaim", async ({
		state,
		cancel,
		expected,
	}) => {
		const canClaim = vi.fn().mockResolvedValue(cancel !== "before");
		const f = setup("DURATION", { canClaim });
		const envelope = mediaTaskEnvelopeSchema.parse(f.row.parameters);
		if (envelope.input.kind !== "GENERATE")
			throw new Error("Missing generation fixture");
		envelope.input.parameters.captions = "JAPANESE";
		envelope.identity.speechSelectionPolicyVersion =
			LOCAL_SPEECH_SELECTION_POLICY_VERSION;
		envelope.identity.transcriptionPolicyFingerprint =
			TRANSCRIPTION_POLICY_FINGERPRINT;
		envelope.identity.captionTranslationModel =
			localCaptionIdentityForConfiguration(
				{
					url: "https://fixture.invalid:11437",
					token: "x".repeat(48),
					caFile: "/test-ca.pem",
					profile: "nvidia",
					configId: randomUUID(),
				},
				{
					runtimeId: "amd-vulkan",
					profile: "amd",
					backend: "Vulkan",
					model: "qwen4:8b-q8_0",
					modelDigest: "a".repeat(64),
					bindingDigest: "b".repeat(64),
					runtimeVersion: "0.41.0",
				},
			);
		Object.assign(f.row, {
			state,
			parameters: envelope,
			requestHash: mediaTaskIntentHash(envelope.input),
			cacheKey: mediaTaskCacheKey(envelope.input, envelope.identity),
			cancelRequestedAt: cancel === "before" ? new Date() : null,
			...(state === "RUNNING"
				? { attempts: 1, leaseToken: randomUUID(), leaseUntil: new Date(0) }
				: {}),
		});
		if (cancel === "after") {
			const update = f.delegate.updateMany.getMockImplementation();
			if (!update) throw new Error("Missing lease fixture");
			f.delegate.updateMany.mockImplementation(async (query) => {
				const changed = await update(query);
				if (query.data.phase === "STARTING" && changed.count === 1)
					f.row.cancelRequestedAt = new Date();
				return changed;
			});
		}
		await f.sweep();
		expect(f.row).toMatchObject(
			expected === "ERROR"
				? {
						state: "ERROR",
						phase: "CANCEL_UNCONFIRMED",
						error: "LOCAL_SEMANTIC_CANCEL_UNCONFIRMED",
						leaseToken: null,
						leaseUntil: null,
					}
				: {
						state: expected,
						phase: expected === "CANCELED" ? "CANCELED" : "COMPLETE",
						error: null,
					},
		);
		expect(canClaim).toHaveBeenCalledTimes(cancel === "before" ? 0 : 1);
		expect(execute).toHaveBeenCalledTimes(cancel === "none" ? 1 : 0);
		if (cancel !== "before") expect(f.row.attempts).toBe(2);
	});
	it.each([
		{ digest: undefined, path: "/models/whisper-cuda" },
		{ digest: "e".repeat(64), path: "/models/whisper-cuda" },
		{ digest: "d".repeat(64), path: "relative/whisper-cuda" },
	])("leaves a CUDA candidate available if its locked intent cannot run here (%#)", async ({
		digest,
		path,
	}) => {
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
		vi.stubEnv("WHISPER_CUDA_CLI_PATH", path);
		const f = setup(
			"TRANSCRIBE",
			{ model: { path: "/models/base", sha256: DEFAULT_ASR_MODEL_SHA256 } },
			"d".repeat(64),
		);
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "PENDING",
			phase: "QUEUED",
			attempts: 0,
			leaseToken: null,
		});
		expect(execute).not.toHaveBeenCalled();
	});
	it.each([
		"TRANSCRIBE",
		"LOCAL_STORY",
	] as const)("leaves %s CPU work untouched by CUDA-only workers even on a stale selection", async (mode) => {
		const canClaim = vi.fn(async () => true);
		const f = setup(mode, { canClaim });
		Object.assign(f.media, { probe: { streams: [{ codec_type: "audio" }] } });
		vi.stubEnv("WHISPER_CUDA_CLI_PATH", "/models/whisper-cuda");
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", "d".repeat(64));
		vi.stubEnv("WHISPER_CLI_PATH", "/dev/null/no-cpu-runtime");
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "PENDING",
			attempts: 0,
			leaseToken: null,
		});
		expect(canClaim).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
		const expired = {
			state: "RUNNING",
			attempts: 1,
			leaseToken: randomUUID(),
			leaseUntil: new Date(0),
		};
		Object.assign(f.row, expired);
		await f.sweep();
		expect(f.row).toMatchObject(expired);
		expect(f.delegate.updateMany).not.toHaveBeenCalled();
		// The CPU worker can reclaim the same intent without any CUDA evidence.
		vi.stubEnv("WHISPER_CUDA_CLI_PATH", undefined);
		vi.stubEnv("WHISPER_CLI_PATH", process.execPath);
		await f.sweep();
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 2 });
		expect(execute).toHaveBeenCalledOnce();
		expect(
			execute.mock.calls[0]?.[0].verified.envelope.identity,
		).not.toHaveProperty("asrCudaBinarySha256");
	});
	it("keeps cancellation, metadata-only generation and verified video-only stories available on a CUDA-only host", async () => {
		vi.stubEnv("WHISPER_CUDA_CLI_PATH", "/models/whisper-cuda");
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", "d".repeat(64));
		vi.stubEnv("WHISPER_CLI_PATH", "/dev/null/no-cpu-runtime");
		const canceled = setup();
		Object.assign(canceled.row, { cancelRequestedAt: new Date(0) });
		await canceled.sweep();
		expect(canceled.row).toMatchObject({ state: "CANCELED", attempts: 0 });
		const metadata = setup("DURATION");
		await metadata.sweep();
		expect(metadata.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		const video = setup("LOCAL_STORY");
		Object.assign(video.media, {
			probe: { streams: [{ codec_type: "video" }] },
		});
		await video.sweep();
		expect(video.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});
	it.each([
		["TRANSCRIBE", "CUDA"],
		["LOCAL_STORY", "CUDA"],
		["TRANSCRIBE", "CPU on mixed"],
		["LOCAL_STORY", "CPU on mixed"],
		["TRANSCRIBE", "CPU only"],
		["LOCAL_STORY", "CPU only"],
	] as const)("leaves stale %s selections and expired leases to the exact ASR model (%s)", async (mode, backend) => {
		const digest = "d".repeat(64);
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
		vi.stubEnv(
			"WHISPER_CUDA_CLI_PATH",
			backend === "CPU only" ? undefined : "/models/whisper-cuda",
		);
		vi.stubEnv("WHISPER_CLI_PATH", process.execPath);
		const canClaim = vi.fn(async () => true);
		const model = { path: "/models/custom", sha256: "b".repeat(64) };
		const f = setup(
			mode,
			{ canClaim, model },
			backend === "CUDA" ? digest : undefined,
		);
		Object.assign(f.media, { probe: { streams: [{ codec_type: "audio" }] } });
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "PENDING",
			attempts: 0,
			leaseToken: null,
		});
		const lease = {
			state: "RUNNING",
			attempts: 1,
			leaseToken: randomUUID(),
			leaseUntil: new Date(0),
		};
		Object.assign(f.row, lease);
		await f.sweep();
		expect(f.row).toMatchObject(lease);
		expect(canClaim).not.toHaveBeenCalled();
		expect(f.delegate.updateMany).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
		model.sha256 = DEFAULT_ASR_MODEL_SHA256;
		await f.sweep();
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 2 });
		expect(execute).toHaveBeenCalledOnce();
	});
	it("checks the CPU transcription fallback weights when the executable uses the environment model", async () => {
		vi.stubEnv("WHISPER_MODEL_PATH", "/models/custom");
		vi.stubEnv("WHISPER_MODEL_SHA256", "b".repeat(64));
		const f = setup();
		await f.sweep();
		expect(f.delegate.updateMany).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
		vi.stubEnv("WHISPER_MODEL_SHA256", DEFAULT_ASR_MODEL_SHA256);
		await f.sweep();
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});
	it("only bypasses a configured CPU model mismatch when generation skips model verification", async () => {
		const model = { path: "/models/old", sha256: "b".repeat(64) };
		const metadata = setup("DURATION", { model });
		await metadata.sweep();
		expect(metadata.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		const captions = setup("DURATION", { model });
		const envelope = mediaTaskEnvelopeSchema.parse(captions.row.parameters);
		if (envelope.input.kind !== "GENERATE")
			throw new Error("Missing generation fixture");
		envelope.input.parameters.captions = "AUTO";
		envelope.identity.speechSelectionPolicyVersion =
			LOCAL_SPEECH_SELECTION_POLICY_VERSION;
		Object.assign(captions.row, {
			parameters: envelope,
			requestHash: mediaTaskIntentHash(envelope.input),
			cacheKey: mediaTaskCacheKey(envelope.input, envelope.identity),
		});
		await captions.sweep();
		expect(captions.delegate.updateMany).not.toHaveBeenCalled();
		const videoOnly = { probe: { streams: [{ codec_type: "video" }] } };
		Object.assign(captions.media, videoOnly);
		await captions.sweep();
		expect(captions.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		// The local story engine checks configured weights before it inspects audio.
		const story = setup("LOCAL_STORY", { model });
		Object.assign(story.media, videoOnly);
		await story.sweep();
		expect(story.delegate.updateMany).not.toHaveBeenCalled();
		model.sha256 = DEFAULT_ASR_MODEL_SHA256;
		await story.sweep();
		expect(story.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});
	it("admits only verified video-only CUDA stories or cancellation without a model", async () => {
		const digest = "d".repeat(64);
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
		vi.stubEnv("WHISPER_CUDA_CLI_PATH", "/models/whisper-cuda");
		const f = setup("LOCAL_STORY", {}, digest);
		await f.sweep();
		expect(f.row).toMatchObject({ state: "PENDING", attempts: 0 });
		Object.assign(f.media, {
			probe: { streams: [{ codec_type: "video" }, { codec_type: "audio" }] },
		});
		await f.sweep();
		expect(f.row).toMatchObject({ state: "PENDING", attempts: 0 });
		Object.assign(f.media, { probe: { streams: [{ codec_type: "video" }] } });
		await f.sweep();
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
		const task = setup("TRANSCRIBE", {}, digest);
		await task.sweep();
		expect(task.row).toMatchObject({ state: "PENDING", attempts: 0 });
		Object.assign(task.row, { cancelRequestedAt: new Date(0) });
		await task.sweep();
		expect(task.row).toMatchObject({ state: "CANCELED", attempts: 0 });
	});
	it("leaves CUDA GENERATE pending until a worker has the pinned decoder", async () => {
		const digest = "d".repeat(64);
		const f = setup(
			"LOCAL_STORY",
			{ model: { path: "/models/base", sha256: DEFAULT_ASR_MODEL_SHA256 } },
			digest,
		);
		vi.stubEnv("WHISPER_CUDA_CLI_PATH", "/models/whisper-cuda");
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", "e".repeat(64));
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "PENDING",
			attempts: 0,
			leaseToken: null,
		});
		expect(execute).not.toHaveBeenCalled();
		vi.stubEnv("WHISPER_CUDA_CLI_SHA256", digest);
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});
	it("passes the task organization to admission and never executes under another tenant's witness", async () => {
		let authorizedOrganizationId: string = randomUUID();
		const canClaim = vi.fn(
			async (organizationId: string) =>
				organizationId === authorizedOrganizationId,
		);
		const f = setup("TRANSCRIBE", { canClaim });
		await f.sweep();
		expect(canClaim).toHaveBeenCalledWith(
			f.row.organizationId,
			mediaTaskEnvelopeSchema.parse(f.row.parameters).identity,
		);
		expect(f.row).toMatchObject({ state: "PENDING", attempts: 0 });
		expect(execute).not.toHaveBeenCalled();
		authorizedOrganizationId = String(f.row.organizationId);
		await f.sweep();
		expect(execute).not.toHaveBeenCalled();
		f.setNow((f.row.availableAt as Date).getTime());
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row.state).toBe("SUCCEEDED");
	});
	it("does not claim clip tasks without GPU availability but retains owned cancellation", async () => {
		const canClaim = vi.fn().mockResolvedValue(false);
		const f = setup("TRANSCRIBE", { canClaim });
		await f.sweep();
		expect(f.row).toMatchObject({ state: "PENDING", attempts: 0 });
		expect(canClaim).toHaveBeenCalledWith(
			f.row.organizationId,
			mediaTaskEnvelopeSchema.parse(f.row.parameters).identity,
		);
		expect(execute).not.toHaveBeenCalled();
		f.row.cancelRequestedAt = new Date();
		await f.sweep();
		expect(f.row.state).toBe("CANCELED");
		expect(canClaim).toHaveBeenCalledTimes(1);
		expect(execute).not.toHaveBeenCalled();
	});
	it("runs one actual execution and commits result against the owning lease", async () => {
		const f = setup();
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "SUCCEEDED",
			phase: "COMPLETE",
			attempts: 1,
			leaseToken: null,
			result: { segments: [{ text: "実際の結果" }] },
		});
		expect(execute).toHaveBeenCalledOnce();
	});
	it("waits for media without consuming attempts", async () => {
		const f = setup();
		f.media.state = "PENDING";
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "PENDING",
			phase: "WAITING_FOR_MEDIA",
			attempts: 0,
		});
		expect(execute).not.toHaveBeenCalled();
	});
	it("reuses an exact success without another execution", async () => {
		const f = setup();
		f.rows.push({
			...f.row,
			id: randomUUID(),
			state: "SUCCEEDED",
			result: { cached: "retained" },
			finishedAt: new Date(),
		});
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "SUCCEEDED",
			phase: "CACHED",
			result: { cached: "retained" },
			attempts: 0,
		});
		expect(execute).not.toHaveBeenCalled();
	});
	it("does not copy a result across organizations", async () => {
		const f = setup();
		f.rows.push({
			...f.row,
			id: randomUUID(),
			organizationId: randomUUID(),
			state: "SUCCEEDED",
			result: { secret: "foreign" },
		});
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row.result).not.toEqual({ secret: "foreign" });
	});
	it("does not execute a second active task for the same cache identity", async () => {
		const f = setup();
		f.rows.push({
			...f.row,
			id: randomUUID(),
			state: "RUNNING",
			leaseToken: randomUUID(),
			leaseUntil: new Date("2026-11-02T00:01:00Z"),
		});
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "PENDING",
			phase: "WAITING_FOR_CACHE",
			attempts: 0,
		});
		expect(execute).not.toHaveBeenCalled();
	});
	it("does not publish a stale worker's result after lease replacement", async () => {
		const f = setup();
		execute.mockImplementation(async () => {
			f.row.leaseToken = randomUUID();
			return { stale: true };
		});
		await f.sweep();
		expect(f.row.state).toBe("RUNNING");
		expect(f.row.result).toBeNull();
	});
	it("recovers an expired crash lease and bounds repeated crashes", async () => {
		const f = setup();
		Object.assign(f.row, {
			state: "RUNNING",
			leaseToken: randomUUID(),
			leaseUntil: new Date("2026-11-01T23:59:00Z"),
			attempts: 2,
		});
		await f.sweep();
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 3 });
		const exhausted = setup();
		Object.assign(exhausted.row, {
			state: "RUNNING",
			leaseToken: randomUUID(),
			leaseUntil: new Date("2026-11-01T23:59:00Z"),
			attempts: 3,
		});
		await exhausted.sweep();
		expect(exhausted.row).toMatchObject({
			state: "ERROR",
			error: "TASK_ATTEMPTS_EXHAUSTED",
		});
	});
	it("cancels a requested task before executing", async () => {
		const f = setup();
		f.row.cancelRequestedAt = new Date();
		await f.sweep();
		expect(f.row.state).toBe("CANCELED");
		expect(execute).not.toHaveBeenCalled();
	});
	it("rejects changed immutable input evidence before work", async () => {
		const f = setup();
		f.media.sha256 = "b".repeat(64);
		await f.sweep();
		expect(f.row).toMatchObject({ state: "ERROR", error: "SOURCE_CHANGED" });
		expect(execute).not.toHaveBeenCalled();
	});
	it("keeps queue waiting time separate from execution time", async () => {
		const f = setup(),
			created = new Date("2026-11-02T00:00:00Z").getTime();
		f.setNow(created + 5_000);
		execute.mockImplementation(async () => {
			f.setNow(created + 12_000);
			return { complete: true };
		});
		await f.sweep();
		expect(f.row.progress).toMatchObject({ queueWaitMs: 5_000 });
	});
	it("executes again after an explicitly non-cacheable partial success", async () => {
		const f = setup();
		f.rows.push({
			...f.row,
			id: randomUUID(),
			state: "SUCCEEDED",
			result: { cacheable: false, warnings: ["ASR_MODEL_NOT_CONFIGURED"] },
		});
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row).toMatchObject({
			state: "SUCCEEDED",
			phase: "COMPLETE",
			attempts: 1,
		});
	});
	it("aborts active execution when a progress heartbeat observes cancellation", async () => {
		const f = setup();
		execute.mockImplementation(
			async ({
				signal,
				onProgress,
			}: {
				signal: AbortSignal;
				onProgress(phase: string): Promise<void>;
			}) => {
				f.row.cancelRequestedAt = new Date();
				await expect(onProgress("TRACKING")).rejects.toMatchObject({
					code: "CANCELED",
				});
				expect(signal.aborted).toBe(true);
				throw signal.reason;
			},
		);
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "CANCELED",
			result: null,
			leaseToken: null,
		});
	});
	it("leaves shutdown work recoverable without publishing a late result", async () => {
		const f = setup();
		execute.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
			f.controller.abort();
			expect(signal.aborted).toBe(true);
			throw signal.reason;
		});
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "RUNNING",
			result: null,
			attempts: 1,
		});
		expect((f.row.leaseUntil as Date).getTime()).toBeLessThan(
			new Date("2026-11-02T00:00:00Z").getTime(),
		);
	});
});

describe("local story execution deadlines and cancellation", () => {
	it.each([
		["TRANSCRIBE", 15 * 60_000],
		["DURATION", 15 * 60_000],
		["LOCAL_STORY", 90 * 60_000],
	] as const)("passes the default deadline for %s through the verified claim", async (mode, timeoutMs) => {
		const f = setup(mode);
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(execute.mock.calls[0]?.[0]).toMatchObject({ timeoutMs });
		expect(f.row).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});
	it.each([
		["TRANSCRIBE", 1234],
		["DURATION", 1234],
		["LOCAL_STORY", 4321],
	] as const)("uses the matching configured deadline for %s", async (mode, timeoutMs) => {
		const f = setup(mode, { timeoutMs: 1234, localStoryTimeoutMs: 4321 });
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(execute.mock.calls[0]?.[0]).toMatchObject({ timeoutMs });
	});
	it("keeps the existing 30 minute bound and enforces the separate 120 minute local bound", () => {
		expect(() => setup("TRANSCRIBE", { timeoutMs: 30 * 60_000 })).not.toThrow();
		expect(() => setup("TRANSCRIBE", { timeoutMs: 30 * 60_000 + 1 })).toThrow(
			RangeError,
		);
		expect(() =>
			setup("LOCAL_STORY", { localStoryTimeoutMs: 120 * 60_000 }),
		).not.toThrow();
		for (const localStoryTimeoutMs of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			120 * 60_000 + 1,
		]) {
			expect(() => setup("LOCAL_STORY", { localStoryTimeoutMs })).toThrow(
				RangeError,
			);
		}
		expect(execute).not.toHaveBeenCalled();
	});
	it.each([
		"LOCAL_STORY",
		"DURATION",
	] as const)("retains native cleanup failure while canceling generation policy %s", async (policy) => {
		const f = setup(policy);
		execute.mockImplementation(
			async ({
				signal,
				onProgress,
			}: {
				signal: AbortSignal;
				onProgress(phase: string): Promise<void>;
			}) => {
				f.row.cancelRequestedAt = new Date();
				await expect(onProgress("ANALYZING_LOCAL_STORY")).rejects.toMatchObject(
					{ code: "CANCELED" },
				);
				expect(signal.aborted).toBe(true);
				throw new MediaOperationError("LOCAL_SEMANTIC_CANCEL_UNCONFIRMED");
			},
		);
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row).toMatchObject({
			state: "ERROR",
			phase: "CANCEL_UNCONFIRMED",
			error: "LOCAL_SEMANTIC_CANCEL_UNCONFIRMED",
			result: null,
			leaseToken: null,
			leaseUntil: null,
		});
		expect(f.row.finishedAt).toBeInstanceOf(Date);
	});
	it("retains local cleanup failure after worker shutdown aborts the signal", async () => {
		const f = setup("LOCAL_STORY");
		execute.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
			f.controller.abort();
			expect(signal.aborted).toBe(true);
			expect(signal.reason).toMatchObject({ code: "LEASE_LOST" });
			throw new MediaOperationError("LOCAL_SEMANTIC_CANCEL_UNCONFIRMED");
		});
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row).toMatchObject({
			state: "ERROR",
			phase: "CANCEL_UNCONFIRMED",
			error: "LOCAL_SEMANTIC_CANCEL_UNCONFIRMED",
			result: null,
			leaseToken: null,
			leaseUntil: null,
		});
	});
	it("continues to complete a confirmed local cancellation as CANCELED", async () => {
		const f = setup("LOCAL_STORY");
		execute.mockImplementation(
			async ({
				signal,
				onProgress,
			}: {
				signal: AbortSignal;
				onProgress(phase: string): Promise<void>;
			}) => {
				f.row.cancelRequestedAt = new Date();
				await expect(onProgress("ANALYZING_LOCAL_STORY")).rejects.toMatchObject(
					{ code: "CANCELED" },
				);
				throw signal.reason;
			},
		);
		await f.sweep();
		expect(execute).toHaveBeenCalledOnce();
		expect(f.row).toMatchObject({
			state: "CANCELED",
			phase: "CANCELED",
			error: null,
			result: null,
			leaseToken: null,
		});
	});
	it("aborts on the configured local deadline instead of the shorter ordinary deadline", async () => {
		vi.useFakeTimers();
		const f = setup("LOCAL_STORY", { timeoutMs: 5, localStoryTimeoutMs: 50 });
		let observed: AbortSignal | undefined;
		let begin = () => {};
		const began = new Promise<void>((resolve) => {
			begin = resolve;
		});
		execute.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
			observed = signal;
			begin();
			return new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
		});
		const running = f.sweep();
		try {
			await began;
			await vi.advanceTimersByTimeAsync(49);
			expect(observed?.aborted).toBe(false);
			expect(f.row.state).toBe("RUNNING");
			await vi.advanceTimersByTimeAsync(1);
			await running;
			expect(observed?.reason).toMatchObject({ code: "TIMED_OUT" });
			expect(f.row).toMatchObject({
				state: "ERROR",
				phase: "FAILED",
				error: "TIMED_OUT",
				result: null,
			});
		} finally {
			f.controller.abort();
			await running;
		}
	});
	it("still rejects changed analysis evidence before a local execution starts", async () => {
		const f = setup("LOCAL_STORY");
		f.analysis.rawHash = "d".repeat(64);
		await f.sweep();
		expect(f.row).toMatchObject({
			state: "ERROR",
			error: "ANALYSIS_BINDING_UNVERIFIED",
		});
		expect(execute).not.toHaveBeenCalled();
	});
});
