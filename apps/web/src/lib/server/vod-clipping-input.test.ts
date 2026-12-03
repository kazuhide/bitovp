import { type ClipMethodSetting, hashEditingEvidence } from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import { afterEach, expect, it, vi } from "vitest";
import { getServerContext, type ServerContext } from "./context";
import {
	generateVodClips,
	listVodClipDestinations,
	listVodClips,
	patchClipMethod,
	prepareVodClips,
} from "./vod-clipping";

const { createProvider, createSdk, readBucket, readCapture } = vi.hoisted(
	() => ({
		createProvider: vi.fn(),
		createSdk: vi.fn(),
		readBucket: vi.fn(),
		readCapture: vi.fn(),
	}),
);
vi.mock("@bitovp/core", async (original) => ({
	...(await original<typeof import("@bitovp/core")>()),
	createVodClipClient: createProvider,
}));
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	resolveVodClipCapturedInput: readCapture,
}));
vi.mock("./context", async (original) => ({
	...(await original<typeof import("./context")>()),
	getServerContext: vi.fn(),
}));
vi.mock("./audit", () => ({ writeAuditLog: vi.fn() }));
vi.mock("./bitmovin", async (original) => ({
	...(await original<typeof import("./bitmovin")>()),
	bitmovinClientFromBinding: createSdk,
}));

const id = (number: number) =>
	`33000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const organizationId = id(1);
const contentId = id(2);
const revisionId = id(3);
const accountId = id(5);
const scopeVersion = id(6);
const legacySettingKey = "library.vod-clip-method";
const settingKey = "library.vod-clip-method-v2";
const legacySettings = {
	method: "BITMOVIN",
	version: id(4),
	accountId,
	scopeVersion,
	destination: {
		id: "output",
		kind: "S3",
		prefix: "clips",
		bucket: "clips",
		credentialId: id(7),
	},
} satisfies ClipMethodSetting;
const modeOnly = {
	method: "BITMOVIN",
	version: legacySettings.version,
} satisfies ClipMethodSetting;
const resource = `https://workspace.example.test/api/library/${contentId}/clip-analyses`;
const url = `${resource}?expectedOrganizationId=${organizationId}`;
const destinationUrl = `${resource}/destinations?expectedOrganizationId=${organizationId}`;
const gatewayOrigin = "https://capture.example.test:7443";
const capture = {
	receiptId: id(8),
	providerInputId: id(9),
	storage: { key: "original/match.mp4" },
	proof: { expiresAt: Math.floor(Date.now() / 1000) + 60 },
};
const sourceAccount = {
	id: accountId,
	label: "Captured source account",
	resourceScopeVersion: scopeVersion,
	key: "test-account-secret",
};
const selectedDestination = {
	id: "editor-output",
	kind: "S3",
	credentialId: id(10),
	prefix: "selected/clips",
} as const;

function fixture(
	settings: ClipMethodSetting | null = legacySettings,
	role: "ADMIN" | "OPERATOR" | "VIEWER" = "ADMIN",
	initialSettingKey = settingKey,
) {
	vi.stubEnv("BITOVP_AISA_VOD_CLIPPING", "true");
	vi.stubEnv("BITOVP_CAPTURE_INPUT_BASE_URL", gatewayOrigin);
	vi.stubEnv("BITOVP_CAPTURE_INPUT_SECRET", "synthetic-test-value".repeat(2));
	readCapture.mockResolvedValue(capture);
	createProvider.mockReturnValue({ readBucket });
	readBucket.mockResolvedValue("verified-bucket");

	const findContent = vi.fn(async () => ({
		id: contentId,
		revision: 1,
		archived: false,
	}));
	const getAccount = vi.fn(async () => sourceAccount);
	const revealAccount = vi.fn(async () => sourceAccount);
	const getCredential = vi.fn(async () => ({ provider: "AWS_S3" }));
	const listCredentials = vi.fn();
	const storedSettings = new Map<string, ClipMethodSetting>();
	if (settings) storedSettings.set(initialSettingKey, settings);
	const findSetting = vi.fn(async ({ where }: { where: { key: string } }) => {
		const value = storedSettings.get(where.key);
		return value ? { value } : null;
	});
	const upsert = vi.fn(
		async ({
			where,
			update,
		}: {
			where: { key: string };
			update: { value: ClipMethodSetting };
		}) => storedSettings.set(where.key, update.value),
	);
	const createTask = vi.fn(
		async ({
			data,
		}: {
			data: Prisma.VodClipOperationUncheckedCreateInput;
		}) => ({
			...data,
			id: id(11),
			state: "QUEUED",
			createdAt: new Date(0),
			analysisTaskId: data.analysisTaskId ?? null,
			renders: [],
		}),
	);
	const findTask = vi
		.fn<(query: unknown) => Promise<object | null>>()
		.mockResolvedValue(null);
	const tables = {
		appSetting: { findUnique: findSetting, upsert },
		content: { findUnique: findContent },
		contentRevision: {
			findFirst: async () => ({
				id: revisionId,
				source: { accountId },
				revision: 1,
				content: { revision: 1, archived: false },
			}),
		},
		vodClipOperation: {
			findMany: async () => [],
			findFirst: findTask,
			create: createTask,
		},
		createRequest: { findFirst: async () => null },
	};
	vi.mocked(getServerContext).mockResolvedValue({
		tenant: { organizationId, role, isImpersonating: false },
		bitmovinAccounts: { get: getAccount, revealForEncoding: revealAccount },
		credentials: { get: getCredential, list: listCredentials },
		prisma: {
			...tables,
			$transaction: (action: (tx: typeof tables) => unknown) => action(tables),
		},
	} as unknown as ServerContext);
	return {
		findContent,
		getAccount,
		revealAccount,
		getCredential,
		listCredentials,
		findSetting,
		storedSettings,
		upsert,
		createTask,
		findTask,
	};
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});

it("shows an eligible source only from the exact current revision's captured input", async () => {
	fixture();
	const response = await listVodClips(new Request(url), contentId);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		canPrepare: true,
		sourceName: "match.mp4",
	});
	expect(readCapture).toHaveBeenCalledWith(
		expect.objectContaining({
			organizationId,
			contentId,
			contentRevisionId: revisionId,
			accountId,
			scopeVersion,
		}),
	);
});

function prepareRequest(destination?: typeof selectedDestination) {
	return prepareVodClips(
		new Request(url, {
			method: "POST",
			body: JSON.stringify({
				settingsVersion: modeOnly.version,
				contentRevision: 1,
				destination,
			}),
		}),
		contentId,
	);
}

it("does not accept preparation without an outstanding captured capability", async () => {
	const { createTask } = fixture();
	readCapture.mockResolvedValue(null);
	const response = await prepareRequest();
	expect(response.status).toBe(422);
	expect(await response.json()).toMatchObject({
		error: "VOD_CLIP_SOURCE_UNVERIFIED",
	});
	expect(readCapture).toHaveBeenCalled();
	expect(createTask).not.toHaveBeenCalled();
});

function selectApiMode(expectedVersion: string | null) {
	return patchClipMethod(
		new Request("https://workspace.example.test/api/settings/clip-editing", {
			method: "PATCH",
			body: JSON.stringify({ method: "BITMOVIN", expectedVersion }),
		}),
	);
}

it("enables the API mode without resolving a provider account or credentials", async () => {
	const { getAccount, revealAccount, getCredential, upsert } = fixture(null);
	const response = await selectApiMode(null);
	expect(response.status).toBe(200);
	const expected = { method: "BITMOVIN", version: expect.any(String) };
	expect(await response.json()).toEqual({ ...expected, providerEnabled: true });
	expect(upsert).toHaveBeenCalledWith(
		expect.objectContaining({
			where: { key: settingKey },
			create: { key: settingKey, value: expected },
			update: { value: expected },
		}),
	);
	expect(getAccount).not.toHaveBeenCalled();
	expect(revealAccount).not.toHaveBeenCalled();
	expect(getCredential).not.toHaveBeenCalled();
	expect(createProvider).not.toHaveBeenCalled();
});

it("reads the legacy destination and saves its fallback only under the new setting key", async () => {
	const { findSetting, revealAccount, getCredential, upsert, storedSettings } =
		fixture(legacySettings, "ADMIN", legacySettingKey);
	const response = await selectApiMode(legacySettings.version);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		...legacySettings,
		providerEnabled: true,
	});
	expect(findSetting).toHaveBeenNthCalledWith(1, {
		where: { key: settingKey },
	});
	expect(findSetting).toHaveBeenNthCalledWith(2, {
		where: { key: legacySettingKey },
	});
	expect(upsert).toHaveBeenCalledExactlyOnceWith({
		where: { key: settingKey },
		create: { key: settingKey, value: legacySettings },
		update: { value: legacySettings },
	});
	expect(storedSettings.get(legacySettingKey)).toBe(legacySettings);
	expect(storedSettings.get(settingKey)).toEqual(legacySettings);
	expect(revealAccount).not.toHaveBeenCalled();
	expect(getCredential).not.toHaveBeenCalled();
	expect(readBucket).not.toHaveBeenCalled();
});

it("pins the selected output and its verified bucket to a new analysis", async () => {
	const { createTask, getAccount, getCredential, revealAccount } = fixture({
		...legacySettings,
		accountId: id(12),
		scopeVersion: id(13),
	});
	const response = await prepareRequest(selectedDestination);
	expect(response.status).toBe(202);
	expect(await response.json()).toMatchObject({ id: id(11), kind: "ANALYSIS" });
	expect(getAccount).toHaveBeenCalledExactlyOnceWith(accountId);
	expect(revealAccount).toHaveBeenCalledExactlyOnceWith(accountId);
	expect(getCredential).toHaveBeenCalledExactlyOnceWith(
		selectedDestination.credentialId,
	);
	expect(createProvider).toHaveBeenCalledExactlyOnceWith(sourceAccount);
	expect(readBucket).toHaveBeenCalledExactlyOnceWith(
		"outputs",
		"S3",
		selectedDestination.id,
	);
	expect(createTask).toHaveBeenCalledExactlyOnceWith({
		data: expect.objectContaining({
			kind: "ANALYSIS",
			contentId,
			contentRevisionId: revisionId,
			outputCredentialId: selectedDestination.credentialId,
			binding: {
				accountId,
				scopeVersion,
				contentRevisionId: revisionId,
				source: {
					id: capture.providerInputId,
					receiptId: capture.receiptId,
					proofHash: hashEditingEvidence(capture.proof),
					gatewayOrigin,
				},
				destination: { ...selectedDestination, bucket: "verified-bucket" },
			},
		}),
	});
});

it("requires an output selection when the organization stores only the API mode", async () => {
	const { createTask, revealAccount } = fixture(modeOnly);
	const response = await prepareRequest();
	expect(response.status).toBe(422);
	expect(await response.json()).toMatchObject({
		error: "VOD_CLIP_DESTINATION_UNVERIFIED",
	});
	expect(readCapture).toHaveBeenCalledOnce();
	expect(revealAccount).not.toHaveBeenCalled();
	expect(createTask).not.toHaveBeenCalled();
});

it("generates clips at the selected analysis destination even with a different legacy default", async () => {
	const { createTask, findTask, revealAccount } = fixture(legacySettings);
	const analysisTaskId = id(15);
	const binding = {
		accountId,
		scopeVersion,
		contentRevisionId: revisionId,
		source: {
			id: capture.providerInputId,
			receiptId: capture.receiptId,
			proofHash: hashEditingEvidence(capture.proof),
			gatewayOrigin,
		},
		destination: { ...selectedDestination, bucket: "verified-bucket" },
	};
	findTask.mockResolvedValueOnce({
		id: analysisTaskId,
		contentRevisionId: revisionId,
		providerId: "prepared-analysis",
		preparedSource: { key: "selected/clips/source.mp4" },
		binding,
	});
	const response = await generateVodClips(
		new Request(`${resource}/${analysisTaskId}/clipping-jobs`, {
			method: "POST",
			body: JSON.stringify({
				settingsVersion: modeOnly.version,
				requestKey: id(16),
				prompt: "A short clip",
				subtitles: false,
			}),
		}),
		contentId,
		analysisTaskId,
	);
	expect(response.status).toBe(202);
	expect(createTask).toHaveBeenCalledExactlyOnceWith({
		data: expect.objectContaining({
			analysisTaskId,
			kind: "CLIP",
			binding,
			outputCredentialId: selectedDestination.credentialId,
		}),
	});
	expect(revealAccount).not.toHaveBeenCalled();
});

it.each([
	{
		role: "VIEWER",
		organization: organizationId,
		status: 403,
		error: "CLIP_WRITE_FORBIDDEN",
	},
	{
		role: "ADMIN",
		organization: id(12),
		status: 409,
		error: "CLIP_CONTEXT_CHANGED",
	},
] as const)("refuses $role with $error before reading output resources", async ({
	role,
	organization,
	status,
	error,
}) => {
	const { findContent, getAccount, revealAccount, listCredentials } = fixture(
		modeOnly,
		role,
	);
	const request = new Request(
		`${resource}/destinations?expectedOrganizationId=${organization}`,
	);
	const response = await listVodClipDestinations(request, contentId);
	expect(response.status).toBe(status);
	expect(await response.json()).toMatchObject({ error });
	expect(findContent).not.toHaveBeenCalled();
	expect(getAccount).not.toHaveBeenCalled();
	expect(revealAccount).not.toHaveBeenCalled();
	expect(listCredentials).not.toHaveBeenCalled();
	expect(createSdk).not.toHaveBeenCalled();
});

it("lists safe output choices for the captured source account and supported credentials", async () => {
	const { getAccount, revealAccount, listCredentials } = fixture(
		modeOnly,
		"OPERATOR",
	);
	listCredentials.mockResolvedValue([
		{
			id: id(10),
			label: "Library S3 credential",
			provider: "AWS_S3",
			key: "test-s3-secret",
		},
		{
			id: id(14),
			label: "Library GCS credential",
			provider: "GCS_SERVICE_ACCOUNT",
			key: "test-gcs-secret",
		},
		{ id: id(15), label: "Other credential", provider: "HTTP_BASIC" },
	]);
	const s3 = vi.fn().mockResolvedValue({
		items: [
			{
				id: "s3-output",
				name: "Library S3 output",
				bucketName: "library-s3",
				secretAccessKey: "test-output-secret",
			},
		],
		totalCount: 1,
	});
	const gcsServiceAccount = vi.fn().mockResolvedValue({
		items: [
			{
				id: "gcs-output",
				name: null,
				bucketName: "library-gcs",
				privateKey: "test-output-secret",
			},
		],
		totalCount: 1,
	});
	createSdk.mockReturnValue({
		encoding: {
			outputs: {
				s3: { list: s3 },
				gcsServiceAccount: { list: gcsServiceAccount },
			},
		},
	});
	const response = await listVodClipDestinations(
		new Request(destinationUrl),
		contentId,
	);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("private, no-store");
	expect(getAccount).toHaveBeenCalledExactlyOnceWith(accountId);
	expect(revealAccount).toHaveBeenCalledExactlyOnceWith(accountId);
	expect(createSdk).toHaveBeenCalledTimes(2);
	for (const [resolvedAccount] of createSdk.mock.calls)
		expect(resolvedAccount).toBe(sourceAccount);
	expect(s3).toHaveBeenCalledExactlyOnceWith({ offset: 0, limit: 100 });
	expect(gcsServiceAccount).toHaveBeenCalledExactlyOnceWith({
		offset: 0,
		limit: 100,
	});
	expect(await response.json()).toEqual({
		accountName: sourceAccount.label,
		outputs: [
			{
				id: "s3-output",
				label: "Library S3 output",
				kind: "S3",
				bucket: "library-s3",
			},
			{
				id: "gcs-output",
				label: "library-gcs",
				kind: "GCS_SERVICE_ACCOUNT",
				bucket: "library-gcs",
			},
		],
		credentials: [
			{ id: id(10), label: "Library S3 credential", kind: "S3" },
			{
				id: id(14),
				label: "Library GCS credential",
				kind: "GCS_SERVICE_ACCOUNT",
			},
		],
	});
});
