import "server-only";
import { randomUUID } from "node:crypto";
import {
	type ClipMethodSetting,
	type ClipMethodSettingsView,
	clipMethodPatchSchema,
	clipMethodSettingSchema,
	configuredInputCaptureGatewayOrigin,
	createVodClipClient,
	hashEditingEvidence,
	isStandaloneVodAnalysisBinding,
	publicStorageDiagnostic,
	STANDALONE_VOD_ANALYSIS_REQUEST_KEY,
	VOD_CLIP_SETTING,
	type VodClipDestinationInput,
	type VodClipDestinationOptions,
	type VodClipReceiptView,
	type VodClipStorageKind,
	type VodClipWorkspaceView,
	vodClipBindingSchema,
	vodClipDeliveryBindingSchema,
	vodClipDeliverySchema,
	vodClipEnabled,
	vodClipGenerateRequestSchema,
	vodClipIdSchema,
	vodClipPrepareRequestSchema,
	vodClipStateSchema,
} from "@bitovp/core";
import {
	type AppTransactionClient,
	type Prisma,
	resolveVodClipCapturedInput,
} from "@bitovp/db";
import { z } from "zod";
import {
	passiveOrganizationBinding,
	requestOrganizationId,
} from "@/lib/passive-request";
import { writeAuditLog } from "./audit";
import { bitmovinClientFromBinding } from "./bitmovin";
import { getServerContext, type ServerContext } from "./context";
import {
	changedCreationSession,
	isCreateRequestUniqueConflict,
	lookupCreateRequest,
	recordCreateRequest,
} from "./create-request";
import { encodingIoReader } from "./encoding-io-catalogue";
import { isVodClipOutputCredentialConflict, jsonError } from "./http";
import {
	boundMediaUrl,
	EditingRequestError,
	editingRoute,
	json,
} from "./library-editing-common";
import { serveObjectDownload } from "./object-download";
import { serveObjectPreview } from "./object-preview";
import { readBoundedJson } from "./request-body";
import {
	standaloneVodAnalysisMetadataUrl,
	standaloneVodClipRequestHash,
} from "./standalone-vod-analysis";

type Task = Prisma.VodClipOperationGetPayload<Record<never, never>>;
type Store = Pick<AppTransactionClient, "appSetting">;
// The older app can read LOCAL but cannot use Bitmovin without a destination.
const CLIP_METHOD_SETTING_V2 = "library.vod-clip-method-v2";

export async function readClipMethod(store: Store): Promise<ClipMethodSetting> {
	const rows = await store.appSetting.findMany({
		where: { key: { in: [VOD_CLIP_SETTING, CLIP_METHOD_SETTING_V2] } },
		select: { key: true, value: true },
	});
	const row = rows.find(({ key }) => key === VOD_CLIP_SETTING);
	if (!row) return { method: "LOCAL", version: null };
	const decoded = clipMethodSettingSchema.safeParse(row.value);
	if (!decoded.success)
		throw new EditingRequestError(503, "CLIP_METHOD_SETTINGS_UNAVAILABLE");
	const legacy = decoded.data;
	if (legacy.method !== "LOCAL" || !legacy.version) return legacy;
	const policy = rows.find(({ key }) => key === CLIP_METHOD_SETTING_V2);
	const current = clipMethodSettingSchema.safeParse(policy?.value).data;
	// A save from v1.4.0 changes the original key's version during a rollback.
	return current?.method === "BITMOVIN" &&
		!("destination" in current) &&
		current.version === legacy.version
		? current
		: legacy;
}

export async function clipMethodPreferences(
	ctx: ServerContext,
): Promise<ClipMethodSettingsView> {
	return {
		...(await readClipMethod(ctx.prisma)),
		providerEnabled: vodClipEnabled(process.env),
	};
}

async function parseBody<T extends z.ZodType>(req: Request, schema: T) {
	const read = await readBoundedJson(req, 16 * 1024);
	if (read.tooLarge)
		throw new EditingRequestError(413, "CLIP_REQUEST_TOO_LARGE");
	return schema.parse(read.value);
}

function verifyWriter(ctx: ServerContext, ownerOnly = false) {
	const tenant = ctx.tenant;
	if (
		tenant &&
		!tenant.isImpersonating &&
		(tenant.role === "ADMIN" || (!ownerOnly && tenant.role === "OPERATOR"))
	)
		return;
	throw new EditingRequestError(403, "CLIP_WRITE_FORBIDDEN");
}

function requireVersion(current: ClipMethodSetting, expected: string | null) {
	if (current.version !== expected)
		throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
}

function credentialStorageKind(provider: string): VodClipStorageKind | null {
	if (provider === "AWS_S3") return "S3";
	if (provider === "GCS_SERVICE_ACCOUNT") return provider;
	return null;
}

async function verifyDestination(
	ctx: ServerContext,
	accountId: string,
	destination: VodClipDestinationInput,
) {
	const [account, credential] = await Promise.all([
		ctx.bitmovinAccounts.revealForEncoding(accountId),
		ctx.credentials.get(destination.credentialId),
	]);
	if (
		!account ||
		!credential ||
		credentialStorageKind(credential.provider) !== destination.kind
	)
		throw new EditingRequestError(422, "VOD_CLIP_DESTINATION_UNVERIFIED");
	const bucket = await createVodClipClient(account)
		.readBucket("outputs", destination.kind, destination.id)
		.catch(() => {
			throw new EditingRequestError(422, "VOD_CLIP_DESTINATION_UNVERIFIED");
		});
	return {
		scopeVersion: account.resourceScopeVersion,
		destination: { ...destination, bucket },
	};
}

export function patchClipMethod(req: Request) {
	return clipRoute(async () => {
		const ctx = await getServerContext();
		verifyWriter(ctx, true);
		const refused = changedCreationSession(req, ctx.tenant);
		if (refused) return refused;
		const input = await parseBody(req, clipMethodPatchSchema);
		const current = await readClipMethod(ctx.prisma);
		requireVersion(current, input.expectedVersion);
		let value: ClipMethodSetting = { method: "LOCAL", version: randomUUID() };
		const providerEnabled = vodClipEnabled(process.env);
		if (input.method === "BITMOVIN") {
			if (!providerEnabled)
				throw new EditingRequestError(409, "VOD_CLIP_API_UNAVAILABLE");
			value =
				"destination" in input
					? {
							method: "BITMOVIN",
							version: randomUUID(),
							accountId: input.accountId,
							...(await verifyDestination(
								ctx,
								input.accountId,
								input.destination,
							)),
						}
					: current.method === "BITMOVIN"
						? current
						: { method: "BITMOVIN", version: randomUUID() };
		}
		try {
			await ctx.prisma.$transaction(
				async (tx) => {
					requireVersion(await readClipMethod(tx), input.expectedVersion);
					const requiresEditorChoice =
						value.method === "BITMOVIN" && !("destination" in value);
					const legacy = requiresEditorChoice
						? { method: "LOCAL", version: value.version }
						: value;
					await tx.appSetting.upsert({
						where: { key: VOD_CLIP_SETTING },
						create: { key: VOD_CLIP_SETTING, value: legacy },
						update: { value: legacy },
					});
					if (requiresEditorChoice) {
						await tx.appSetting.upsert({
							where: { key: CLIP_METHOD_SETTING_V2 },
							create: { key: CLIP_METHOD_SETTING_V2, value },
							update: { value },
						});
					} else {
						await tx.appSetting.deleteMany({
							where: { key: CLIP_METHOD_SETTING_V2 },
						});
					}
				},
				{ isolationLevel: "Serializable" },
			);
		} catch (error) {
			if (isRetryConflict(error))
				throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
			throw error;
		}
		await writeAuditLog(
			ctx,
			{
				method: "PATCH",
				path: "/api/settings/clip-editing",
				statusCode: 200,
				response: { method: value.method },
			},
			req,
		);
		return { ...value, providerEnabled };
	});
}

export async function assertLocalClipMethod(store: Store) {
	if (!vodClipEnabled(process.env)) return;
	if ((await readClipMethod(store)).method !== "LOCAL")
		throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
}

function clipRoute(action: () => Promise<unknown>, status = 200) {
	return editingRoute(
		async () => {
			const result = await action();
			return result instanceof Response
				? result
				: Response.json(result, {
						status,
						headers: { "Cache-Control": "private, no-store" },
					});
		},
		status,
		{ allowUnavailable: "ARTIFACT_READ" },
	);
}
function isRetryConflict(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "P2002" || code === "P2034";
}

async function readContentRevision(ctx: ServerContext, id: string) {
	const content = await ctx.prisma.content.findUnique({
		where: { id },
		select: { id: true, revision: true, archived: true },
	});
	if (!content) throw new EditingRequestError(404, "CONTENT_NOT_FOUND");
	const current = await ctx.prisma.contentRevision.findFirst({
		where: { contentId: id, revision: content.revision },
		select: { id: true, source: { select: { accountId: true } } },
	});
	if (!current)
		throw new EditingRequestError(404, "CONTENT_REVISION_NOT_FOUND");
	return { content, current };
}

type LibraryVersion = Awaited<ReturnType<typeof readContentRevision>>;
type ClipSourceScope = { accountId: string; scopeVersion: string };

async function readSourceScope(ctx: ServerContext, version: LibraryVersion) {
	const accountId = version.current.source.accountId;
	if (!accountId) return null;
	const account = await ctx.bitmovinAccounts.get(accountId);
	return account
		? {
				accountId,
				scopeVersion: account.resourceScopeVersion,
				accountName: account.label,
			}
		: null;
}

function defaultDestination(
	settings: ClipMethodSetting,
	scope: ClipSourceScope,
) {
	return settings.method === "BITMOVIN" &&
		"destination" in settings &&
		settings.accountId === scope.accountId &&
		settings.scopeVersion === scope.scopeVersion
		? settings.destination
		: null;
}

async function readEligibleInput(
	ctx: ServerContext,
	{ content, current }: LibraryVersion,
	scope: ClipSourceScope,
) {
	const gatewayOrigin = configuredInputCaptureGatewayOrigin(process.env);
	if (!gatewayOrigin) return null;
	const capture = await resolveVodClipCapturedInput({
		prisma: ctx.prisma,
		organizationId: requestOrganizationId(ctx),
		contentId: content.id,
		contentRevisionId: current.id,
		accountId: scope.accountId,
		scopeVersion: scope.scopeVersion,
	});
	return capture ? { capture, gatewayOrigin } : null;
}

const outputPageSchema = z.object({
	items: z
		.array(
			z.object({
				id: vodClipIdSchema,
				name: z.string().nullish(),
				bucketName: z.string().min(1).max(255),
			}),
		)
		.max(100),
	totalCount: z.int().nonnegative(),
});
const outputResponseSchema = z.object({
	status: z.literal("SUCCESS"),
	data: z.object({ result: outputPageSchema }),
});

async function listOutputChoices(
	account: NonNullable<
		Awaited<ReturnType<ServerContext["bitmovinAccounts"]["revealForEncoding"]>>
	>,
	kind: VodClipStorageKind,
	signal: AbortSignal,
) {
	let observedPage: unknown;
	const api = bitmovinClientFromBinding(
		account,
		signal,
		async (_url, response) => {
			// The SDK normalizes missing items to an empty list.
			if (response.ok) observedPage = await response.clone().json();
		},
		undefined,
		"error",
	);
	const reader = encodingIoReader(
		"outputs",
		kind === "S3" ? "s3" : "gcs-service-account",
	);
	if (!reader)
		throw new EditingRequestError(503, "VOD_CLIP_DESTINATION_UNAVAILABLE");
	const options = new Map<
		string,
		VodClipDestinationOptions["outputs"][number]
	>();
	let offset = 0;
	for (;;) {
		signal.throwIfAborted();
		observedPage = undefined;
		await reader.list(api, { offset, limit: 100 });
		const page = outputResponseSchema.parse(observedPage).data.result;
		for (const item of page.items)
			options.set(item.id, {
				id: item.id,
				kind,
				bucket: item.bucketName,
				label:
					publicStorageDiagnostic(item.name ?? "")
						.trim()
						.slice(0, 240) || item.bucketName,
			});
		offset += page.items.length;
		if (
			options.size !== offset ||
			(page.items.length === 0 && offset < page.totalCount)
		)
			throw new EditingRequestError(502, "VOD_CLIP_DESTINATION_UNAVAILABLE");
		if (offset >= page.totalCount) return [...options.values()];
	}
}

export function listVodClipDestinations(req: Request, id: string) {
	return clipRoute(async (): Promise<VodClipDestinationOptions> => {
		const ctx = await getServerContext();
		verifyWriter(ctx);
		assertClipOrganization(req, ctx);
		requireProvider(await readClipMethod(ctx.prisma));
		const version = await readContentRevision(ctx, id);
		const scope = await readSourceScope(ctx, version);
		if (
			version.content.archived ||
			!scope ||
			!(await readEligibleInput(ctx, version, scope))
		)
			throw new EditingRequestError(422, "VOD_CLIP_SOURCE_UNVERIFIED");
		const account = await ctx.bitmovinAccounts.revealForEncoding(
			scope.accountId,
		);
		if (!account || account.resourceScopeVersion !== scope.scopeVersion)
			throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
		const signal = AbortSignal.any([req.signal, AbortSignal.timeout(15_000)]);
		const credentials = (await ctx.credentials.list()).flatMap((credential) => {
			const kind = credentialStorageKind(credential.provider);
			return kind ? [{ id: credential.id, label: credential.label, kind }] : [];
		});
		const kinds = [...new Set(credentials.map(({ kind }) => kind))];
		const outputs = (
			await Promise.all(
				kinds.map((kind) => listOutputChoices(account, kind, signal)),
			).catch(() => {
				throw new EditingRequestError(502, "VOD_CLIP_DESTINATION_UNAVAILABLE");
			})
		).flat();
		return { accountName: scope.accountName, outputs, credentials };
	});
}

function taskView(ctx: ServerContext, task: Task): VodClipReceiptView {
	const renders = z.array(vodClipDeliverySchema).safeParse(task.renders);
	return {
		id: task.id,
		kind: task.kind === "ANALYSIS" ? "ANALYSIS" : "CLIP",
		state: vodClipStateSchema.parse(task.state),
		createdAt: task.createdAt.toISOString(),
		analysisTaskId: task.analysisTaskId,
		metadataUrl:
			task.kind === "ANALYSIS" &&
			task.encodingJobId &&
			task.requestKey === STANDALONE_VOD_ANALYSIS_REQUEST_KEY
				? standaloneVodAnalysisMetadataUrl(ctx, task.encodingJobId, task)
				: undefined,
		renders: (renders.success ? renders.data : []).map(
			({ key: _key, identity: _identity, ...render }) => {
				const base = `/api/library/${task.contentId}/clip-renders/${task.id}/${render.renderId}`;
				const mediaUrl = boundMediaUrl(ctx, base);
				return { ...render, mediaUrl, downloadUrl: `${mediaUrl}&download=1` };
			},
		),
	};
}

function readAnalysisBinding(task: Task) {
	const binding = vodClipBindingSchema.safeParse(task.binding).data;
	if (!binding) return null;
	if (isStandaloneVodAnalysisBinding(binding))
		return task.encodingJobId === binding.encodingJobId ? binding : null;
	return task.contentRevisionId === binding.contentRevisionId ? binding : null;
}

function assertClipOrganization(req: Request, ctx: ServerContext) {
	const expected = passiveOrganizationBinding(new URL(req.url), req.method);
	if (
		expected.kind !== "bound" ||
		expected.organizationId !== requestOrganizationId(ctx)
	)
		throw new EditingRequestError(409, "CLIP_CONTEXT_CHANGED");
}

export function listVodClips(req: Request, id: string) {
	return clipRoute(async (): Promise<VodClipWorkspaceView> => {
		const ctx = await getServerContext();
		assertClipOrganization(req, ctx);
		const params = new URL(req.url).searchParams;
		const before = z.uuid().nullable().parse(params.get("before"));
		const analysisId = z.uuid().nullable().parse(params.get("analysisId"));
		const pageSize = 40;
		if (
			before &&
			!(await ctx.prisma.vodClipOperation.findFirst({
				where: { id: before, contentId: id },
				select: { id: true },
			}))
		)
			throw new EditingRequestError(404, "VOD_CLIP_CURSOR_NOT_FOUND");
		const orderBy = [
			{ createdAt: "desc" },
			{ id: "desc" },
		] satisfies Prisma.VodClipOperationOrderByWithRelationInput[];
		const [version, settings, tasks] = await Promise.all([
			readContentRevision(ctx, id),
			readClipMethod(ctx.prisma),
			ctx.prisma.vodClipOperation.findMany({
				where: { contentId: id },
				orderBy,
				...(before ? { cursor: { id: before }, skip: 1 } : {}),
				take: pageSize + 1,
			}),
		]);
		const providerEnabled = vodClipEnabled(process.env);
		const scope =
			providerEnabled && settings.method === "BITMOVIN"
				? await readSourceScope(ctx, version)
				: null;
		const input = scope ? await readEligibleInput(ctx, version, scope) : null;
		const scopeWhere = scope
			? {
					contentId: id,
					contentRevisionId: version.current.id,
					kind: "ANALYSIS",
					AND: [
						{ binding: { path: ["accountId"], equals: scope.accountId } },
						{ binding: { path: ["scopeVersion"], equals: scope.scopeVersion } },
					],
				}
			: null;
		const findAnalysis = async (where: Prisma.VodClipOperationWhereInput) =>
			(await ctx.prisma.vodClipOperation.findMany({ where, orderBy })).find(
				(task) => {
					const binding = readAnalysisBinding(task);
					// Metadata-only and failed standalone results stay on the job.
					// The editor retry action prepares the captured input.
					return (
						binding &&
						(!isStandaloneVodAnalysisBinding(binding) ||
							(binding.renderSource && task.state !== "FAILED"))
					);
				},
			);
		const selected = scopeWhere
			? await findAnalysis({
					...scopeWhere,
					...(analysisId ? { id: analysisId } : {}),
				})
			: undefined;
		// The retry may have been accepted even if its response never reached the editor.
		const active =
			scopeWhere && analysisId && selected?.state === "FAILED"
				? ((await findAnalysis({
						...scopeWhere,
						requestHash: selected.requestHash,
					})) ?? selected)
				: selected;
		const configured = active
			? readAnalysisBinding(active)?.destination
			: scope && defaultDestination(settings, scope);
		const destination: VodClipDestinationInput | null = configured
			? {
					id: configured.id,
					kind: configured.kind,
					credentialId: configured.credentialId,
					prefix: configured.prefix,
				}
			: null;
		const receiptRows = tasks
			.slice(0, pageSize)
			.map((task) => (active?.id === task.id ? active : task));
		if (active && !receiptRows.some((task) => task.id === active.id))
			receiptRows.push(active);
		return {
			method: settings.method,
			settingsVersion: settings.version,
			providerEnabled,
			contentRevision: version.content.revision,
			sourceName: input?.capture.storage.key.split("/").at(-1) ?? null,
			outputPath: destination?.prefix ?? null,
			destination,
			canPrepare: !version.content.archived && input !== null,
			canGenerate:
				!version.content.archived &&
				active?.state === "READY" &&
				Boolean(active.providerId && active.preparedSource),
			currentAnalysisId: active?.id ?? null,
			nextCursor:
				tasks.length > pageSize ? (tasks[pageSize - 1]?.id ?? null) : null,
			receipts: receiptRows.map((task) => taskView(ctx, task)),
		};
	});
}

function requireProvider(settings: ClipMethodSetting) {
	if (settings.method !== "BITMOVIN" || !vodClipEnabled(process.env))
		throw new EditingRequestError(409, "VOD_CLIP_API_UNAVAILABLE");
	return settings;
}

export async function enqueueVodClipTask(
	ctx: ServerContext,
	data: Prisma.VodClipOperationUncheckedCreateInput,
	settingsVersion: string,
	retryAnalysisTaskId?: string,
) {
	const { contentId, contentRevisionId } = data;
	if (!contentId || !contentRevisionId)
		throw new EditingRequestError(409, "CONTENT_REVISION_CHANGED");
	try {
		return await ctx.prisma.$transaction(
			async (tx) => {
				requireVersion(await readClipMethod(tx), settingsVersion);
				const current = await tx.contentRevision.findFirst({
					where: { id: contentRevisionId, contentId },
					select: {
						revision: true,
						content: { select: { revision: true, archived: true } },
					},
				});
				if (
					!current ||
					current.content.archived ||
					current.revision !== current.content.revision
				)
					throw new EditingRequestError(409, "CONTENT_REVISION_CHANGED");
				const existing = await tx.vodClipOperation.findFirst({
					where: {
						contentId,
						kind: data.kind,
						requestKey: data.requestKey,
					},
				});
				if (existing) {
					if (existing.requestHash !== data.requestHash)
						throw new EditingRequestError(409, "VOD_CLIP_REQUEST_CHANGED");
					return existing;
				}
				if (retryAnalysisTaskId) {
					const previous = await tx.vodClipOperation.findFirst({
						where: {
							contentId,
							contentRevisionId,
							kind: "ANALYSIS",
							requestHash: data.requestHash,
						},
						orderBy: [{ createdAt: "desc" }, { id: "desc" }],
					});
					if (
						data.kind !== "ANALYSIS" ||
						previous?.id !== retryAnalysisTaskId ||
						previous.state !== "FAILED"
					)
						throw new EditingRequestError(
							409,
							"VOD_CLIP_ANALYSIS_RETRY_UNAVAILABLE",
						);
				}
				if (data.kind === "CLIP") {
					const identity = {
						requestKey: `${contentId}:${data.requestKey}`,
						requestSha256: data.requestHash,
					};
					const alias = await lookupCreateRequest(tx, "VOD_CLIP", identity);
					if (alias.kind === "conflict")
						throw new EditingRequestError(409, "VOD_CLIP_REQUEST_CHANGED");
					const scope = {
						contentId,
						contentRevisionId,
						kind: data.kind,
						requestHash: data.requestHash,
					};
					if (alias.kind === "existing") {
						const task = await tx.vodClipOperation.findFirst({
							where: { ...scope, id: alias.resourceId },
						});
						if (!task)
							throw new EditingRequestError(409, "VOD_CLIP_REQUEST_CHANGED");
						return task;
					}
					const previous = await tx.vodClipOperation.findFirst({
						where: {
							...scope,
						},
						orderBy: [{ createdAt: "desc" }, { id: "desc" }],
					});
					if (previous) {
						await recordCreateRequest(tx, "VOD_CLIP", identity, previous.id);
						return previous;
					}
				}
				return tx.vodClipOperation.create({ data });
			},
			{ isolationLevel: "Serializable" },
		);
	} catch (error) {
		if (isRetryConflict(error) || isCreateRequestUniqueConflict(error))
			throw new EditingRequestError(409, "VOD_CLIP_REQUEST_CHANGED");
		if (isVodClipOutputCredentialConflict(error))
			throw new EditingRequestError(409, "VOD_CLIP_DESTINATION_UNVERIFIED");
		throw error;
	}
}

export function prepareVodClips(req: Request, id: string) {
	return clipRoute(async () => {
		const ctx = await getServerContext();
		verifyWriter(ctx);
		const refused = changedCreationSession(req, ctx.tenant);
		if (refused) return refused;
		const input = await parseBody(req, vodClipPrepareRequestSchema);
		const settings = requireProvider(await readClipMethod(ctx.prisma));
		requireVersion(settings, input.settingsVersion);
		const version = await readContentRevision(ctx, id);
		if (
			version.content.archived ||
			version.content.revision !== input.contentRevision
		)
			throw new EditingRequestError(409, "CONTENT_REVISION_CHANGED");
		const scope = await readSourceScope(ctx, version);
		const original = scope && (await readEligibleInput(ctx, version, scope));
		if (!scope || !original)
			throw new EditingRequestError(422, "VOD_CLIP_SOURCE_UNVERIFIED");
		const chosen = input.destination
			? await verifyDestination(ctx, scope.accountId, input.destination)
			: null;
		if (chosen && chosen.scopeVersion !== scope.scopeVersion)
			throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
		const destination =
			chosen?.destination ?? defaultDestination(settings, scope);
		if (!destination)
			throw new EditingRequestError(422, "VOD_CLIP_DESTINATION_UNVERIFIED");
		const binding = vodClipBindingSchema.parse({
			accountId: scope.accountId,
			scopeVersion: scope.scopeVersion,
			contentRevisionId: version.current.id,
			source: {
				id: original.capture.providerInputId,
				receiptId: original.capture.receiptId,
				proofHash: hashEditingEvidence(original.capture.proof),
				gatewayOrigin: original.gatewayOrigin,
			},
			destination,
		});
		const fingerprint = hashEditingEvidence(binding);
		const task = await enqueueVodClipTask(
			ctx,
			{
				contentId: id,
				kind: "ANALYSIS",
				settingsVersion: input.settingsVersion,
				contentRevisionId: version.current.id,
				outputCredentialId: binding.destination.credentialId,
				binding: json(binding),
				requestKey: input.retryAnalysisTaskId
					? hashEditingEvidence([fingerprint, input.retryAnalysisTaskId])
					: fingerprint,
				requestHash: fingerprint,
			},
			input.settingsVersion,
			input.retryAnalysisTaskId,
		);
		await writeAuditLog(
			ctx,
			{
				method: "POST",
				path: new URL(req.url).pathname,
				statusCode: 202,
				response: { id: task.id },
				bitmovinAccountId: binding.accountId,
			},
			req,
		);
		return taskView(ctx, task);
	}, 202);
}

export function generateVodClips(
	req: Request,
	id: string,
	analysisTaskId: string,
) {
	return clipRoute(async () => {
		const ctx = await getServerContext();
		verifyWriter(ctx);
		const refused = changedCreationSession(req, ctx.tenant);
		if (refused) return refused;
		const input = await parseBody(req, vodClipGenerateRequestSchema);
		const settings = requireProvider(await readClipMethod(ctx.prisma));
		requireVersion(settings, input.settingsVersion);
		const task = await ctx.prisma.vodClipOperation.findFirst({
			where: {
				id: analysisTaskId,
				contentId: id,
				state: "READY",
				kind: "ANALYSIS",
			},
		});
		if (!task?.providerId || !task.preparedSource)
			throw new EditingRequestError(409, "VOD_CLIP_ANALYSIS_NOT_READY");
		const binding = readAnalysisBinding(task);
		if (!binding)
			throw new EditingRequestError(409, "VOD_CLIP_SOURCE_UNVERIFIED");
		const version = await readContentRevision(ctx, id);
		if (
			version.content.archived ||
			task.contentRevisionId !== version.current.id
		)
			throw new EditingRequestError(409, "CONTENT_REVISION_CHANGED");
		const scope = await readSourceScope(ctx, version);
		if (
			!scope ||
			binding.accountId !== scope.accountId ||
			binding.scopeVersion !== scope.scopeVersion
		)
			throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
		const result = await enqueueVodClipTask(
			ctx,
			{
				contentId: id,
				contentRevisionId: task.contentRevisionId,
				...(isStandaloneVodAnalysisBinding(binding)
					? { encodingJobId: binding.encodingJobId }
					: {}),
				analysisTaskId,
				kind: "CLIP",
				settingsVersion: input.settingsVersion,
				outputCredentialId: binding.destination.credentialId,
				binding: json(binding),
				requestKey: input.requestKey,
				requestHash: isStandaloneVodAnalysisBinding(binding)
					? standaloneVodClipRequestHash(
							analysisTaskId,
							input.prompt,
							input.subtitles,
						)
					: hashEditingEvidence({
							analysisTaskId,
							prompt: input.prompt,
							subtitles: input.subtitles,
							binding,
						}),
				prompt: input.prompt,
				subtitles: input.subtitles,
			},
			input.settingsVersion,
		);
		await writeAuditLog(
			ctx,
			{
				method: "POST",
				path: new URL(req.url).pathname,
				statusCode: 202,
				response: { id: result.id },
				bitmovinAccountId: binding.accountId,
			},
			req,
		);
		return taskView(ctx, result);
	}, 202);
}

export function serveVodClipRender(
	req: Request,
	id: string,
	taskId: string,
	renderId: string,
) {
	return clipRoute(async () => {
		const ctx = await getServerContext();
		const url = new URL(req.url);
		const expected = passiveOrganizationBinding(url, req.method);
		if (
			expected.kind !== "bound" ||
			expected.organizationId !== requestOrganizationId(ctx)
		)
			return jsonError(409, "CLIP_CONTEXT_CHANGED");
		const row = await ctx.prisma.vodClipOperation.findFirst({
			where: { id: taskId, contentId: id, kind: "CLIP" },
		});
		if (!row) throw new EditingRequestError(404, "VOD_CLIP_NOT_FOUND");
		const binding = vodClipDeliveryBindingSchema.parse(row.binding);
		const renders = z.array(vodClipDeliverySchema).parse(row.renders);
		const render = renders.find((entry) => entry.renderId === renderId);
		if (
			("kind" in binding && binding.encodingJobId !== row.encodingJobId) ||
			binding.destination.credentialId.toLowerCase() !==
				row.outputCredentialId ||
			!render?.key.startsWith(`${binding.destination.prefix}/clips/${taskId}/`)
		)
			throw new EditingRequestError(404, "VOD_CLIP_NOT_FOUND");
		const target = {
			credentialId: row.outputCredentialId,
			bucket: binding.destination.bucket,
			key: render.key,
			size: render.identity.size,
			expect: render.identity,
			contentType: "video/mp4",
		};
		return url.searchParams.get("download") === "1"
			? serveObjectDownload(ctx, req, target, taskId)
			: serveObjectPreview(ctx, req, target);
	});
}
