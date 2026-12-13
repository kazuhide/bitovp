import { randomUUID } from "node:crypto";
import {
	ACTIVE_VOD_CLIP_STATES,
	type createVodClipClient,
	deliveredVodClipKey,
	hashEditingEvidence,
	inputCaptureContentPath,
	isStandaloneVodAnalysisBinding,
	pinnedInputCaptureSchema,
	STANDALONE_VOD_ANALYSIS_FILENAME,
	STANDALONE_VOD_ANALYSIS_REQUEST_KEY,
	type StandaloneVodAnalysisBinding,
	type StandaloneVodAnalysisPendingBinding,
	standaloneVodAnalysisMetadataSchema,
	standaloneVodAnalysisPendingBindingSchema,
	stepLogSchema,
	type VodClipAnalysis,
	type VodClipBinding,
	type VodClipDelivery,
	VodClipProviderError,
	vodClipAnalysisPayload,
	vodClipBindingSchema,
	vodClipDeliverySchema,
	vodClipObjectIdentitySchema,
	vodClipObjectKey,
	vodClipOutputMatches,
} from "@bitovp/core";
import {
	type AppPrismaClient,
	type AppTransactionClient,
	type Prisma,
	resolveVodClipCapturedInput,
} from "@bitovp/db";
import type { ObjectIdentity, ObjectStorageBrowser } from "@bitovp/storage";
import { z } from "zod";

export type VodClipProvider = ReturnType<typeof createVodClipClient>;
type Task = Prisma.VodClipOperationGetPayload<Record<never, never>>;
type ReceiptUpdate = Prisma.VodClipOperationUpdateManyMutationInput;
type Save = (
	patch: ReceiptUpdate,
	startedFrom?: StandaloneVodAnalysisBinding,
) => Promise<void>;
type Checkpoint = () => Promise<void>;
const LEASE_MS = 120_000;
const POLL_MS = 10_000;
// Start at a terminal observation, never at submission. Empty results require
// a complete listing. A positive page starts its own delivery deadline.
const EMPTY_LIST_GRACE_MS = 5 * 60_000;
const DELIVERY_GRACE_MS = 30 * 60_000;
const deliveryWaitSchema = z.strictObject({
	// Null pauses the deadline when a terminal job resumes processing.
	since: z.int().nonnegative().nullable(),
	clipIds: z.array(z.string().min(1)).max(500),
});
const UNCERTAIN_AFTER_MS = 5 * 60_000;
const preparedSchema = z.strictObject({
	key: z.string(),
	identity: vodClipObjectIdentitySchema,
});
const startWitnessSchema = z.object({ started: z.literal(true) });
const providerCaptureSchema = z.object({
	inputReceiptId: z.uuid(),
	providerInputId: z.uuid(),
});
const analysisName = (id: string) => `Library analysis ${id}`;
const analysisOutput = (id: string, binding: VodClipBinding) => ({
	id: binding.destination.id,
	prefix: `${binding.destination.prefix}/analyses/${id}`,
});
const clipOutput = (id: string, binding: VodClipBinding) => ({
	id: binding.destination.id,
	prefix: `${binding.destination.prefix}/clips/${id}`,
});
const analysisInputPath = (binding: VodClipBinding) =>
	isStandaloneVodAnalysisBinding(binding)
		? binding.source.captureReceiptId
			? inputCaptureContentPath(binding.source.captureReceiptId)
			: binding.source.key
		: inputCaptureContentPath(binding.source.receiptId);
class InvalidVodClipBinding extends Error {}
function assertBinding(condition: unknown): asserts condition {
	if (!condition)
		throw new InvalidVodClipBinding("VOD clipping binding changed");
}

function sameVersion(expected: ObjectIdentity, observed: ObjectIdentity) {
	return (
		expected.size === observed.size &&
		(!expected.etag || expected.etag === observed.etag) &&
		(!expected.versionId || expected.versionId === observed.versionId) &&
		(!expected.generation || expected.generation === observed.generation) &&
		(!expected.lastModified || expected.lastModified === observed.lastModified)
	);
}

/** A write that may reach the provider always has a prior durable claimant. */
export async function attemptVodClipCreate<T>(
	save: (patch: { state: "CREATING" }) => Promise<void>,
	dispatch: () => Promise<T>,
) {
	await save({ state: "CREATING" });
	return dispatch();
}

async function lockStandaloneDispatch(
	tx: AppTransactionClient,
	organizationId: string,
	binding: StandaloneVodAnalysisBinding,
) {
	const [job] = await tx.$queryRaw<{ id: string }[]>`
		SELECT id FROM "EncodingJob"
		WHERE id = ${binding.encodingJobId}::uuid
		  AND "organizationId" = ${organizationId}::uuid
		  AND "bitmovinAccountId" = ${binding.accountId}::uuid
		  AND NOT "cancelRequested"
		  AND "remoteStopRequestedAt" IS NULL
		  AND status <> 'CANCELED'
		FOR UPDATE
	`;
	assertBinding(job);
}

function matchingAnalysisOutput(
	reported: VodClipAnalysis["assetDescriptionOutputs"],
	output: ReturnType<typeof analysisOutput>,
	confirmedId: boolean,
) {
	if (reported === undefined) return confirmedId;
	return (
		reported.length === 1 &&
		reported.every((entry) => vodClipOutputMatches(entry, output))
	);
}

function matchingAnalysis(
	analysis: VodClipAnalysis,
	id: string,
	binding: VodClipBinding,
	confirmedId = false,
) {
	const output = analysisOutput(id, binding);
	const inputPath = analysisInputPath(binding);
	const renderSource = { ...output, prefix: `${output.prefix}/source` };
	const direct = isStandaloneVodAnalysisBinding(binding);
	const matchingSource = analysis.renderSource
		? (!direct || binding.renderSource) &&
			vodClipOutputMatches(analysis.renderSource, renderSource)
		: confirmedId || (direct && !binding.renderSource);
	return (
		analysis.origin === "STANDALONE" &&
		(analysis.name === analysisName(id) ||
			(confirmedId && analysis.name === undefined)) &&
		(analysis.inputId === binding.source.id ||
			(confirmedId && analysis.inputId === undefined)) &&
		(analysis.inputPath === undefined
			? confirmedId
			: analysis.inputPath.replace(/^\//, "") ===
				inputPath.replace(/^\//, "")) &&
		matchingSource &&
		(!direct ||
			(matchingAnalysisOutput(
				analysis.assetDescriptionOutputs,
				{ ...output, prefix: `${output.prefix}/analysis` },
				confirmedId,
			) &&
				matchingAnalysisOutput(
					analysis.videoOutputs,
					{ ...output, prefix: `${output.prefix}/video` },
					confirmedId,
				)))
	);
}

/** A partial scan cannot establish uniqueness. Absence is not a retry signal. */
async function findUnique<T>(
	read: (offset: number) => Promise<{ items: T[]; totalCount: number }>,
	matches: (item: T) => boolean,
): Promise<T | null> {
	let matching: T | null = null;
	for (let offset = 0; offset < 500; offset += 100) {
		const page = await read(offset);
		for (const item of page.items.filter(matches)) {
			if (matching) return null;
			matching = item;
		}
		if (offset + page.items.length >= page.totalCount) return matching;
		if (page.items.length !== 100) return null;
	}
	return null;
}

export async function reconcileVodClipTask(
	api: VodClipProvider,
	task: Pick<Task, "id" | "kind" | "prompt" | "subtitles">,
	binding: VodClipBinding,
	parentId?: string,
): Promise<{
	providerId: string;
	providerEncodingId?: string;
	state: "RUNNING" | "START_PENDING";
} | null> {
	if (task.kind === "ANALYSIS") {
		const match = await findUnique(api.analyses, (item) =>
			matchingAnalysis(item, task.id, binding),
		);
		return (
			match && {
				providerId: match.analysisId,
				providerEncodingId: match.encodingId,
				state: match.status === "CREATED" ? "START_PENDING" : "RUNNING",
			}
		);
	}
	if (!parentId) return null;
	const output = clipOutput(task.id, binding);
	const job = await findUnique(
		(offset) => api.clipJobs(parentId, offset),
		(item) =>
			item.analysisId === parentId &&
			item.mode === "PROMPTED_CLIPS" &&
			item.prompt === task.prompt &&
			item.subtitles === task.subtitles &&
			item.outputs.length === 1 &&
			item.outputs.every((entry) => vodClipOutputMatches(entry, output)),
	);
	return job && { providerId: job.clippingJobId, state: "RUNNING" };
}

type Dependencies = {
	prisma: AppPrismaClient;
	providerFor: (binding: VodClipBinding) => Promise<VodClipProvider | null>;
	browserFor: (credentialId: string) => Promise<ObjectStorageBrowser>;
	organizationId: string;
	captureGatewayOrigin: string | null;
	allowNewWork?: () => Promise<boolean>;
	now?: () => Date;
};

async function readStandaloneEncoding(
	deps: Dependencies,
	task: Task,
	binding: StandaloneVodAnalysisPendingBinding,
) {
	assertBinding(
		task.encodingJobId === binding.encodingJobId &&
			task.outputCredentialId === binding.destination.credentialId,
	);
	const job = await deps.prisma.encodingJob.findUnique({
		where: { id: binding.encodingJobId, organizationId: deps.organizationId },
		select: {
			organizationId: true,
			bitmovinAccountId: true,
			status: true,
			cancelRequested: true,
			remoteStopRequestedAt: true,
			stepLog: true,
		},
	});
	assertBinding(
		job?.organizationId === deps.organizationId &&
			job.bitmovinAccountId === binding.accountId &&
			!job.cancelRequested &&
			!job.remoteStopRequestedAt &&
			job.status !== "CANCELED",
	);
	return job;
}

async function encodingResources(
	deps: Dependencies,
	task: Task,
	binding: StandaloneVodAnalysisPendingBinding,
) {
	const job = await readStandaloneEncoding(deps, task, binding);
	const log = stepLogSchema.safeParse(job.stepLog);
	assertBinding(log.success);
	const start = log.data.find(
		(entry) => entry.kind === "START_ENCODING" && entry.status === "DONE",
	);
	if (!start) {
		assertBinding(
			job.status === "DRAFT" ||
				job.status === "QUEUED" ||
				job.status === "RUNNING" ||
				job.status === "ERROR",
		);
		return null;
	}
	const scoped = (step: string, kind: string) => {
		const entry = log.data.find((entry) => entry.step === step);
		assertBinding(
			entry?.kind === kind &&
				entry.status === "DONE" &&
				entry.resourceId &&
				entry.resourceAccount?.id === binding.accountId &&
				entry.resourceAccount.version === binding.scopeVersion,
		);
		return { id: entry.resourceId, payload: entry.payload };
	};
	const encodingStep = start.refs.encodingId;
	assertBinding(
		typeof encodingStep === "string" &&
			startWitnessSchema.safeParse(start.response).success,
	);
	const encoding = scoped(encodingStep, "CREATE_ENCODING");
	const inputStep = `input:${binding.source.inputKey}`;
	const input = scoped(inputStep, `CREATE_INPUT_${binding.source.kind}`);
	const output = scoped(
		`output:${binding.destination.outputKey}`,
		`CREATE_OUTPUT_${binding.destination.kind}`,
	);
	assertBinding(
		input.payload.credentialId === binding.source.credentialId &&
			input.payload.bucketName === binding.source.bucket &&
			output.payload.credentialId === binding.destination.credentialId &&
			output.payload.bucketName === binding.destination.bucket,
	);
	const captured = log.data.find(
		(entry) =>
			entry.kind === "CREATE_INGEST_INPUT_STREAM" &&
			entry.status === "DONE" &&
			entry.refs.encodingId === encodingStep &&
			entry.refs.inputId === inputStep &&
			typeof entry.response === "object" &&
			entry.response != null &&
			("inputReceiptId" in entry.response ||
				"providerInputId" in entry.response),
	);
	if (captured) {
		const ids = providerCaptureSchema.safeParse(captured.response).data;
		assertBinding(
			ids &&
				captured.resourceAccount?.id === binding.accountId &&
				captured.resourceAccount.version === binding.scopeVersion &&
				typeof captured.payload.inputPath === "string" &&
				vodClipObjectKey(captured.payload.inputPath) === binding.source.key &&
				captured.payload.selectionMode === "VIDEO_RELATIVE" &&
				captured.payload.position === 0,
		);
		const receipt = await deps.prisma.libraryEvidenceReceipt.findFirst({
			where: {
				id: ids.inputReceiptId,
				organizationId: deps.organizationId,
				jobId: binding.encodingJobId,
				encodingId: encoding.id,
				kind: "INPUT_CAPTURE",
			},
		});
		const proof = pinnedInputCaptureSchema.safeParse(receipt?.proof).data;
		assertBinding(
			receipt &&
				proof &&
				receipt.proofHash === hashEditingEvidence(receipt.proof) &&
				proof.organizationId === deps.organizationId &&
				proof.jobId === binding.encodingJobId &&
				proof.encodingId === encoding.id &&
				// START can persist a manifest timing fallback. The bound
				// ingress step still names the exact pre-START capture.
				captured.step === `ingest:${proof.ingestKey}` &&
				proof.storage.credentialId === binding.source.credentialId &&
				proof.storage.bucket === binding.source.bucket &&
				proof.storage.key === binding.source.key,
		);
		return {
			inputId: ids.providerInputId,
			outputId: output.id,
			captureReceiptId: ids.inputReceiptId,
			captureExpiresAt: proof.expiresAt,
		};
	}
	return { inputId: input.id, outputId: output.id };
}

function directParentMatches(task: Task, parent: Task) {
	return (
		task.encodingJobId === parent.encodingJobId &&
		(!task.contentId ||
			!parent.contentId ||
			(task.contentId === parent.contentId &&
				task.contentRevisionId === parent.contentRevisionId))
	);
}

async function releaseWaitingTask(deps: Dependencies, task: Task, save: Save) {
	const parsed = standaloneVodAnalysisPendingBindingSchema.safeParse(
		task.binding,
	);
	assertBinding(
		parsed.success &&
			task.encodingJobId === parsed.data.encodingJobId &&
			task.outputCredentialId === parsed.data.destination.credentialId,
	);
	const pending = parsed.data;
	if (task.state === "WAITING_FOR_ENCODING") {
		assertBinding(task.kind === "ANALYSIS");
		const ids = await encodingResources(deps, task, pending);
		if (!ids) return;
		const bound = vodClipBindingSchema.safeParse({
			...pending,
			source: {
				...pending.source,
				id: ids.inputId,
				...(ids.captureReceiptId && { captureReceiptId: ids.captureReceiptId }),
			},
			destination: { ...pending.destination, id: ids.outputId },
		});
		assertBinding(bound.success);
		await save({ state: "QUEUED", binding: bound.data });
		return;
	}
	assertBinding(
		task.kind === "CLIP" && task.analysisTaskId && pending.renderSource,
	);
	const parent = await deps.prisma.vodClipOperation.findFirst({
		where: {
			id: task.analysisTaskId,
			organizationId: task.organizationId,
			encodingJobId: pending.encodingJobId,
			kind: "ANALYSIS",
		},
	});
	assertBinding(parent && directParentMatches(task, parent));
	if (parent.state === "FAILED" || parent.state === "FINISHED") {
		await save({ state: "FAILED" });
		return;
	}
	if (parent.state !== "READY") return;
	const bound = vodClipBindingSchema.safeParse(parent.binding);
	assertBinding(
		parent.providerId &&
			bound.success &&
			isStandaloneVodAnalysisBinding(bound.data) &&
			preparedSchema.safeParse(parent.preparedSource).success &&
			standaloneVodAnalysisMetadataSchema.safeParse(parent.analysisMetadata)
				.success,
	);
	const { source, destination, ...fields } = bound.data;
	const {
		id: inputId,
		captureReceiptId: _captureReceiptId,
		...sourcePending
	} = source;
	const { id: outputId, ...destinationPending } = destination;
	assertBinding(
		inputId &&
			outputId &&
			hashEditingEvidence(pending) ===
				hashEditingEvidence({
					...fields,
					source: sourcePending,
					destination: destinationPending,
				}),
	);
	await save({ state: "QUEUED", binding: bound.data });
}

async function head(
	deps: Dependencies,
	locator: { credentialId: string; bucket: string; key: string },
) {
	const browser = await deps.browserFor(locator.credentialId);
	try {
		assertBinding(browser.headObject);
		const result = await browser.headObject({
			bucket: locator.bucket,
			key: locator.key,
		});
		return vodClipObjectIdentitySchema.parse(result);
	} finally {
		browser.dispose?.();
	}
}

async function verifyAnalysisInput(
	deps: Dependencies,
	api: VodClipProvider,
	task: Task,
	binding: VodClipBinding,
) {
	const { destination } = binding;
	if (isStandaloneVodAnalysisBinding(binding)) {
		const verifyIds = async (bound: StandaloneVodAnalysisBinding) => {
			const ids = await encodingResources(deps, task, bound);
			assertBinding(
				ids?.inputId === bound.source.id &&
					ids.outputId === bound.destination.id &&
					ids.captureReceiptId === bound.source.captureReceiptId &&
					(ids.captureExpiresAt === undefined ||
						ids.captureExpiresAt * 1000 >
							(deps.now?.().getTime() ?? Date.now())),
			);
		};
		await verifyIds(binding);
		const [matchesInput, outputBucket] = await Promise.all([
			binding.source.captureReceiptId
				? verifyCaptureGateway(deps, api, binding.source.id)
				: api
						.readBucket("inputs", binding.source.kind, binding.source.id)
						.then((bucket) => bucket === binding.source.bucket),
			api.readBucket("outputs", destination.kind, destination.id),
		]);
		assertBinding(matchesInput && outputBucket === destination.bucket);
		return async () => {
			await verifyIds(binding);
			const currentApi = await deps.providerFor(binding);
			assertBinding(currentApi);
			return currentApi;
		};
	}
	assertBinding(task.contentId);
	const { source } = binding;
	assertBinding(source.gatewayOrigin === deps.captureGatewayOrigin);
	const capture = await resolveVodClipCapturedInput({
		prisma: deps.prisma,
		organizationId: deps.organizationId,
		contentId: task.contentId,
		contentRevisionId: binding.contentRevisionId,
		accountId: binding.accountId,
		scopeVersion: binding.scopeVersion,
		now: deps.now?.(),
	});
	assertBinding(
		capture &&
			capture.receiptId === source.receiptId &&
			capture.providerInputId === source.id &&
			hashEditingEvidence(capture.proof) === source.proofHash,
	);
	const checkLifetime = () =>
		assertBinding(
			capture.proof.expiresAt * 1000 > (deps.now?.().getTime() ?? Date.now()),
		);
	checkLifetime();
	const target = new URL(source.gatewayOrigin);
	const [input, outputBucket] = await Promise.all([
		api.readHttpsInputTarget(source.id),
		api.readBucket("outputs", destination.kind, destination.id),
	]);
	assertBinding(
		input.host.toLowerCase() === target.hostname &&
			(input.port ?? 443) === Number(target.port || 443) &&
			outputBucket === destination.bucket,
	);
	return async () => {
		checkLifetime();
		return api;
	};
}

async function verifyCaptureGateway(
	deps: Dependencies,
	api: VodClipProvider,
	inputId: string,
) {
	assertBinding(deps.captureGatewayOrigin);
	const target = new URL(deps.captureGatewayOrigin);
	const input = await api.readHttpsInputTarget(inputId);
	return (
		input.host.toLowerCase() === target.hostname &&
		(input.port ?? 443) === Number(target.port || 443)
	);
}

async function assertNewWorkAllowed(deps: Dependencies) {
	assertBinding(!deps.allowNewWork || (await deps.allowNewWork()));
}

// Only classify a response from the write itself. A missing input or a
// failed readback is not proof of a rejected write. Lost responses retain
// the durable STARTING/CREATING claimant and must never cause a redispatch.
async function dispatchVodWrite<T>(dispatch: () => Promise<T>, save: Save) {
	try {
		return await dispatch();
	} catch (error) {
		if (
			!(error instanceof VodClipProviderError) ||
			!(error.status === 404 || error.status === 405 || error.status === 422)
		)
			throw error;
		await save({ state: "FAILED" });
		return null;
	}
}

async function advanceAnalysis(
	deps: Dependencies,
	api: VodClipProvider,
	task: Task,
	binding: VodClipBinding,
	save: Save,
) {
	const output = analysisOutput(task.id, binding);
	const direct = isStandaloneVodAnalysisBinding(binding);
	if (task.state === "QUEUED") {
		const checkDispatch = await verifyAnalysisInput(deps, api, task, binding);
		const dispatch = await checkDispatch();
		await assertNewWorkAllowed(deps);
		const analysis = await attemptVodClipCreate(
			(patch) => save(patch, direct ? binding : undefined),
			() =>
				dispatchVodWrite(
					() =>
						dispatch.createAnalysis(
							vodClipAnalysisPayload({
								name: analysisName(task.id),
								inputId: binding.source.id,
								inputPath: analysisInputPath(binding),
								output,
								...(direct && {
									filename: STANDALONE_VOD_ANALYSIS_FILENAME,
									renderSource: binding.renderSource,
								}),
							}),
						),
					save,
				),
		);
		if (!analysis || !matchingAnalysis(analysis, task.id, binding, true))
			return;
		await save({
			state: "START_PENDING",
			providerId: analysis.analysisId,
			providerEncodingId: analysis.encodingId,
		});
		return;
	}
	if (
		task.state === "CREATING" ||
		(task.state === "UNCERTAIN" && !task.providerId)
	) {
		const match = await reconcileVodClipTask(api, task, binding);
		if (match) await save(match);
		return;
	}
	assertBinding(task.providerId && task.providerEncodingId);
	const current = await api.analysis(task.providerId);
	assertBinding(
		current.encodingId === task.providerEncodingId &&
			matchingAnalysis(current, task.id, binding, true),
	);
	if (current.status === "CREATED") {
		if (task.state !== "START_PENDING") return;
		const checkDispatch = await verifyAnalysisInput(deps, api, task, binding);
		const dispatch = await checkDispatch();
		await assertNewWorkAllowed(deps);
		// START_PENDING comes from a known successful create with explicit HLS
		// outputs, or recovery with exact destination readback. A GET can
		// omit unresolved outputs, but any reported destination must match.
		await save({ state: "STARTING" }, direct ? binding : undefined);
		const providerId = task.providerId;
		const started = await dispatchVodWrite(
			() => dispatch.startAnalysis(providerId),
			save,
		);
		if (!started) return;
		if (started.status === "ERROR" || started.status === "CANCELED") {
			if (
				started.encodingId === task.providerEncodingId &&
				started.origin === "STANDALONE"
			)
				await save({ state: "FAILED" });
			return;
		}
		if (
			started.encodingId === task.providerEncodingId &&
			started.origin === "STANDALONE" &&
			started.status !== "CREATED"
		)
			await save({ state: "RUNNING" });
		return;
	}
	if (current.status === "ERROR" || current.status === "CANCELED") {
		await save({ state: "FAILED" });
		return;
	}
	if (task.state !== "RUNNING") await save({ state: "RUNNING" });
	if (current.status !== "FINISHED" || current.assetDescriptionReady !== true)
		return;
	const needsRenderSource = !direct || binding.renderSource;
	const renderKey = vodClipObjectKey(current.renderSourceFilePath ?? "");
	if (needsRenderSource) {
		if (!current.renderSourceFilePath) return;
		if (!renderKey?.startsWith(`${output.prefix}/source/`)) {
			await save({ state: "FAILED" });
			return;
		}
	}
	const destination = binding.destination;
	assertBinding(
		(await api.readBucket("outputs", destination.kind, destination.id)) ===
			destination.bucket,
	);
	const metadataKey = `${output.prefix}/analysis/${STANDALONE_VOD_ANALYSIS_FILENAME}`;
	const [metadataIdentity, renderIdentity] = await Promise.all([
		direct ? head(deps, { ...destination, key: metadataKey }) : null,
		needsRenderSource && renderKey
			? head(deps, { ...destination, key: renderKey })
			: null,
	]);
	if (metadataIdentity?.size === 0) return;
	await save({
		state: needsRenderSource ? "READY" : "FINISHED",
		...(metadataIdentity && {
			analysisMetadata: { key: metadataKey, identity: metadataIdentity },
		}),
		...(renderKey &&
			renderIdentity && {
				preparedSource: { key: renderKey, identity: renderIdentity },
			}),
	});
}

async function readPages<T>(
	checkpoint: Checkpoint,
	read: (offset: number) => Promise<{ items: T[]; totalCount: number }>,
	observe?: (page: T[]) => Promise<void>,
): Promise<{ items: T[]; complete: boolean }> {
	const items: T[] = [];
	let total: number | undefined;
	for (let offset = 0; offset < 500; offset += 100) {
		await checkpoint();
		// Failed or partial reads cannot prove absence. Keep lease failures
		// separate so a stale worker stops immediately.
		const page = await read(offset).catch(() => null);
		if (!page) break;
		items.push(...page.items);
		if (page.items.length) await observe?.(page.items);
		if (total !== undefined && total !== page.totalCount) break;
		total = page.totalCount;
		if (items.length === total) return { items, complete: true };
		if (page.items.length !== 100 || items.length > total) break;
	}
	return { items, complete: false };
}

async function collectRenders(
	deps: Dependencies,
	api: VodClipProvider,
	parentId: string,
	jobId: string,
	clips: Awaited<ReturnType<VodClipProvider["clips"]>>["items"],
	recorded: VodClipDelivery[],
	output: ReturnType<typeof clipOutput>,
	binding: VodClipBinding,
	checkpoint: Checkpoint,
) {
	if (!clips.length) return { allInitial: false, results: recorded };
	await checkpoint();
	const results = new Map(recorded.map((render) => [render.renderId, render]));
	const browser = await deps
		.browserFor(binding.destination.credentialId)
		.catch(() => null);
	if (!browser) return { allInitial: false, results: recorded };
	let allInitial = true;
	try {
		assertBinding(browser.headObject);
		for (const clip of clips) {
			const { items: renders, complete } = await readPages(
				checkpoint,
				(offset) => api.renders(parentId, jobId, clip.clipId, offset),
			);
			let foundInitial = false;
			for (const render of renders) {
				if (!render.mediaReady) continue;
				const keys = render.deliveries
					.map((item) => deliveredVodClipKey(item, output))
					.filter((key): key is string => key !== null);
				if (keys.length !== 1) continue;
				const key = keys[0];
				if (!key) continue;
				await checkpoint();
				try {
					const identity = vodClipObjectIdentitySchema.parse(
						await browser.headObject({
							bucket: binding.destination.bucket,
							key,
						}),
					);
					if (
						render.sizeInBytes !== undefined &&
						identity.size !== render.sizeInBytes
					)
						continue;
					const prior = results.get(render.renderId);
					if (
						prior &&
						(prior.clipId !== clip.clipId ||
							prior.key !== key ||
							!sameVersion(prior.identity, identity))
					)
						continue;
					foundInitial ||=
						render.renderId === clip.initialRenderId &&
						render.kind === "INITIAL";
					if (!prior)
						results.set(render.renderId, {
							renderId: render.renderId,
							clipId: clip.clipId,
							title: clip.title ?? "",
							kind: render.kind,
							width: render.width,
							height: render.height,
							durationInSeconds: render.durationInSeconds,
							key,
							identity,
						});
				} catch {
					// Delivery can be reported before this application's credential can read it.
				}
			}
			// An incomplete read cannot establish success, but any verified
			// media and the remaining clips are still worth collecting.
			allInitial &&= complete && foundInitial;
		}
		return { allInitial, results: [...results.values()] };
	} finally {
		browser.dispose?.();
	}
}

async function advanceClip(
	deps: Dependencies,
	api: VodClipProvider,
	task: Task,
	binding: VodClipBinding,
	save: Save,
	checkpoint: Checkpoint,
) {
	assertBinding(task.analysisTaskId && task.prompt && task.subtitles !== null);
	const direct = isStandaloneVodAnalysisBinding(binding);
	const parent = await deps.prisma.vodClipOperation.findFirst({
		where: {
			id: task.analysisTaskId,
			organizationId: task.organizationId,
			...(direct
				? { encodingJobId: binding.encodingJobId }
				: {
						contentId: task.contentId,
						contentRevisionId: task.contentRevisionId,
					}),
			kind: "ANALYSIS",
			state: "READY",
		},
	});
	assertBinding(
		parent?.providerId && (!direct || directParentMatches(task, parent)),
	);
	const parentId = parent.providerId;
	const output = clipOutput(task.id, binding);
	if (task.state === "QUEUED") {
		const prepared = preparedSchema.parse(parent.preparedSource);
		const parentBinding = vodClipBindingSchema.parse(parent.binding);
		assertBinding(
			parentBinding.accountId === binding.accountId &&
				parentBinding.scopeVersion === binding.scopeVersion &&
				parentBinding.destination.id === binding.destination.id &&
				(!direct ||
					hashEditingEvidence(parentBinding) === hashEditingEvidence(binding)),
		);
		const [bucket, identity] = await Promise.all([
			api.readBucket("outputs", binding.destination.kind, output.id),
			head(deps, { ...binding.destination, key: prepared.key }),
		]);
		assertBinding(
			bucket === binding.destination.bucket &&
				sameVersion(prepared.identity, identity),
		);
		const prompt = task.prompt;
		const subtitles = task.subtitles;
		const fromEncoding =
			direct && task.requestKey === STANDALONE_VOD_ANALYSIS_REQUEST_KEY
				? binding
				: undefined;
		await assertNewWorkAllowed(deps);
		const job = await attemptVodClipCreate(
			(patch) => save(patch, fromEncoding),
			() =>
				dispatchVodWrite(
					() => api.createClipJob(parentId, { prompt, subtitles, output }),
					save,
				),
		);
		if (job) await save({ state: "RUNNING", providerId: job.clippingJobId });
		return;
	}
	if (
		task.state === "CREATING" ||
		(task.state === "UNCERTAIN" && !task.providerId)
	) {
		const match = await reconcileVodClipTask(api, task, binding, parentId);
		if (match) await save(match);
		return;
	}
	assertBinding(task.providerId);
	await checkpoint();
	const job = await api.clipJob(parentId, task.providerId);
	assertBinding(
		job.mode === "PROMPTED_CLIPS" &&
			job.outputs.length === 1 &&
			job.outputs.every((item) => vodClipOutputMatches(item, output)),
	);
	const wait =
		task.deliveryWait == null
			? undefined
			: deliveryWaitSchema.parse(task.deliveryWait);
	if (job.status === "QUEUED" || job.status === "RUNNING") {
		if (wait?.since != null)
			await save({ deliveryWait: { ...wait, since: null } });
		return;
	}

	const nowMs = () => deps.now?.().getTime() ?? Date.now();
	const recorded = z.array(vodClipDeliverySchema).parse(task.renders);
	const observed = new Set([
		...(wait?.clipIds ?? []),
		...recorded.map((r) => r.clipId),
	]);
	let startedAt = recorded.length && !wait?.clipIds.length ? null : wait?.since;
	const { items: clips, complete: listingComplete } = await readPages(
		checkpoint,
		(offset) => api.clips(parentId, job.clippingJobId, offset),
		async (page) => {
			// Commit positive evidence under the lease before requesting another
			// page. Only the first clip replaces a previous empty-list timer.
			const at = nowMs();
			if (!observed.size || startedAt == null || startedAt > at) startedAt = at;
			for (const clip of page) observed.add(clip.clipId);
			if (observed.size <= 500)
				await save({
					deliveryWait: { since: startedAt, clipIds: [...observed] },
				});
		},
	);
	if (observed.size > 500) {
		await save({ state: "FAILED" });
		return;
	}
	const at = nowMs();
	if (!listingComplete && !clips.length) {
		if (
			job.status !== "FINISHED" ||
			(startedAt != null &&
				observed.size > 0 &&
				at - startedAt >= DELIVERY_GRACE_MS)
		)
			await save({ state: "FAILED" });
		return;
	}

	const listed = new Set(clips.map(({ clipId }) => clipId));
	const since = startedAt == null || startedAt > at ? at : startedAt;
	if (!clips.length)
		await save({ deliveryWait: { since, clipIds: [...observed] } });
	const { results, allInitial } = await collectRenders(
		deps,
		api,
		parentId,
		job.clippingJobId,
		clips,
		recorded,
		output,
		binding,
		checkpoint,
	);
	const complete =
		listingComplete &&
		allInitial &&
		listed.size === clips.length &&
		listed.size === observed.size;
	const elapsed = nowMs() - since;
	let state: "FINISHED" | "RUNNING" | "FAILED" = "RUNNING";
	if (job.status !== "FINISHED") state = "FAILED";
	else if (complete || (observed.size === 0 && elapsed >= EMPTY_LIST_GRACE_MS))
		state = "FINISHED";
	else if (elapsed >= DELIVERY_GRACE_MS) state = "FAILED";
	await save({
		state,
		renders: JSON.parse(JSON.stringify(results)) as Prisma.InputJsonValue,
	});
}

export function createVodClippingSweep(deps: Dependencies) {
	const now = deps.now ?? (() => new Date());
	return async function sweep() {
		const time = now();
		const due = {
			organizationId: deps.organizationId,
			state: { in: [...ACTIVE_VOD_CLIP_STATES] },
			availableAt: { lte: time },
			OR: [{ leaseUntil: null }, { leaseUntil: { lte: time } }],
		};
		const rows = await deps.prisma.vodClipOperation.findMany({
			where: due,
			orderBy: [{ availableAt: "asc" }, { id: "asc" }],
			take: 5,
		});
		for (const row of rows) {
			const leaseToken = randomUUID();
			const where = {
				id: row.id,
				organizationId: deps.organizationId,
				leaseToken,
			};
			const owned = (time: Date) => ({
				...where,
				leaseUntil: { gt: time },
			});
			const claim = await deps.prisma.vodClipOperation.updateMany({
				where: { ...due, id: row.id, state: row.state },
				data: { leaseToken, leaseUntil: new Date(now().getTime() + LEASE_MS) },
			});
			if (claim.count !== 1) continue;
			const save: Save = async (data, startedFrom) => {
				const persist = async (
					client: AppPrismaClient | AppTransactionClient,
				) => {
					const time = now();
					const leaseUntil = new Date(time.getTime() + LEASE_MS);
					const result = await client.vodClipOperation.updateMany({
						where: owned(time),
						data: { ...data, leaseUntil },
					});
					if (result.count !== 1) throw new Error("VOD clip lease changed");
					return leaseUntil;
				};
				const expiry = startedFrom
					? await deps.prisma.$transaction(async (tx) => {
							await lockStandaloneDispatch(
								tx,
								deps.organizationId,
								startedFrom,
							);
							return persist(tx);
						})
					: await persist(deps.prisma);
				if (expiry <= now()) throw new Error("VOD clip lease changed");
			};
			// Remote reads are individually bounded. Renew their claim before each
			// read so a long collection can finish without a second worker taking over.
			const checkpoint = () => save({});
			try {
				assertBinding(row.organizationId === deps.organizationId);
				if (
					row.state === "WAITING_FOR_ENCODING" ||
					row.state === "WAITING_FOR_ANALYSIS"
				) {
					await releaseWaitingTask(deps, row, save);
					continue;
				}
				const longUnconfirmed =
					(row.state === "CREATING" || row.state === "STARTING") &&
					time.getTime() - row.createdAt.getTime() >= UNCERTAIN_AFTER_MS;
				const task = longUnconfirmed ? { ...row, state: "UNCERTAIN" } : row;
				if (longUnconfirmed) await save({ state: task.state });
				const parsed = vodClipBindingSchema.safeParse(row.binding);
				assertBinding(
					parsed.success &&
						(isStandaloneVodAnalysisBinding(parsed.data)
							? row.encodingJobId === parsed.data.encodingJobId &&
								row.outputCredentialId === parsed.data.destination.credentialId
							: row.contentRevisionId === parsed.data.contentRevisionId),
				);
				const binding = parsed.data;
				const api = await deps.providerFor(binding);
				assertBinding(api);
				if (row.kind === "ANALYSIS")
					await advanceAnalysis(deps, api, task, binding, save);
				else await advanceClip(deps, api, task, binding, save, checkpoint);
			} catch (error) {
				if (error instanceof InvalidVodClipBinding) {
					const beforeDispatch =
						row.state === "QUEUED" ||
						row.state === "START_PENDING" ||
						row.state === "WAITING_FOR_ENCODING" ||
						row.state === "WAITING_FOR_ANALYSIS";
					await deps.prisma.vodClipOperation.updateMany({
						where: owned(now()),
						data: { state: beforeDispatch ? "FAILED" : "UNCERTAIN" },
					});
				}
				// Reconciliation never repeats an unconfirmed provider write.
			} finally {
				const time = now();
				await deps.prisma.vodClipOperation.updateMany({
					where: owned(time),
					data: {
						leaseToken: null,
						leaseUntil: null,
						availableAt: new Date(time.getTime() + POLL_MS),
					},
				});
			}
		}
	};
}
