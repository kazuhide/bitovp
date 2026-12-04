import {
	type ClipMethodSetting,
	hashEditingEvidence,
	vodClipEnabled,
} from "@bitovp/core";
import type { Prisma } from "@bitovp/db";
import { afterEach, expect, it, vi } from "vitest";
import { getServerContext, type ServerContext } from "./context";
import {
	clipMethodPreferences,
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
vi.mock("@bitovp/core", async (original) => {
	const core = await original<typeof import("@bitovp/core")>();
	return {
		...core,
		createVodClipClient: createProvider,
		vodClipEnabled: vi.fn(core.vodClipEnabled),
	};
});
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
) {
	vi.mocked(vodClipEnabled).mockReturnValue(true);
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
	if (settings?.method === "BITMOVIN" && !("destination" in settings)) {
		storedSettings.set(legacySettingKey, {
			method: "LOCAL",
			version: settings.version,
		});
		storedSettings.set(settingKey, settings);
	} else if (settings) {
		storedSettings.set(legacySettingKey, settings);
	}
	const findSettings = vi.fn(
		async ({ where }: { where: { key: { in: string[] } } }) =>
			where.key.in.flatMap((key) => {
				const value = storedSettings.get(key);
				return value ? [{ key, value }] : [];
			}),
	);
	const upsert = vi.fn(
		async ({
			where,
			update,
		}: {
			where: { key: string };
			update: { value: ClipMethodSetting };
		}) => storedSettings.set(where.key, update.value),
	);
	const deleteSettings = vi.fn(
		async ({ where }: { where: { key: string } }) => ({
			count: storedSettings.delete(where.key) ? 1 : 0,
		}),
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
		appSetting: { findMany: findSettings, upsert, deleteMany: deleteSettings },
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
		createRequest: { findFirst: async () => null, create: async () => ({}) },
	};
	const transaction = vi.fn(async (action: (tx: typeof tables) => unknown) =>
		action(tables),
	);
	vi.mocked(getServerContext).mockResolvedValue({
		tenant: { organizationId, role, isImpersonating: false },
		bitmovinAccounts: { get: getAccount, revealForEncoding: revealAccount },
		credentials: { get: getCredential, list: listCredentials },
		prisma: {
			...tables,
			appSetting: { findMany: findSettings },
			$transaction: transaction,
		},
	} as unknown as ServerContext);
	return {
		findContent,
		getAccount,
		revealAccount,
		getCredential,
		listCredentials,
		findSettings,
		storedSettings,
		deleteSettings,
		transaction,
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

function selectMode(
	method: ClipMethodSetting["method"],
	expectedVersion: string | null,
) {
	return patchClipMethod(
		new Request("https://workspace.example.test/api/settings/clip-editing", {
			method: "PATCH",
			body: JSON.stringify({ method, expectedVersion }),
		}),
	);
}

it("refuses provider settings and new analysis under the release hold", async () => {
	const { createTask, getAccount, upsert } = fixture();
	vi.mocked(vodClipEnabled).mockReset();
	vi.stubEnv("BITOVP_AISA_VOD_CLIPPING", "true");

	expect(await clipMethodPreferences(await getServerContext())).toEqual({
		...legacySettings,
		providerEnabled: false,
	});
	for (const response of [
		await selectMode("BITMOVIN", legacySettings.version),
		await prepareRequest(selectedDestination),
	]) {
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: "VOD_CLIP_API_UNAVAILABLE",
		});
	}
	const history = await listVodClips(new Request(url), contentId);
	expect(history.status).toBe(200);
	expect(await history.json()).toMatchObject({
		providerEnabled: false,
		canPrepare: false,
		canGenerate: false,
	});
	expect(getAccount).not.toHaveBeenCalled();
	expect(upsert).not.toHaveBeenCalled();
	expect(createTask).not.toHaveBeenCalled();
	expect(createProvider).not.toHaveBeenCalled();
});

it("enables API mode and writes the old-compatible local fallback in the same transaction", async () => {
	const {
		getAccount,
		revealAccount,
		getCredential,
		upsert,
		storedSettings,
		transaction,
	} = fixture(null);
	const response = await selectMode("BITMOVIN", null);
	expect(response.status).toBe(200);
	const settings = await response.json();
	expect(settings).toEqual({
		method: "BITMOVIN",
		version: expect.any(String),
		providerEnabled: true,
	});
	const expected = { method: "BITMOVIN", version: settings.version };
	const fallback = { method: "LOCAL", version: settings.version };
	expect(transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
		isolationLevel: "Serializable",
	});
	expect(upsert).toHaveBeenCalledTimes(2);
	expect(upsert).toHaveBeenCalledWith({
		where: { key: settingKey },
		create: { key: settingKey, value: expected },
		update: { value: expected },
	});
	expect(upsert).toHaveBeenCalledWith({
		where: { key: legacySettingKey },
		create: { key: legacySettingKey, value: fallback },
		update: { value: fallback },
	});
	expect(storedSettings.get(legacySettingKey)).toEqual(fallback);
	expect(storedSettings.get(settingKey)).toEqual(expected);
	expect(await clipMethodPreferences(await getServerContext())).toEqual(
		settings,
	);
	expect(getAccount).not.toHaveBeenCalled();
	expect(revealAccount).not.toHaveBeenCalled();
	expect(getCredential).not.toHaveBeenCalled();
	expect(createProvider).not.toHaveBeenCalled();
});

it("preserves a compatible legacy destination when the API mode is saved unchanged", async () => {
	const {
		findSettings,
		revealAccount,
		getCredential,
		upsert,
		deleteSettings,
		storedSettings,
	} = fixture(legacySettings);
	const response = await selectMode("BITMOVIN", legacySettings.version);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		...legacySettings,
		providerEnabled: true,
	});
	expect(findSettings).toHaveBeenNthCalledWith(1, {
		where: { key: { in: [legacySettingKey, settingKey] } },
		select: { key: true, value: true },
	});
	expect(upsert).toHaveBeenCalledExactlyOnceWith({
		where: { key: legacySettingKey },
		create: { key: legacySettingKey, value: legacySettings },
		update: { value: legacySettings },
	});
	expect(deleteSettings).toHaveBeenCalledExactlyOnceWith({
		where: { key: settingKey },
	});
	expect(storedSettings.get(legacySettingKey)).toEqual(legacySettings);
	expect(storedSettings.has(settingKey)).toBe(false);
	expect(revealAccount).not.toHaveBeenCalled();
	expect(getCredential).not.toHaveBeenCalled();
	expect(readBucket).not.toHaveBeenCalled();
});

it("saves an explicit local choice in the original row and removes the API-mode shadow", async () => {
	const { storedSettings, deleteSettings } = fixture(modeOnly);
	const response = await selectMode("LOCAL", modeOnly.version);
	expect(response.status).toBe(200);
	const settings = await response.json();
	expect(settings).toEqual({
		method: "LOCAL",
		version: expect.any(String),
		providerEnabled: true,
	});
	expect(settings.version).not.toBe(modeOnly.version);
	expect(storedSettings.get(legacySettingKey)).toEqual({
		method: "LOCAL",
		version: settings.version,
	});
	expect(deleteSettings).toHaveBeenCalledExactlyOnceWith({
		where: { key: settingKey },
	});
	expect(storedSettings.has(settingKey)).toBe(false);
	expect(await clipMethodPreferences(await getServerContext())).toEqual(
		settings,
	);
});

it.each([
	{ method: "LOCAL", version: id(16) },
	{ ...legacySettings, version: id(16) },
] satisfies ClipMethodSetting[])("honors a $method choice saved by the previous release over a stale API-mode shadow", async (legacyChoice) => {
	const { storedSettings } = fixture(modeOnly);
	expect(await clipMethodPreferences(await getServerContext())).toMatchObject(
		modeOnly,
	);
	storedSettings.set(legacySettingKey, legacyChoice);
	expect(await clipMethodPreferences(await getServerContext())).toEqual({
		...legacyChoice,
		providerEnabled: true,
	});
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
	{ matchesJob: true, launchedClip: false },
	{ matchesJob: true, launchedClip: true },
	{ matchesJob: false, launchedClip: false },
])("uses a correctly attached standalone analysis ($matchesJob) and reuses an automatic request ($launchedClip)", async ({
	matchesJob,
	launchedClip,
}) => {
	const { createTask, findTask } = fixture(modeOnly);
	const analysisTaskId = id(15);
	const encodingJobId = id(16);
	const binding = {
		kind: "ENCODING",
		encodingJobId,
		accountId,
		scopeVersion,
		renderSource: true,
		source: {
			kind: "S3",
			credentialId: id(17),
			bucket: "input-bucket",
			key: "video.mp4",
			inputKey: "input",
			id: id(18),
		},
		destination: {
			...selectedDestination,
			bucket: "verified-bucket",
			outputKey: "output",
			id: id(21),
		},
	};
	findTask.mockResolvedValueOnce({
		id: analysisTaskId,
		encodingJobId: matchesJob ? encodingJobId : id(19),
		contentRevisionId: revisionId,
		providerId: "prepared-analysis",
		preparedSource: { key: "selected/clips/source.mp4" },
		binding,
	});
	const prompt = "Use the opening shot";
	const requestHash = hashEditingEvidence({
		analysisTaskId,
		prompt,
		subtitles: false,
	});
	if (launchedClip)
		findTask.mockImplementation(async (args) => {
			const { where } = args as { where: { requestHash?: string } };
			return where.requestHash === requestHash
				? {
						id: id(22),
						kind: "CLIP",
						state: "WAITING_FOR_ANALYSIS",
						createdAt: new Date(0),
						analysisTaskId,
					}
				: null;
		});
	const response = await generateVodClips(
		new Request(`${resource}/${analysisTaskId}/clipping-jobs`, {
			method: "POST",
			body: JSON.stringify({
				settingsVersion: modeOnly.version,
				requestKey: id(20),
				prompt,
				subtitles: false,
			}),
		}),
		contentId,
		analysisTaskId,
	);
	if (matchesJob) {
		expect(response.status).toBe(202);
		if (launchedClip) {
			expect(await response.json()).toMatchObject({ id: id(22) });
			expect(createTask).not.toHaveBeenCalled();
			return;
		}
		expect(createTask).toHaveBeenCalledExactlyOnceWith({
			data: expect.objectContaining({
				encodingJobId,
				contentId,
				contentRevisionId: revisionId,
				analysisTaskId,
				kind: "CLIP",
				requestHash,
				binding,
			}),
		});
	} else {
		expect(response.status).toBe(409);
		expect(createTask).not.toHaveBeenCalled();
	}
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

type OutputPage = { items?: unknown[] | null; totalCount: number };
type ReadOutputPage = (page: {
	offset: number;
	limit: number;
}) => Promise<OutputPage>;
type ObserveResponse = (url: string, response: Response) => Promise<void>;

function mockDestinationSdk(s3: ReadOutputPage, gcs?: ReadOutputPage) {
	createSdk.mockImplementation(
		(_account, _signal, observeResponse?: ObserveResponse) => {
			function output(kind: string, read?: ReadOutputPage) {
				return {
					list: async (page: Parameters<ReadOutputPage>[0]) => {
						if (!read) throw new Error("Unexpected provider output family");
						const result = await read(page);
						await observeResponse?.(
							`https://api.bitmovin.com/v1/encoding/outputs/${kind}`,
							Response.json({ status: "SUCCESS", data: { result } }),
						);
						return { ...result, items: result.items ?? [] };
					},
				};
			}
			return {
				encoding: {
					outputs: {
						s3: output("s3", s3),
						gcsServiceAccount: output("gcs-service-account", gcs),
					},
				},
			};
		},
	);
}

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
	mockDestinationSdk(s3, gcsServiceAccount);
	const response = await listVodClipDestinations(
		new Request(destinationUrl),
		contentId,
	);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("private, no-store");
	expect(getAccount).toHaveBeenCalledExactlyOnceWith(accountId);
	expect(revealAccount).toHaveBeenCalledExactlyOnceWith(accountId);
	expect(createSdk).toHaveBeenCalledTimes(2);
	for (const [
		resolvedAccount,
		signal,
		observeResponse,
		beforeFetch,
		redirect,
	] of createSdk.mock.calls) {
		expect(resolvedAccount).toBe(sourceAccount);
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(typeof observeResponse).toBe("function");
		expect(beforeFetch).toBeUndefined();
		expect(redirect).toBe("error");
	}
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

it.each([
	["missing", { totalCount: 0 }],
	["null", { items: null, totalCount: 0 }],
] as const)("rejects an upstream page with %s items despite SDK normalization", async (_description, page) => {
	const { listCredentials } = fixture(modeOnly);
	listCredentials.mockResolvedValue([
		{ id: id(10), label: "Library S3 credential", provider: "AWS_S3" },
	]);
	const s3 = vi.fn().mockResolvedValue(page);
	mockDestinationSdk(s3);
	const response = await listVodClipDestinations(
		new Request(destinationUrl),
		contentId,
	);
	expect(s3).toHaveBeenCalledExactlyOnceWith({ offset: 0, limit: 100 });
	expect(response.status).toBe(502);
	expect(await response.json()).toMatchObject({
		error: "VOD_CLIP_DESTINATION_UNAVAILABLE",
	});
});
