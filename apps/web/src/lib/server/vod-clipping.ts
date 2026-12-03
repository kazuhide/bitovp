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
	VOD_CLIP_SETTING,
	type VodClipReceiptView,
	type VodClipWorkspaceView,
	vodClipBindingSchema,
	vodClipDeliveryBindingSchema,
	vodClipDeliverySchema,
	vodClipEnabled,
	vodClipGenerateRequestSchema,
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
import { getServerContext, type ServerContext } from "./context";
import {
	changedCreationSession,
	isCreateRequestUniqueConflict,
	lookupCreateRequest,
	recordCreateRequest,
} from "./create-request";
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

type Task = Prisma.VodClipOperationGetPayload<Record<never, never>>;
type Store = Pick<AppTransactionClient, "appSetting">;
export async function readClipMethod(store: Store): Promise<ClipMethodSetting> {
	const row = await store.appSetting.findUnique({
		where: { key: VOD_CLIP_SETTING },
	});
	if (!row) return { method: "LOCAL", version: null };
	const decoded = clipMethodSettingSchema.safeParse(row.value);
	if (!decoded.success)
		throw new EditingRequestError(503, "CLIP_METHOD_SETTINGS_UNAVAILABLE");
	return decoded.data;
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

export function patchClipMethod(req: Request) {
	return clipRoute(async () => {
		const ctx = await getServerContext();
		verifyWriter(ctx, true);
		const refused = changedCreationSession(req, ctx.tenant);
		if (refused) return refused;
		const input = await parseBody(req, clipMethodPatchSchema);
		requireVersion(await readClipMethod(ctx.prisma), input.expectedVersion);
		let value: ClipMethodSetting = { method: "LOCAL", version: randomUUID() };
		const providerEnabled = vodClipEnabled(process.env);
		if (input.method === "BITMOVIN") {
			if (!providerEnabled)
				throw new EditingRequestError(409, "VOD_CLIP_API_UNAVAILABLE");
			const [account, credential] = await Promise.all([
				ctx.bitmovinAccounts.revealForEncoding(input.accountId),
				ctx.credentials.get(input.destination.credentialId),
			]);
			const credentialProvider =
				input.destination.kind === "S3" ? "AWS_S3" : input.destination.kind;
			if (!account || credential?.provider !== credentialProvider)
				throw new EditingRequestError(422, "VOD_CLIP_DESTINATION_UNVERIFIED");
			const bucket = await createVodClipClient(account)
				.readBucket("outputs", input.destination.kind, input.destination.id)
				.catch(() => {
					throw new EditingRequestError(422, "VOD_CLIP_DESTINATION_UNVERIFIED");
				});
			value = {
				method: "BITMOVIN",
				version: randomUUID(),
				accountId: input.accountId,
				scopeVersion: account.resourceScopeVersion,
				destination: { ...input.destination, bucket },
			};
		}
		try {
			await ctx.prisma.$transaction(
				async (tx) => {
					requireVersion(await readClipMethod(tx), input.expectedVersion);
					await tx.appSetting.upsert({
						where: { key: VOD_CLIP_SETTING },
						create: { key: VOD_CLIP_SETTING, value },
						update: { value },
					});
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
		select: { id: true },
	});
	if (!current)
		throw new EditingRequestError(404, "CONTENT_REVISION_NOT_FOUND");
	return { content, current };
}

type LibraryVersion = Awaited<ReturnType<typeof readContentRevision>>;
async function readEligibleInput(
	ctx: ServerContext,
	{ content, current }: LibraryVersion,
	settings: ClipMethodSetting,
) {
	if (settings.method !== "BITMOVIN") return null;
	const gatewayOrigin = configuredInputCaptureGatewayOrigin(process.env);
	if (!gatewayOrigin) return null;
	const capture = await resolveVodClipCapturedInput({
		prisma: ctx.prisma,
		organizationId: requestOrganizationId(ctx),
		contentId: content.id,
		contentRevisionId: current.id,
		accountId: settings.accountId,
		scopeVersion: settings.scopeVersion,
	});
	return capture ? { capture, gatewayOrigin } : null;
}

function taskView(ctx: ServerContext, task: Task): VodClipReceiptView {
	const renders = z.array(vodClipDeliverySchema).safeParse(task.renders);
	return {
		id: task.id,
		kind: task.kind === "ANALYSIS" ? "ANALYSIS" : "CLIP",
		state: vodClipStateSchema.parse(task.state),
		createdAt: task.createdAt.toISOString(),
		analysisTaskId: task.analysisTaskId,
		renders: (renders.success ? renders.data : []).map(
			({ key: _key, identity: _identity, ...render }) => {
				const base = `/api/library/${task.contentId}/clip-renders/${task.id}/${render.renderId}`;
				const mediaUrl = boundMediaUrl(ctx, base);
				return { ...render, mediaUrl, downloadUrl: `${mediaUrl}&download=1` };
			},
		),
	};
}

export function listVodClips(req: Request, id: string) {
	return clipRoute(async (): Promise<VodClipWorkspaceView> => {
		const ctx = await getServerContext();
		const expected = passiveOrganizationBinding(new URL(req.url), req.method);
		if (
			expected.kind !== "bound" ||
			expected.organizationId !== requestOrganizationId(ctx)
		)
			throw new EditingRequestError(409, "CLIP_CONTEXT_CHANGED");
		const before = z
			.uuid()
			.nullable()
			.parse(new URL(req.url).searchParams.get("before"));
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
		const input = await readEligibleInput(ctx, version, settings);
		const scope =
			settings.method === "BITMOVIN"
				? {
						contentRevisionId: version.current.id,
						accountId: settings.accountId,
						scopeVersion: settings.scopeVersion,
						destination: settings.destination,
					}
				: null;
		const analyses = scope
			? await ctx.prisma.vodClipOperation.findMany({
					where: {
						contentId: id,
						contentRevisionId: scope.contentRevisionId,
						kind: "ANALYSIS",
						AND: Object.entries(scope).map(([key, value]) => ({
							binding: { path: [key], equals: value },
						})),
					},
					orderBy,
				})
			: [];
		const active = analyses.find(
			(task) => vodClipBindingSchema.safeParse(task.binding).success,
		);
		const receiptRows = tasks
			.slice(0, pageSize)
			.map((task) => (active?.id === task.id ? active : task));
		if (active && !receiptRows.some((task) => task.id === active.id))
			receiptRows.push(active);
		return {
			method: settings.method,
			settingsVersion: settings.version,
			providerEnabled: vodClipEnabled(process.env),
			contentRevision: version.content.revision,
			sourceName: input?.capture.storage.key.split("/").at(-1) ?? null,
			outputPath:
				settings.method === "BITMOVIN" ? settings.destination.prefix : null,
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
	try {
		return await ctx.prisma.$transaction(
			async (tx) => {
				requireVersion(await readClipMethod(tx), settingsVersion);
				const current = await tx.contentRevision.findFirst({
					where: { id: data.contentRevisionId, contentId: data.contentId },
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
						contentId: data.contentId,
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
							contentId: data.contentId,
							contentRevisionId: data.contentRevisionId,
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
						requestKey: `${data.contentId}:${data.requestKey}`,
						requestSha256: data.requestHash,
					};
					const alias = await lookupCreateRequest(tx, "VOD_CLIP", identity);
					if (alias.kind === "conflict")
						throw new EditingRequestError(409, "VOD_CLIP_REQUEST_CHANGED");
					const scope = {
						contentId: data.contentId,
						contentRevisionId: data.contentRevisionId,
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
		const original = await readEligibleInput(ctx, version, settings);
		if (!original)
			throw new EditingRequestError(422, "VOD_CLIP_SOURCE_UNVERIFIED");
		const account = await ctx.bitmovinAccounts.get(settings.accountId);
		if (account?.resourceScopeVersion !== settings.scopeVersion)
			throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
		const binding = vodClipBindingSchema.parse({
			accountId: settings.accountId,
			scopeVersion: settings.scopeVersion,
			contentRevisionId: version.current.id,
			source: {
				id: original.capture.providerInputId,
				receiptId: original.capture.receiptId,
				proofHash: hashEditingEvidence(original.capture.proof),
				gatewayOrigin: original.gatewayOrigin,
			},
			destination: settings.destination,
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
				bitmovinAccountId: settings.accountId,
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
		const parsed = vodClipBindingSchema.safeParse(task.binding);
		if (!parsed.success)
			throw new EditingRequestError(409, "VOD_CLIP_SOURCE_UNVERIFIED");
		const binding = parsed.data;
		if (
			binding.accountId !== settings.accountId ||
			binding.scopeVersion !== settings.scopeVersion ||
			hashEditingEvidence(binding.destination) !==
				hashEditingEvidence(settings.destination)
		)
			throw new EditingRequestError(409, "CLIP_METHOD_CHANGED");
		const result = await enqueueVodClipTask(
			ctx,
			{
				contentId: id,
				contentRevisionId: task.contentRevisionId,
				analysisTaskId,
				kind: "CLIP",
				settingsVersion: input.settingsVersion,
				outputCredentialId: binding.destination.credentialId,
				binding: json(binding),
				requestKey: input.requestKey,
				requestHash: hashEditingEvidence({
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
				bitmovinAccountId: settings.accountId,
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
