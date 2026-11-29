import { z } from "zod";

export const nativeOperationUuid = z.uuid().toLowerCase();
export const NATIVE_OPERATION_KEY_CONFLICT = "NATIVE_OPERATION_KEY_CONFLICT";

const account = {
	bitmovinAccountId: nativeOperationUuid,
	scopeVersion: nativeOperationUuid,
};
const name = z
	.string()
	.trim()
	.min(1)
	.max(180)
	.regex(/^[^\p{Cc}$]+$/u);
const secret = z.string().min(1).max(4096);
const host = z
	.string()
	.trim()
	.min(1)
	.max(253)
	.regex(
		/^(?:(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)*[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?|\[[a-f\d:]+\])$/i,
	);
const port = z.int().min(1).max(65535).optional();
const username = secret.optional();
const password = secret.optional();
const network = { name, host, port, username, password };
const ftp = { ...network, passive: z.boolean().optional() };
const asperaBandwidth = z
	.string()
	.trim()
	.max(32)
	.regex(/^\d+(?:\.\d+)?[kmg]?$/i)
	.optional();
const azureSpeechEndpoint = z
	.string()
	.trim()
	.max(2048)
	.pipe(z.url({ protocol: /^(https|wss)$/ }))
	.refine((value) => {
		const url = new URL(value);
		const azureDomains = [
			".cognitiveservices.azure.com",
			".cognitiveservices.azure.us",
			".cognitiveservices.azure.cn",
			".api.cognitive.microsoft.com",
			".api.cognitive.microsoft.us",
			".api.cognitive.azure.cn",
			".stt.speech.microsoft.com",
			".stt.speech.azure.us",
			".stt.speech.azure.cn",
		];
		return (
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash &&
			azureDomains.some((domain) => url.hostname.endsWith(domain))
		);
	})
	.optional();
const fullPath = z
	.string()
	.trim()
	.min(1)
	.max(768)
	.regex(/^[^\\%\p{Cc}?#$]+$/u);
function hasPathSegments(value: string) {
	return value
		.split("/")
		.every((segment) => segment && segment !== "." && segment !== "..");
}
const relativePath = fullPath
	.transform((value) => value.replace(/\/$/, ""))
	.refine(hasPathSegments);
const localPath = fullPath.refine(
	(value) =>
		value.startsWith("/") && hasPathSegments(value.slice(1).replace(/\/$/, "")),
);
const pathPair = {
	name,
	inputId: nativeOperationUuid,
	inputPath: relativePath,
	outputId: nativeOperationUuid,
	outputPath: relativePath,
};
const target = {
	resourceId: nativeOperationUuid,
	confirmId: nativeOperationUuid,
};
const cmafRepresentation = {
	manifestId: nativeOperationUuid,
	periodId: nativeOperationUuid,
	adaptationSetId: nativeOperationUuid,
	representationId: nativeOperationUuid,
};
export const nativeCmafProtectionActions = [
	"create-cmaf-content-protection",
	"delete-cmaf-content-protection",
] as const;

const matchedTarget = ({
	resourceId,
	confirmId,
}: {
	resourceId: string;
	confirmId: string;
}) => resourceId === confirmId;
const matchedCredentials = ({
	username,
	password,
}: {
	username?: string;
	password?: string;
}) => (username === undefined) === (password === undefined);

function remove<A extends string>(action: A) {
	return z
		.strictObject({ ...account, action: z.literal(action), ...target })
		.refine(matchedTarget);
}

export const nativeOperationSchema = z.discriminatedUnion("action", [
	z
		.strictObject({
			...account,
			action: z.literal("create-cmaf-content-protection"),
			...cmafRepresentation,
			confirmId: nativeOperationUuid,
			sourceManifestId: nativeOperationUuid,
			sourcePeriodId: nativeOperationUuid,
			sourceAdaptationSetId: nativeOperationUuid,
			sourceRepresentationId: nativeOperationUuid,
			sourceContentProtectionId: nativeOperationUuid,
		})
		.refine(
			(row) =>
				row.confirmId === row.representationId &&
				row.sourceRepresentationId !== row.representationId,
		),
	z
		.strictObject({
			...account,
			action: z.literal("delete-cmaf-content-protection"),
			...cmafRepresentation,
			...target,
		})
		.refine(matchedTarget),
	z
		.strictObject({
			...account,
			action: z.literal("create-aspera-input"),
			name,
			host,
			username,
			password,
			token: secret.optional(),
			sshPort: port,
			faspPort: port,
			minBandwidth: asperaBandwidth,
			maxBandwidth: asperaBandwidth,
		})
		.refine((row) =>
			row.token !== undefined
				? row.username === undefined && row.password === undefined
				: row.username !== undefined && row.password !== undefined,
		),
	remove("delete-aspera-input"),
	z.strictObject({
		...account,
		action: z.literal("create-direct-upload"),
		name,
	}),
	remove("delete-direct-upload"),
	z
		.strictObject({
			...account,
			action: z.literal("create-ftp-input"),
			...ftp,
			remoteVerificationEnabled: z.boolean().optional(),
		})
		.refine(matchedCredentials),
	remove("delete-ftp-input"),
	z
		.strictObject({
			...account,
			action: z.literal("create-http-input"),
			...network,
		})
		.refine(matchedCredentials),
	remove("delete-http-input"),
	z.strictObject({
		...account,
		action: z.literal("create-local-input"),
		name,
		path: localPath,
	}),
	remove("delete-local-input"),
	z
		.strictObject({
			...account,
			action: z.literal("create-sftp-input"),
			...network,
		})
		.refine(matchedCredentials),
	remove("delete-sftp-input"),
	z
		.strictObject({
			...account,
			action: z.literal("create-ftp-output"),
			...ftp,
			transferVersion: z.enum(["DEFAULT", "POOL"]).optional(),
			maxConcurrentConnections: z.int().min(1).optional(),
		})
		.refine(matchedCredentials),
	remove("delete-ftp-output"),
	z.strictObject({
		...account,
		action: z.literal("create-local-output"),
		name,
		path: localPath,
	}),
	remove("delete-local-output"),
	z.strictObject({
		...account,
		action: z.literal("create-azure-captions"),
		name,
		description: z.string().trim().min(1).max(1024).optional(),
		region: z
			.string()
			.trim()
			.regex(/^[a-z0-9]{2,40}$/),
		language: z
			.string()
			.trim()
			.regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8}){1,5}$/),
		subscriptionKey: secret,
		apiEndpoint: azureSpeechEndpoint,
		captionDelay: z.int().min(0).optional(),
		captionRemainTime: z.int().min(0).optional(),
		captionMaxLineLength: z.int().min(20).optional(),
		captionLines: z.int().min(1).optional(),
		profanityOption: z.enum(["MASKED", "REMOVED", "RAW"]).optional(),
	}),
	remove("delete-azure-captions"),
	z.strictObject({
		...account,
		action: z.literal("create-template"),
		...pathPair,
	}),
	remove("delete-template"),
	z
		.strictObject({
			...account,
			action: z.literal("start-template"),
			...pathPair,
			confirmId: nativeOperationUuid,
			acceptCharges: z.literal(true),
		})
		.refine((row) => row.confirmId === row.outputId),
	z.strictObject({
		...account,
		action: z.literal("create-watch-folder"),
		...pathPair,
	}),
	remove("delete-watch-folder"),
	z
		.strictObject({
			...account,
			action: z.literal("start-watch-folder"),
			...target,
			acceptCharges: z.literal(true),
		})
		.refine(matchedTarget),
	remove("stop-watch-folder"),
	z
		.strictObject({
			...account,
			action: z.literal("check-s3-output"),
			...target,
			path: relativePath,
			acceptWrite: z.literal(true),
		})
		.refine(matchedTarget),
]);

export type NativeOperation = z.infer<typeof nativeOperationSchema>;
export type NativeOperationAction = NativeOperation["action"];
export type NativeCmafProtectionOperation = Extract<
	NativeOperation,
	{ action: (typeof nativeCmafProtectionActions)[number] }
>;
export function isNativeCmafProtectionOperation(
	command: NativeOperation,
): command is NativeCmafProtectionOperation {
	return (
		command.action === "create-cmaf-content-protection" ||
		command.action === "delete-cmaf-content-protection"
	);
}

export const nativeOperationActions = nativeOperationSchema.options.map(
	(option) => option.shape.action.value,
);

export type NativeOperationTarget = Pick<
	NativeOperation,
	"bitmovinAccountId" | "scopeVersion"
>;
export type NativeOperationState =
	| "PENDING"
	| "ACCEPTED"
	| "REJECTED"
	| "UNKNOWN";
export type NativeOperationOutcome = {
	state: Exclude<NativeOperationState, "PENDING">;
	providerId?: string;
	passed?: boolean;
};
export type NativeOperationReceipt = {
	id: string;
	action: string;
	state: string;
	targetId: string | null;
	providerId: string | null;
	passed: boolean | null;
	createdAt: string;
};
