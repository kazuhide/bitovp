/**
 * : io members extracted VERBATIM from sdk-ops.ts. The
 * Pick<SdkOps, …> return type restores the contextual typing the members had
 * inside the monolithic literal; facade-freeze.test.ts pins the union.
 */
import {
	AkamaiMslOutput,
	AkamaiMslStreamFormat,
	AkamaiMslVersion,
	AkamaiNetStorageInput,
	AkamaiNetStorageOutput,
	AwsCloudRegion,
	AzureInput,
	AzureOutput,
	BackupSrtInputs,
	ExternalIdMode,
	GcsInput,
	GcsOutput,
	GcsServiceAccountInput,
	GcsServiceAccountOutput,
	GenericS3Input,
	GenericS3Output,
	GoogleCloudRegion,
	HttpsInput,
	LiveMediaIngestOutput,
	MoqDraftVersion,
	MoqOutput,
	MslPublishingAuthentication,
	RedundantRtmpInput,
	RtmpIngestPoint,
	S3AccessStyle,
	S3Input,
	S3Output,
	S3RoleBasedInput,
	S3RoleBasedOutput,
	S3SignatureVersion,
	S3StorageClass,
	SrtInput,
	SrtMode,
	StaticRtmpIngestPoint,
	StreamKeyConfiguration,
	StreamKeyConfigurationType,
	ZixiInput,
} from "@bitmovin/api-sdk";
import { resolveAwsS3CloudRegion } from "@bitovp/core";
import { z } from "zod";
import type {
	S3RoleStorageParams,
	SdkOps,
	SrtConnectionParams,
} from "../sdk-ops";
import type { RoleStorageCreateReceipt } from "../stamping-fetch";
import type { OpsContext } from "./context";
import { isBitmovinError, optEnum, sdkEnumValue } from "./shared";

async function safeAzureCreation<T>(create: () => Promise<T>): Promise<T> {
	try {
		return await create();
	} catch (error) {
		const message = "Azure storage creation failed";
		if (isBitmovinError(error))
			throw Object.assign(new Error(message), {
				httpStatusCode: error.httpStatusCode,
				errorCode: error.errorCode,
				requestId: error.requestId,
				shortMessage: message,
			});
		throw new Error(message);
	}
}

export function createIoOps(
	ctx: OpsContext,
): Pick<
	SdkOps,
	| "createS3Input"
	| "createS3RoleBasedInput"
	| "createAzureInput"
	| "createHttpsInput"
	| "createGenericS3Input"
	| "createGcsInput"
	| "createGcsServiceAccountInput"
	| "createS3Output"
	| "createS3RoleBasedOutput"
	| "createAzureOutput"
	| "createGenericS3Output"
	| "createGcsOutput"
	| "createGcsServiceAccountOutput"
	| "createAkamaiMslOutput"
	| "createLiveMediaIngestOutput"
	| "createMoqOutput"
	| "createAkamaiNetStorageInput"
	| "createAkamaiNetStorageOutput"
	| "createRedundantRtmpInput"
	| "createSrtInput"
	| "createZixiInput"
	| "listRtmpInputs"
> {
	const { api, audited, id, options, stampAuditAdopt } = ctx;
	async function createS3RoleResource(
		direction: "inputs" | "outputs",
		p: S3RoleStorageParams & { md5MetaTag?: string },
	): Promise<string> {
		const path = `/encoding/${direction}/s3-role-based`;
		const externalIdMode =
			p.externalId === undefined
				? ExternalIdMode.GLOBAL
				: ExternalIdMode.CUSTOM;
		const journal = options.stamp?.roleStorageCreateJournal?.();
		async function findReservedResource({
			lookupName,
		}: RoleStorageCreateReceipt) {
			const roleApi =
				direction === "inputs"
					? api.encoding.inputs.s3RoleBased
					: api.encoding.outputs.s3RoleBased;
			const limit = 100;
			// Search by the reserved name, then prove uniqueness within one complete
			// result. The SDK normalizes both missing and empty item arrays.
			const page = await roleApi.list({ name: lookupName, offset: 0, limit });
			const items = page.items;
			if (
				!Array.isArray(items) ||
				items.length === 0 ||
				items.length > limit ||
				(page.offset !== undefined && page.offset !== 0) ||
				(page.limit !== undefined && page.limit !== limit) ||
				(page.totalCount === undefined
					? items.length === limit
					: page.totalCount !== items.length) ||
				page.next
			)
				return;

			const seen = new Set<string>();
			let match: string | undefined;
			for (const item of items) {
				if (
					typeof item?.id !== "string" ||
					!item.id.trim() ||
					seen.has(item.id)
				)
					throw new Error(
						"Role storage lookup returned an invalid resource ID",
					);
				seen.add(item.id);
				if (
					(item.name !== undefined && item.name !== lookupName) ||
					(item.description !== undefined && item.description !== p.name)
				)
					continue;
				const candidate = await roleApi.get(item.id);
				if (candidate.id !== item.id)
					throw new Error(
						"Role storage detail returned a different resource ID",
					);
				// The provider assigns GLOBAL IDs. A CUSTOM request must match
				// the exact authored ID before adopting a reserved resource.
				// Receipts created before an explicit signing version was sent
				// still identify their original output by its reserved name.
				if (
					candidate.name !== lookupName ||
					candidate.description !== p.name ||
					candidate.bucketName !== p.bucketName ||
					candidate.roleArn !== p.roleArn ||
					typeof candidate.externalId !== "string" ||
					!candidate.externalId.trim() ||
					(p.externalId !== undefined &&
						candidate.externalId !== p.externalId) ||
					(candidate.externalIdMode !== undefined &&
						candidate.externalIdMode !== externalIdMode) ||
					(direction === "outputs" &&
						p.md5MetaTag !== undefined &&
						(!("md5MetaTag" in candidate) ||
							candidate.md5MetaTag !== p.md5MetaTag))
				)
					continue;
				if (match)
					throw new Error("More than one role resource matches this receipt");
				match = candidate.id;
			}
			return match;
		}
		async function recover(
			receipt: RoleStorageCreateReceipt,
			phase: "pre" | "post-failure",
		) {
			let match: string | undefined;
			try {
				match = await findReservedResource(receipt);
			} catch {
				throw new Error("S3 role-based storage create could not be verified");
			}
			if (!match)
				throw new Error(
					"S3 role-based storage create is awaiting provider confirmation",
				);
			await stampAuditAdopt(path)(match, phase);
			return match;
		}
		const unresolved = journal?.current();
		if (unresolved) return recover(unresolved, "pre");

		const cloudRegion = resolveAwsS3CloudRegion(p.region, AwsCloudRegion);
		const request = {
			name: p.name,
			bucketName: p.bucketName,
			externalIdMode,
			cloudRegion,
			...(direction === "outputs"
				? { signatureVersion: S3SignatureVersion.V4 }
				: {}),
		};
		const receipt = await journal?.reserve();
		const model = {
			...request,
			roleArn: p.roleArn,
			...(p.externalId === undefined ? {} : { externalId: p.externalId }),
			...(direction === "outputs" && p.md5MetaTag !== undefined
				? { md5MetaTag: p.md5MetaTag }
				: {}),
			// S3 output customData can break JIT manifests. The provider name
			// carries identity, and the authored name stays in the description.
			...(receipt ? { name: receipt.lookupName, description: p.name } : {}),
		};
		try {
			const resource = await audited(
				"POST",
				path,
				request,
				async () => {
					try {
						return direction === "inputs"
							? await api.encoding.inputs.s3RoleBased.create(
									new S3RoleBasedInput(model),
								)
							: await api.encoding.outputs.s3RoleBased.create(
									new S3RoleBasedOutput(model),
								);
					} catch (error) {
						const message = "S3 role-based storage creation failed";
						if (isBitmovinError(error))
							throw Object.assign(new Error(message), {
								httpStatusCode: error.httpStatusCode,
								errorCode: error.errorCode,
								requestId: error.requestId,
								shortMessage: message,
							});
						throw new Error(message);
					}
				},
				(result) => ({ id: result.id }),
			);
			// AWS checks the External ID in the role trust policy at usage time.
			return id(resource);
		} catch (error) {
			if (receipt && journal?.current()?.id === receipt.id)
				return recover(receipt, "post-failure");
			throw error;
		}
	}

	return {
		createS3RoleBasedInput: (p) => createS3RoleResource("inputs", p),
		createS3RoleBasedOutput: (p) => createS3RoleResource("outputs", p),
		createMoqOutput: (p) =>
			audited(
				"POST",
				"/encoding/outputs/moq",
				{
					name: p.name,
					trackNamespace: p.trackNamespace,
					draftVersion: p.draftVersion,
					authTokenProvided: p.authToken !== undefined,
				},
				() => {
					const model = new MoqOutput({
						...p,
						draftVersion: sdkEnumValue(
							MoqDraftVersion,
							p.draftVersion,
							"MoqDraftVersion",
						),
					});
					return api.encoding.outputs.moq
						.create(model)
						.catch((error: unknown) => {
							const message = "MoQ output creation failed";
							if (isBitmovinError(error))
								throw Object.assign(new Error(message), {
									httpStatusCode: error.httpStatusCode,
									errorCode: error.errorCode,
									requestId: error.requestId,
									shortMessage: message,
								});
							throw new Error(message);
						});
				},
				(r) => ({ id: r.id }),
			).then(id),
		createLiveMediaIngestOutput: (p) =>
			audited(
				"POST",
				"/encoding/outputs/live-media-ingest",
				{
					name: p.name,
					scte35Passthrough: p.scte35Passthrough,
					id3Passthrough: p.id3Passthrough,
				},
				() =>
					api.encoding.outputs.liveMediaIngest
						.create(new LiveMediaIngestOutput(p))
						.catch((error: unknown) => {
							const message = "Live Media Ingest output creation failed";
							if (isBitmovinError(error))
								throw Object.assign(new Error(message), {
									httpStatusCode: error.httpStatusCode,
									errorCode: error.errorCode,
									requestId: error.requestId,
									shortMessage: message,
								});
							throw new Error(message);
						}),
				(r) => ({ id: r.id }),
			).then(id),
		createS3Input: (p) => {
			const cloudRegion = resolveAwsS3CloudRegion(p.region, AwsCloudRegion);
			return audited(
				"POST",
				"/encoding/inputs/s3",
				{ name: p.name, bucketName: p.bucketName, cloudRegion },
				() =>
					api.encoding.inputs.s3.create(
						new S3Input({
							name: p.name,
							bucketName: p.bucketName,
							cloudRegion,
							accessKey: p.accessKey,
							secretKey: p.secretKey,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id);
		},

		createAzureInput: (p) =>
			audited(
				"POST",
				"/encoding/inputs/azure",
				{ name: p.name, container: p.container },
				() =>
					safeAzureCreation(() =>
						api.encoding.inputs.azure.create(
							new AzureInput({
								name: p.name,
								container: p.container,
								accountName: p.accountName,
								accountKey: p.accountKey,
								servicePrincipal: p.servicePrincipal,
							}),
						),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createHttpsInput: (p) =>
			audited(
				"POST",
				"/encoding/inputs/https",
				{ name: p.name, host: p.host, ...(p.port ? { port: p.port } : {}) },
				() =>
					api.encoding.inputs.https
						.create(
							new HttpsInput({
								name: p.name,
								host: p.host,
								...(p.port ? { port: p.port } : {}),
								...(p.username !== undefined
									? { username: p.username, password: p.password }
									: {}),
							}),
						)
						.catch((error: unknown) => {
							// The provider can echo Basic credentials in shortMessage.
							// Sanitize before audited() records any provider prose.
							if (p.username === undefined && p.password === undefined)
								throw error;
							const message = "HTTPS input creation failed";
							if (isBitmovinError(error))
								throw Object.assign(new Error(message), {
									httpStatusCode: error.httpStatusCode,
									errorCode: error.errorCode,
									requestId: error.requestId,
									shortMessage: message,
								});
							throw new Error(message);
						}),
				(r) => ({ id: r.id }),
			).then(id),

		createGenericS3Input: (p) =>
			audited(
				"POST",
				"/encoding/inputs/generic-s3",
				// Snapshot is secret-free: host/port/ssl identify the endpoint; the
				// access/secret keys are deliberately omitted (and redactSecrets
				// would mask them anyway).
				{
					name: p.name,
					bucketName: p.bucketName,
					host: p.host,
					port: p.port,
					ssl: p.ssl,
					signatureVersion: p.signatureVersion,
					accessStyle: p.accessStyle,
					signingRegion: p.signingRegion,
				},
				() =>
					api.encoding.inputs.genericS3.create(
						new GenericS3Input({
							name: p.name,
							bucketName: p.bucketName,
							host: p.host,
							port: p.port,
							ssl: p.ssl,
							accessStyle: optEnum(
								S3AccessStyle,
								p.accessStyle,
								"S3AccessStyle",
							),
							signingRegion: p.signingRegion,
							signatureVersion: optEnum(
								S3SignatureVersion,
								p.signatureVersion,
								"S3SignatureVersion",
							),
							accessKey: p.accessKey,
							secretKey: p.secretKey,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createGcsInput: (p) =>
			audited(
				"POST",
				"/encoding/inputs/gcs",
				{ name: p.name, bucketName: p.bucketName, cloudRegion: p.cloudRegion },
				() =>
					api.encoding.inputs.gcs.create(
						new GcsInput({
							name: p.name,
							bucketName: p.bucketName,
							cloudRegion: optEnum(
								GoogleCloudRegion,
								p.cloudRegion,
								"GoogleCloudRegion",
							),
							accessKey: p.accessKey,
							secretKey: p.secretKey,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createGcsServiceAccountInput: (p) =>
			audited(
				"POST",
				"/encoding/inputs/gcs-service-account",
				// serviceAccountCredentials is the JSON key — NEVER snapshotted.
				{ name: p.name, bucketName: p.bucketName, cloudRegion: p.cloudRegion },
				() =>
					api.encoding.inputs.gcsServiceAccount.create(
						new GcsServiceAccountInput({
							name: p.name,
							bucketName: p.bucketName,
							cloudRegion: optEnum(
								GoogleCloudRegion,
								p.cloudRegion,
								"GoogleCloudRegion",
							),
							serviceAccountCredentials: p.serviceAccountCredentials,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createS3Output: (p) => {
			const cloudRegion = resolveAwsS3CloudRegion(p.region, AwsCloudRegion);
			return audited(
				"POST",
				"/encoding/outputs/s3",
				{ name: p.name, bucketName: p.bucketName, cloudRegion },
				() =>
					api.encoding.outputs.s3.create(
						new S3Output({
							name: p.name,
							bucketName: p.bucketName,
							cloudRegion,
							accessKey: p.accessKey,
							secretKey: p.secretKey,
							signatureVersion: S3SignatureVersion.V4,
							storageClass: optEnum(
								S3StorageClass,
								p.storageClass,
								"S3StorageClass",
							),
							md5MetaTag: p.md5MetaTag,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id);
		},

		createAzureOutput: (p) =>
			audited(
				"POST",
				"/encoding/outputs/azure",
				{ name: p.name, container: p.container },
				() =>
					safeAzureCreation(() =>
						api.encoding.outputs.azure.create(
							new AzureOutput({
								name: p.name,
								container: p.container,
								accountName: p.accountName,
								accountKey: p.accountKey,
								servicePrincipal: p.servicePrincipal,
							}),
						),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createAkamaiNetStorageInput: (p) =>
			audited(
				"POST",
				"/encoding/inputs/akamai-netstorage",
				// Keep NetStorage usernames and passwords out of the audit snapshot.
				{ name: p.name, host: p.host },
				() =>
					api.encoding.inputs.akamaiNetstorage.create(
						new AkamaiNetStorageInput({
							name: p.name,
							host: p.host,
							username: p.username,
							password: p.password,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createAkamaiNetStorageOutput: (p) =>
			audited(
				"POST",
				"/encoding/outputs/akamai-netstorage",
				{ name: p.name, host: p.host },
				() =>
					api.encoding.outputs.akamaiNetstorage.create(
						new AkamaiNetStorageOutput({
							name: p.name,
							host: p.host,
							username: p.username,
							password: p.password,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createGenericS3Output: (p) =>
			audited(
				"POST",
				"/encoding/outputs/generic-s3",
				{
					name: p.name,
					bucketName: p.bucketName,
					host: p.host,
					port: p.port,
					ssl: p.ssl,
					signatureVersion: p.signatureVersion,
					accessStyle: p.accessStyle,
					signingRegion: p.signingRegion,
				},
				() =>
					api.encoding.outputs.genericS3.create(
						new GenericS3Output({
							name: p.name,
							bucketName: p.bucketName,
							host: p.host,
							port: p.port,
							ssl: p.ssl,
							accessStyle: optEnum(
								S3AccessStyle,
								p.accessStyle,
								"S3AccessStyle",
							),
							signingRegion: p.signingRegion,
							signatureVersion: optEnum(
								S3SignatureVersion,
								p.signatureVersion,
								"S3SignatureVersion",
							),
							accessKey: p.accessKey,
							secretKey: p.secretKey,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createGcsOutput: (p) =>
			audited(
				"POST",
				"/encoding/outputs/gcs",
				{ name: p.name, bucketName: p.bucketName, cloudRegion: p.cloudRegion },
				() =>
					api.encoding.outputs.gcs.create(
						new GcsOutput({
							name: p.name,
							bucketName: p.bucketName,
							cloudRegion: optEnum(
								GoogleCloudRegion,
								p.cloudRegion,
								"GoogleCloudRegion",
							),
							accessKey: p.accessKey,
							secretKey: p.secretKey,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createAkamaiMslOutput: (p) =>
			audited(
				"POST",
				"/encoding/outputs/akamai-msl",
				// The Digest pair goes to the SDK and is DESTRUCTURED out of
				// this literal — the rule the interface note above wrote down
				// before the field existed (#162, F1). One flag, not two:
				// the pair is atomic under the caller's AND guard, which
				// throws while this argument object is still being evaluated,
				// so a half-filled credential never produces an audit row for
				// two flags to disagree in.
				{
					name: p.name,
					streamId: p.streamId,
					eventName: p.eventName,
					streamFormat: p.streamFormat,
					mslVersion: p.mslVersion,
					publishingAuthProvided: p.publishingAuthentication !== undefined,
				},
				() =>
					api.encoding.outputs.akamaiMsl.create(
						new AkamaiMslOutput({
							name: p.name,
							streamId: p.streamId,
							eventName: p.eventName,
							streamFormat: sdkEnumValue(
								AkamaiMslStreamFormat,
								p.streamFormat,
								"AkamaiMslStreamFormat",
							),
							mslVersion: sdkEnumValue(
								AkamaiMslVersion,
								p.mslVersion,
								"AkamaiMslVersion",
							),
							...(p.publishingAuthentication
								? {
										publishingAuthentication: new MslPublishingAuthentication(
											p.publishingAuthentication,
										),
									}
								: {}),
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createGcsServiceAccountOutput: (p) =>
			audited(
				"POST",
				"/encoding/outputs/gcs-service-account",
				{ name: p.name, bucketName: p.bucketName, cloudRegion: p.cloudRegion },
				() =>
					api.encoding.outputs.gcsServiceAccount.create(
						new GcsServiceAccountOutput({
							name: p.name,
							bucketName: p.bucketName,
							cloudRegion: optEnum(
								GoogleCloudRegion,
								p.cloudRegion,
								"GoogleCloudRegion",
							),
							serviceAccountCredentials: p.serviceAccountCredentials,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		createRedundantRtmpInput: (p) =>
			audited(
				"POST",
				"/encoding/inputs/redundant-rtmp",
				// Ingest-point streamKeys are connection-routing material — the
				// snapshot carries them and writeAuditLog's redactSecrets masks
				// them at persistence (ledger exception; no vault material here).
				p,
				() =>
					api.encoding.inputs.redundantRtmp.create(
						new RedundantRtmpInput({
							name: p.name,
							delayThreshold: p.delayThreshold,
							ingestPoints: p.ingestPoints?.map(
								(point) => new RtmpIngestPoint(point),
							),
							staticIngestPoints: p.staticIngestPoints?.map(
								(point) =>
									new StaticRtmpIngestPoint({
										name: point.name,
										streamKeyConfiguration: point.streamKeyConfiguration
											? new StreamKeyConfiguration({
													type: sdkEnumValue(
														StreamKeyConfigurationType,
														point.streamKeyConfiguration.type,
														"StreamKeyConfigurationType",
													),
													streamKeyId: point.streamKeyConfiguration.streamKeyId,
												})
											: undefined,
									}),
							),
						}),
					),
				(r) => ({ id: r.id }),
			).then((result) => {
				const inputId = id(result);
				// An explicit ID pair is evidence. Neither the point order nor its
				// display name proves how the provider assigned a reservation.
				const reservations = new Set(
					p.staticIngestPoints?.flatMap((point) => {
						const cfg = point.streamKeyConfiguration;
						return cfg?.type === "ASSIGN" && cfg.streamKeyId
							? [cfg.streamKeyId.toLowerCase()]
							: [];
					}),
				);
				if (!reservations.size) return inputId;
				const assignedPoints: Record<string, string> = {};
				for (const point of result.staticIngestPoints ?? []) {
					const key = point.streamKeyConfiguration?.streamKeyId?.toLowerCase();
					if (!key || !reservations.has(key) || !point.id) continue;
					if (
						!z.uuid().safeParse(point.id).success ||
						Object.hasOwn(assignedPoints, key) ||
						Object.values(assignedPoints).includes(point.id)
					)
						return { id: inputId, assignedPoints: null };
					assignedPoints[key] = point.id;
				}
				return Object.keys(assignedPoints).length
					? { id: inputId, assignedPoints }
					: inputId;
			}),

		createSrtInput: (p) => {
			// Passphrases NEVER enter the snapshot — only their presence.
			const connectionSnapshot = (c: SrtConnectionParams) => ({
				mode: c.mode,
				host: c.host,
				port: c.port,
				path: c.path,
				latency: c.latency,
				keyLength: c.keyLength,
				hasPassphrase: c.passphrase !== undefined,
			});
			const connectionModel = (c: SrtConnectionParams) => ({
				mode: sdkEnumValue(SrtMode, c.mode, "SrtMode"),
				host: c.host,
				port: c.port,
				path: c.path,
				latency: c.latency,
				passphrase: c.passphrase,
				keyLength: c.keyLength,
			});
			return audited(
				"POST",
				"/encoding/inputs/srt",
				{
					name: p.name,
					...connectionSnapshot(p),
					...(p.backupSrtInputs
						? {
								backupSrtInputs: {
									delayThreshold: p.backupSrtInputs.delayThreshold,
									srtInputs:
										p.backupSrtInputs.srtInputs.map(connectionSnapshot),
								},
							}
						: {}),
				},
				() =>
					api.encoding.inputs.srt.create(
						new SrtInput({
							name: p.name,
							...connectionModel(p),
							backupSrtInputs: p.backupSrtInputs
								? new BackupSrtInputs({
										delayThreshold: p.backupSrtInputs.delayThreshold,
										srtInputs: p.backupSrtInputs.srtInputs.map(
											(backup) => new SrtInput(connectionModel(backup)),
										),
									})
								: undefined,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id);
		},

		createZixiInput: (p) =>
			audited(
				"POST",
				"/encoding/inputs/zixi",
				// password/decryptionKey NEVER enter the snapshot.
				{
					name: p.name,
					host: p.host,
					port: p.port,
					stream: p.stream,
					latency: p.latency,
					minBitrate: p.minBitrate,
					decryptionType: p.decryptionType,
					hasPassword: p.password !== undefined,
					hasDecryptionKey: p.decryptionKey !== undefined,
				},
				() =>
					api.encoding.inputs.zixi.create(
						new ZixiInput({
							name: p.name,
							host: p.host,
							port: p.port,
							stream: p.stream,
							password: p.password,
							latency: p.latency,
							minBitrate: p.minBitrate,
							decryptionType: p.decryptionType,
							decryptionKey: p.decryptionKey,
						}),
					),
				(r) => ({ id: r.id }),
			).then(id),

		listRtmpInputs: async () => {
			// C6: limit ≤ 100, paginate to exhaustion. Read — not audited.
			const limit = 100;
			const inputs: { id: string; name?: string }[] = [];
			for (let offset = 0; ; offset += limit) {
				const response = await api.encoding.inputs.rtmp.list({ offset, limit });
				const items = response.items ?? [];
				for (const input of items) {
					if (!input.id) {
						throw new Error("RTMP input list returned an entry without id");
					}
					inputs.push({ id: input.id, name: input.name });
				}
				if (items.length < limit) {
					return inputs;
				}
			}
		},
	};
}
