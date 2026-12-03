import { randomUUID } from "node:crypto";
import {
	type createVodClipClient,
	deliveredVodClipKey,
	hashEditingEvidence,
	inputCaptureContentPath,
	type VodClipAnalysis,
	type VodClipBinding,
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
	type Prisma,
	resolveVodClipCapturedInput,
} from "@bitovp/db";
import type { ObjectIdentity, ObjectStorageBrowser } from "@bitovp/storage";
import { z } from "zod";

export type VodClipProvider = ReturnType<typeof createVodClipClient>;
type Task = Prisma.VodClipOperationGetPayload<Record<never, never>>;
type ReceiptUpdate = Prisma.VodClipOperationUpdateManyMutationInput;
type Save = (patch: ReceiptUpdate) => Promise<void>;
type Checkpoint = () => Promise<void>;
const ACTIVE = [
	"QUEUED",
	"CREATING",
	"START_PENDING",
	"STARTING",
	"RUNNING",
	"UNCERTAIN",
];
const LEASE_MS = 120_000;
const POLL_MS = 10_000;
const UNCERTAIN_AFTER_MS = 5 * 60_000;
const preparedSchema = z.strictObject({
	key: z.string(),
	identity: vodClipObjectIdentitySchema,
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

function matchingAnalysis(
	analysis: VodClipAnalysis,
	id: string,
	binding: VodClipBinding,
	confirmedId = false,
) {
	const output = analysisOutput(id, binding);
	const inputPath = inputCaptureContentPath(binding.source.receiptId);
	return (
		analysis.origin === "STANDALONE" &&
		(analysis.name === analysisName(id) ||
			(confirmedId && analysis.name === undefined)) &&
		(analysis.inputId === binding.source.id ||
			(confirmedId && analysis.inputId === undefined)) &&
		(analysis.inputPath === undefined
			? confirmedId
			: analysis.inputPath === inputPath ||
				analysis.inputPath === inputPath.slice(1)) &&
		(analysis.renderSource === undefined
			? confirmedId
			: vodClipOutputMatches(analysis.renderSource, {
					...output,
					prefix: `${output.prefix}/source`,
				}))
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
	now?: () => Date;
};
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
	const { source, destination } = binding;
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
	return checkLifetime;
}

async function advanceAnalysis(
	deps: Dependencies,
	api: VodClipProvider,
	task: Task,
	binding: VodClipBinding,
	save: Save,
) {
	const output = analysisOutput(task.id, binding);
	if (task.state === "QUEUED") {
		const checkLifetime = await verifyAnalysisInput(deps, api, task, binding);
		const analysis = await attemptVodClipCreate(save, () => {
			checkLifetime();
			return api
				.createAnalysis(
					vodClipAnalysisPayload({
						name: analysisName(task.id),
						inputId: binding.source.id,
						inputPath: inputCaptureContentPath(binding.source.receiptId),
						output,
					}),
				)
				.catch(async (error: unknown) => {
					if (!(error instanceof VodClipProviderError) || error.status !== 422)
						throw error;
					// This validation response confirms the create had no effect.
					await save({ state: "FAILED" });
					return null;
				});
		});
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
		const checkLifetime = await verifyAnalysisInput(deps, api, task, binding);
		await save({ state: "STARTING" });
		checkLifetime();
		const started = await api.startAnalysis(task.providerId);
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
	if (
		current.status !== "FINISHED" ||
		current.assetDescriptionReady !== true ||
		!current.renderSourceFilePath
	)
		return;
	const key = vodClipObjectKey(current.renderSourceFilePath);
	if (!key?.startsWith(`${output.prefix}/source/`)) {
		await save({ state: "FAILED" });
		return;
	}
	const destination = binding.destination;
	assertBinding(
		(await api.readBucket("outputs", destination.kind, destination.id)) ===
			destination.bucket,
	);
	const identity = await head(deps, {
		...binding.destination,
		key,
	});
	await save({ state: "READY", preparedSource: { key, identity } });
}

async function readPages<T>(
	checkpoint: Checkpoint,
	read: (offset: number) => Promise<{ items: T[]; totalCount: number }>,
): Promise<T[]> {
	const items: T[] = [];
	for (let offset = 0; offset < 500; offset += 100) {
		await checkpoint();
		const page = await read(offset);
		items.push(...page.items);
		if (offset + page.items.length >= page.totalCount) return items;
		if (page.items.length !== 100) break;
	}
	throw new Error("Incomplete VOD clip listing");
}

async function collectRenders(
	deps: Dependencies,
	api: VodClipProvider,
	parentId: string,
	jobId: string,
	task: Pick<Task, "id" | "renders">,
	binding: VodClipBinding,
	checkpoint: Checkpoint,
) {
	const clips = await readPages(checkpoint, (offset) =>
		api.clips(parentId, jobId, offset),
	);
	const output = clipOutput(task.id, binding);
	const recorded = z.array(vodClipDeliverySchema).parse(task.renders);
	const results = new Map(recorded.map((render) => [render.renderId, render]));
	await checkpoint();
	const browser = await deps.browserFor(binding.destination.credentialId);
	let allInitial = true;
	try {
		assertBinding(browser.headObject);
		for (const clip of clips) {
			const renders = await readPages(checkpoint, (offset) =>
				api.renders(parentId, jobId, clip.clipId, offset),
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
			allInitial &&= foundInitial;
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
	const parent = await deps.prisma.vodClipOperation.findFirst({
		where: {
			id: task.analysisTaskId,
			organizationId: task.organizationId,
			contentId: task.contentId,
			contentRevisionId: task.contentRevisionId,
			kind: "ANALYSIS",
			state: "READY",
		},
	});
	assertBinding(parent?.providerId);
	const parentId = parent.providerId;
	const output = clipOutput(task.id, binding);
	if (task.state === "QUEUED") {
		const prepared = preparedSchema.parse(parent.preparedSource);
		const parentBinding = vodClipBindingSchema.parse(parent.binding);
		assertBinding(
			parentBinding.accountId === binding.accountId &&
				parentBinding.scopeVersion === binding.scopeVersion &&
				parentBinding.destination.id === binding.destination.id,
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
		const job = await attemptVodClipCreate(save, () =>
			api.createClipJob(parentId, { prompt, subtitles, output }),
		);
		await save({ state: "RUNNING", providerId: job.clippingJobId });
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
	if (job.status === "QUEUED" || job.status === "RUNNING") return;
	const { results, allInitial } = await collectRenders(
		deps,
		api,
		parentId,
		job.clippingJobId,
		task,
		binding,
		checkpoint,
	);
	await save({
		state:
			job.status === "FINISHED"
				? allInitial
					? "FINISHED"
					: "RUNNING"
				: "FAILED",
		renders: JSON.parse(JSON.stringify(results)) as Prisma.InputJsonValue,
	});
}

export function createVodClippingSweep(deps: Dependencies) {
	const now = deps.now ?? (() => new Date());
	return async function sweep() {
		const time = now();
		const due = {
			organizationId: deps.organizationId,
			state: { in: ACTIVE },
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
			const save: Save = async (data) => {
				const time = now();
				const leaseUntil = new Date(time.getTime() + LEASE_MS);
				const result = await deps.prisma.vodClipOperation.updateMany({
					where: owned(time),
					data: { ...data, leaseUntil },
				});
				if (result.count !== 1 || leaseUntil <= now())
					throw new Error("VOD clip lease changed");
			};
			// Remote reads are individually bounded. Renew their claim before each
			// read so a long collection can finish without a second worker taking over.
			const checkpoint = () => save({});
			try {
				const longUnconfirmed =
					(row.state === "CREATING" || row.state === "STARTING") &&
					time.getTime() - row.createdAt.getTime() >= UNCERTAIN_AFTER_MS;
				const task = longUnconfirmed ? { ...row, state: "UNCERTAIN" } : row;
				if (longUnconfirmed) await save({ state: task.state });
				const parsed = vodClipBindingSchema.safeParse(row.binding);
				assertBinding(
					parsed.success &&
						row.organizationId === deps.organizationId &&
						row.contentRevisionId === parsed.data.contentRevisionId,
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
						row.state === "QUEUED" || row.state === "START_PENDING";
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
