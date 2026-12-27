import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { localizedCustomerError } from "@/lib/customer-error";
import { messagesFor, translate } from "@/lib/i18n";
import type { Translator } from "@/lib/i18n/context";

/**
 * C36 / WP-A2 — the direct registration path is PREFLIGHTED.
 *
 * Measured 2026-09-02 (channel 0645c2f1): `POST …/insertable-content` took a
 * 23.976 fps / 44.1 kHz clip against a 30 fps / 48 kHz ingest, Bitmovin said
 * READY one second later, and both scheduled insertions reached provider
 * ERROR 21 s after scheduling. Every arm below asserts what the route does
 * BEFORE anything is created at the provider.
 */

const getAccount = vi.fn();
const revealApiKey = vi.fn();
const writeAuditLog = vi.fn();
const channelFindUnique = vi.fn();
const runFindFirst = vi.fn();
const inspectionFindFirst = vi.fn();
const inspectionCreate = vi.fn();
const inspectionUpdate = vi.fn();
const inspectionFindUnique = vi.fn();
const headObject = vi.fn();
const identity = { versionId: "A", size: 2048, etag: "etag" };
const rows = new Map<string, ReturnType<typeof inspection>>();
type Receipt = {
	resourceId: string;
	requestKey: string;
	requestSha256: string;
	kind: string;
};
const receipts = new Map<string, Receipt>();
const receiptRead = vi.fn(async ({ where }: { where: Partial<Receipt> }) => {
	const receipt = receipts.get(where.requestKey ?? "");
	return receipt &&
		Object.entries(where).every(
			([key, value]) => receipt[key as keyof Receipt] === value,
		)
		? receipt
		: null;
});
const prisma = {
	liveChannel: { findUnique: channelFindUnique },
	liveChannelRun: { findFirst: runFindFirst },
	storageInspection: {
		findFirst: async (args: { where: { objectKey: string } }) => {
			const row = await inspectionFindFirst(args);
			if (!row) return null;
			const result = { ...row, objectKey: args.where.objectKey };
			rows.set(row.id, result);
			return result;
		},
		findUnique: inspectionFindUnique,
		create: inspectionCreate,
		update: inspectionUpdate,
	},
	createRequest: {
		findFirst: receiptRead,
		create: async ({ data }: { data: Receipt }) => {
			if (receipts.has(data.requestKey)) throw new Error("duplicate");
			receipts.set(data.requestKey, data);
			return data;
		},
		updateMany: async ({
			where,
			data,
		}: {
			where: Receipt;
			data: Partial<Receipt>;
		}) => {
			const receipt = await receiptRead({ where });
			if (!receipt) return { count: 0 };
			receipts.set(where.requestKey, { ...receipt, ...data });
			return { count: 1 };
		},
	},
	$transaction: (run: (tx: unknown) => Promise<unknown>) => run(prisma),
	slateNormalization: {
		create: (...args: unknown[]) => normalizationCreate(...args),
		update: (...args: unknown[]) => normalizationUpdate(...args),
	},
};
const credentialGet = vi.fn();
const credentialList = vi.fn();
const queueAdd = vi.fn();
const listObjects = vi.fn();

const contentCreate = vi.fn();
const normalizationCreate = vi.fn();
const normalizationUpdate = vi.fn();
const normalizeQueueAdd = vi.fn();
const s3InputCreate = vi.fn();
const inputTypeGet = vi.fn();
const genericS3Get = vi.fn();
const azureGet = vi.fn();
const s3Get = vi.fn();
const gcsGet = vi.fn();
const revealVersioned = vi.fn();

vi.mock("@/lib/server/context", () => ({
	getServerContext: () => ({
		tenant: owner,
		bitmovinAccounts: { get: getAccount, revealApiKey },
		prisma,
		credentials: {
			get: credentialGet,
			list: credentialList,
			revealVersioned,
		},
	}),
}));

vi.mock("@/lib/server/audit", () => ({
	writeAuditLog: (...args: unknown[]) => writeAuditLog(...args),
}));

vi.mock("@/lib/server/queue", () => ({
	getStorageInspectQueue: () => ({ add: queueAdd }),
	getSlateNormalizeQueue: () => ({ add: normalizeQueueAdd }),
}));

vi.mock("@/lib/server/storage", () => ({
	browserForCredentialId: async () => ({
		listObjects,
		headObject,
		dispose: () => {},
	}),
}));

vi.mock("@bitmovin/api-sdk", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@bitmovin/api-sdk")>();
	return {
		...sdk,
		default: class MockBitmovinApi {
			encoding = {
				encodings: {
					live: {
						insertableContent: { create: contentCreate, list: vi.fn() },
					},
				},
				inputs: {
					type: { get: inputTypeGet },
					s3: { create: s3InputCreate, get: s3Get },
					genericS3: { create: vi.fn(), get: genericS3Get },
					gcs: { create: vi.fn(), get: gcsGet },
					azure: { create: vi.fn(), get: azureGet },
				},
			};
		},
	};
});

import { POST as PREFLIGHT } from "./preflight/route";
import { POST } from "./route";

const ACCOUNT_ID = "3f1f0e8e-2c5b-4a4e-9a64-0f6f4d2c9b11";
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const owner = {
	actorUserId: OWNER_ID,
	effectiveUserId: OWNER_ID,
	actor: `user:${OWNER_ID}`,
	role: "ADMIN",
	actorRole: "ADMIN",
	isImpersonating: false,
};
const CHANNEL_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
const ENCODING_ID = "11112222-3333-4444-8555-666677778888";
const INPUT_ID = "aaaabbbb-cccc-4ddd-8eee-ffff00001111";
const CREDENTIAL_ID = "00000000-0000-4000-8000-0000000000c1";
const INSPECTION_ID = "00000000-0000-4000-8000-0000000000f1";
const NORMALIZATION_ID = "00000000-0000-4000-8000-0000000000n1".replace(
	"n",
	"a",
);

const params = { params: Promise.resolve({ id: CHANNEL_ID }) };
const stored = (
	provider: string,
	config: Record<string, unknown>,
	id = CREDENTIAL_ID,
) => ({
	id,
	provider,
	config,
	label: "in",
	updatedAt: new Date("2026-09-01T13:00:00Z"),
});
const genericInput = {
	bucketName: "in",
	host: "storage.example.org",
	port: 443,
	ssl: true,
	accessStyle: "PATH",
	accessKey: "fixture-access-id",
};
function genericStorage() {
	inputTypeGet.mockResolvedValue({ type: "GENERIC_S3" });
	genericS3Get.mockResolvedValue(genericInput);
	const credential = stored("GENERIC_S3", {
		host: genericInput.host,
		port: 443,
		ssl: true,
		accessStyle: "PATH",
	});
	credentialGet.mockResolvedValue(credential);
	credentialList.mockResolvedValue([credential]);
	revealVersioned.mockResolvedValue({
		...credential,
		secret: JSON.stringify({ accessKeyId: genericInput.accessKey }),
	});
}
const SOURCE = {
	credentialId: CREDENTIAL_ID,
	bucket: "in",
	key: "slates/brb.mkv",
};

/** The 2026-09-02 ingest: 1280×720 @ 30 fps, AAC 48 kHz stereo. */
const INGEST_MEDIA = {
	video: { codec: "h264", width: 1280, height: 720, frameRate: 30 },
	audio: [{ codec: "aac", sampleRate: 48000, channels: 2 }],
};

/** AWOLNATION_muxed.mkv as ffprobe reported it. */
const MISMATCHED_PROBE = {
	format: { format_name: "matroska,webm" },
	streams: [
		{
			codec_type: "video",
			codec_name: "h264",
			width: 1280,
			height: 720,
			r_frame_rate: "24000/1001",
		},
		{
			codec_type: "audio",
			codec_name: "aac",
			sample_rate: "44100",
			channels: 2,
		},
	],
};

const MATCHING_PROBE = {
	format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
	streams: [
		{
			codec_type: "video",
			codec_name: "h264",
			width: 1280,
			height: 720,
			r_frame_rate: "30/1",
		},
		{
			codec_type: "audio",
			codec_name: "aac",
			sample_rate: "48000",
			channels: 2,
		},
	],
};

/** : the same clip as MPEG-TS — registers inline, as it is. */
const MATCHING_TS_PROBE = {
	...MATCHING_PROBE,
	format: { format_name: "mpegts" },
};

function inspection(
	status: string,
	probe: unknown = null,
	error: string | null = null,
) {
	return {
		id: INSPECTION_ID,
		credentialId: CREDENTIAL_ID,
		slateSourceIdentity: identity,
		sourceIdentity:
			status === "FINISHED" || status === "ERROR" ? identity : null,
		handoffKind: "SLATE",
		verifyAudioCopy: false,
		handoffFailure: null as string | null,
		status,
		bucket: SOURCE.bucket,
		objectKey: SOURCE.key,
		probe,
		bytesRead: probe ? 1024 : null,
		error,
		createdAt: new Date("2026-09-02T13:00:00Z"),
		updatedAt: new Date("2026-09-02T13:00:05Z"),
	};
}

function post(body: unknown, handler = POST) {
	return handler(
		new Request("http://test/insertable-content", {
			method: "POST",
			body: JSON.stringify(body),
		}),
		params,
	);
}

const tFor = (locale: "en" | "ja"): Translator => {
	const messages = messagesFor(locale);
	return (key, values) => translate(messages, key, values);
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW", "true");
	vi.stubEnv("BITOVP_AISA_LIVE_PREVIEW_USER_ID", OWNER_ID);
	vi.stubEnv("MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
	getAccount.mockResolvedValue({ id: ACCOUNT_ID, tenantOrgId: null });
	revealApiKey.mockResolvedValue("bm-api-key");
	channelFindUnique.mockResolvedValue({
		status: "RUNNING",
		bitmovinEncodingId: ENCODING_ID,
		bitmovinAccountId: ACCOUNT_ID,
		lastHeartbeat: null,
		runs: [{ lastHeartbeat: null }],
	});
	runFindFirst.mockResolvedValue({
		ingestMedia: INGEST_MEDIA,
		lastHeartbeat: null,
	});
	const credential = stored("AWS_S3", { region: "ap-northeast-1" });
	credentialGet.mockResolvedValue(credential);
	credentialList.mockResolvedValue([
		{ id: CREDENTIAL_ID, provider: "AWS_S3", label: "in" },
	]);
	const secret = JSON.stringify({
		accessKeyId: "AKIAFAKE",
		secretAccessKey: "fake-secret-value",
	});
	revealVersioned.mockResolvedValue({ ...credential, secret });
	rows.clear();
	receipts.clear();
	headObject.mockReset().mockResolvedValue(identity);
	inspectionFindUnique
		.mockReset()
		.mockImplementation(async ({ where }) => rows.get(where.id) ?? null);
	inspectionCreate.mockImplementation(async ({ data }) => {
		const row = { ...inspection("PENDING"), ...data };
		rows.set(row.id, row);
		return row;
	});
	queueAdd.mockResolvedValue(undefined);
	s3InputCreate.mockResolvedValue({ id: INPUT_ID });
	contentCreate.mockResolvedValue({
		id: "content-1",
		name: "slate",
		status: "CREATED",
	});
	normalizationCreate.mockImplementation(
		async (args: { data: Record<string, unknown> }) => ({
			id: NORMALIZATION_ID,
			...args.data,
			target: null,
			error: null,
			registeredKey: null,
			normalized: false,
			insertableContentId: null,
			createdAt: new Date("2026-09-13T12:00:00Z"),
			updatedAt: new Date("2026-09-13T12:00:00Z"),
		}),
	);
	normalizeQueueAdd.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("POST /api/live-channels/[id]/insertable-content — the C36 preflight", () => {
	it.each([
		true,
		false,
	])("keeps AISA conversion work out of an unbound later airing (ingest known: %s)", async (ingestKnown) => {
		channelFindUnique.mockResolvedValue({
			origin: "MANAGED",
			plan: {
				start: { aiSceneAnalysisLive: { preset: "AISA_PREVIEW_MANAGED" } },
			},
			status: "RUNNING",
			bitmovinEncodingId: ENCODING_ID,
			bitmovinAccountId: ACCOUNT_ID,
		});
		if (!ingestKnown)
			runFindFirst.mockResolvedValue({
				ingestMedia: null,
				lastHeartbeat: null,
			});
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		const response = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			details: { code: "AISA_CONTENT_REQUIRES_COMPATIBLE_CLIP" },
		});
		expect(normalizationCreate).not.toHaveBeenCalled();
		expect(normalizeQueueAdd).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
	});
	it("registers a compatible TS clip directly on the AISA encoding after the same inspection", async () => {
		channelFindUnique.mockResolvedValue({
			origin: "MANAGED",
			plan: {
				start: { aiSceneAnalysisLive: { preset: "AISA_PREVIEW_MANAGED" } },
			},
			status: "RUNNING",
			bitmovinEncodingId: ENCODING_ID,
			bitmovinAccountId: ACCOUNT_ID,
		});
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		const response = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(response.status).toBe(201);
		expect(contentCreate).toHaveBeenCalledWith(ENCODING_ID, expect.anything());
		expect(normalizeQueueAdd).not.toHaveBeenCalled();
	});
	it("inspects a compatible AISA clip through the preflight endpoint without registering it", async () => {
		channelFindUnique.mockResolvedValue({
			origin: "MANAGED",
			plan: {
				start: { aiSceneAnalysisLive: { preset: "AISA_PREVIEW_MANAGED" } },
			},
			status: "RUNNING",
			bitmovinEncodingId: ENCODING_ID,
			bitmovinAccountId: ACCOUNT_ID,
		});
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		const response = await post(
			{ bitmovinAccountId: ACCOUNT_ID, source: SOURCE },
			PREFLIGHT,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			preparation: { action: "REGISTER_AS_IS" },
		});
		expect(contentCreate).not.toHaveBeenCalled();
		expect(normalizeQueueAdd).not.toHaveBeenCalled();
	});
	it("CPU-only refuses conversion but directly registers a matching slate", async ({
		onTestFinished,
	}) => {
		vi.stubEnv("BITOVP_LOCAL_GPU_ENABLED", "false");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const body = {
			bitmovinAccountId: ACCOUNT_ID,
			content: { name: "slate", source: SOURCE },
		};
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		const res = await post(body);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			details: { code: "LOCAL_GPU_DISABLED" },
		});
		expect(normalizationCreate).not.toHaveBeenCalled();
		expect(normalizeQueueAdd).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
		// A different checked source is independent of this CPU-only refusal.
		const otherSource = { ...SOURCE, key: "other.ts" };
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		expect(
			(await post({ ...body, content: { source: otherSource } })).status,
		).toBe(201);
	});

	it("row #330: the measured 2026-09-02 MKV is no longer refused — it is queued for conversion (202) before any input or content exists", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { name: "slate", source: SOURCE },
		});
		expect(res.status).toBe(202);
		const body = (await res.json()) as {
			normalization: { id: string; status: string; note: string };
			preflight: {
				verdict: string;
				preparation: { action: string; reasons: string[] };
				conversionDestination?: {
					bucket: string;
					keyPrefix: string;
					sameAsSource: boolean;
				};
				probe?: unknown;
			};
		};
		expect(body.normalization).toMatchObject({
			id: NORMALIZATION_ID,
			status: "QUEUED",
		});
		// The row's reference to the key material never reaches the client.
		const raw = JSON.stringify(body.normalization);
		expect(raw).not.toContain(CREDENTIAL_ID);
		expect(raw).not.toContain("liveChannelId");
		expect(raw).not.toContain("bitmovinAccountId");
		expect(body.normalization.note).toContain("converted to MPEG-TS");
		expect(body.preflight.verdict).toBe("INCOMPATIBLE");
		expect(body.preflight.preparation.action).toBe("NORMALIZE");
		// No S3 output in this fixture's plan → next to the source, said so.
		expect(body.preflight.conversionDestination).toEqual({
			bucket: "in",
			keyPrefix: "slates",
			sameAsSource: true,
		});
		expect(body.normalization.note).toContain("→ in/slates");
		expect(body.preflight.preparation.reasons).toEqual([
			"container",
			"frame rate",
			"audio sample rate",
		]);
		expect(body.preflight.probe).toBeUndefined();
		expect(normalizationCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({
				liveChannelId: CHANNEL_ID,
				bitmovinAccountId: ACCOUNT_ID,
				name: "slate",
				credentialId: CREDENTIAL_ID,
				bucket: "in",
				sourceKey: "slates/brb.mkv",
				status: "QUEUED",
			}),
		});
		expect(normalizeQueueAdd).toHaveBeenCalledWith(
			"slate-normalize",
			{ slateNormalizationId: NORMALIZATION_ID },
			expect.objectContaining({ attempts: 1 }),
		);
		expect(s3InputCreate).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
		expect(writeAuditLog).not.toHaveBeenCalled();
	});
	it("the raw inputs shape keeps the 422, and it renders as catalogue copy in both locales, never the route's prose", async () => {
		genericStorage();
		listObjects.mockResolvedValue({ objects: [{ key: "slates/brb.mkv" }] });
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { inputs: [{ inputId: INPUT_ID, inputPath: "slates/brb.mkv" }] },
		});
		expect(res.status).toBe(422);
		const body = await res.json();
		const error = new ApiError(422, body.error, body.details);
		expect(localizedCustomerError(tFor("en"), error, "common.unknown")).toBe(
			tFor("en")("customerError.slateIncompatible"),
		);
		expect(localizedCustomerError(tFor("ja"), error, "common.unknown")).toBe(
			tFor("ja")("customerError.slateIncompatible"),
		);
	});
	it("admits a still image: registers it as kind image with no attribute refusal (row #329)", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", {
				format: { format_name: "png_pipe" },
				streams: [
					{ codec_type: "video", codec_name: "png", width: 1920, height: 1080 },
				],
			}),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { name: "brb", source: { ...SOURCE, key: "slates/brb.png" } },
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as {
			preflight: { verdict: string; kind?: string; differences?: unknown[] };
		};
		expect(body.preflight.verdict).toBe("OK");
		expect(body.preflight.kind).toBe("image");
		expect(body.preflight.differences ?? []).toEqual([]);
		expect(contentCreate).toHaveBeenCalledWith(
			ENCODING_ID,
			expect.objectContaining({
				inputs: [expect.objectContaining({ inputPath: "slates/brb.png" })],
			}),
		);
	});

	it("starts an inspection and answers 409 SLATE_UNINSPECTED when the object has never been probed", async () => {
		inspectionFindFirst.mockResolvedValue(null);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(409);
		const body = (await res.json()) as {
			details: { code: string; inspectionId: string };
		};
		expect(body.details.code).toBe("SLATE_UNINSPECTED");
		expect(body.details.inspectionId).toBe(INSPECTION_ID);
		expect(inspectionCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({
					credentialId: CREDENTIAL_ID,
					bucket: "in",
					objectKey: "slates/brb.mkv",
					status: "PENDING",
				}),
			}),
		);
		expect(queueAdd).toHaveBeenCalledWith(
			"storage-inspect",
			{ storageInspectionId: INSPECTION_ID },
			expect.objectContaining({ jobId: INSPECTION_ID }),
		);
		expect(contentCreate).not.toHaveBeenCalled();
	});

	it("does not start a second inspection while one is running", async () => {
		inspectionFindFirst.mockResolvedValue(inspection("RUNNING"));
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(409);
		expect(inspectionCreate).not.toHaveBeenCalled();
		expect(queueAdd).not.toHaveBeenCalled();
	});

	it("row #330: a movie with no ingest reference is parked WAITING_FOR_INPUT (202) and nothing is queued or created", async () => {
		runFindFirst.mockResolvedValue({ ingestMedia: null, lastHeartbeat: null });
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { name: "slate", source: SOURCE },
		});
		expect(res.status).toBe(202);
		const body = (await res.json()) as {
			normalization: { status: string; note: string };
			preflight: {
				verdict: string;
				standDown: string;
				preparation: { action: string; missing: string[] };
			};
		};
		expect(body.normalization.status).toBe("WAITING_FOR_INPUT");
		expect(body.normalization.note).toContain("waiting for the live input");
		expect(JSON.stringify(body.normalization)).not.toContain(CREDENTIAL_ID);
		expect(body.preflight.verdict).toBe("UNVERIFIED");
		expect(body.preflight.standDown).toBe("NO_INGEST_REFERENCE");
		expect(body.preflight.preparation).toEqual({
			action: "WAIT_FOR_INPUT",
			missing: ["ingest reference"],
		});
		expect(normalizationCreate).toHaveBeenCalledWith({
			data: expect.objectContaining({ status: "WAITING_FOR_INPUT" }),
		});
		expect(normalizeQueueAdd).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
	});
	it("row #330 follow-up: a plan with an S3 output names it as the conversion destination", async () => {
		channelFindUnique.mockResolvedValue({
			status: "RUNNING",
			bitmovinEncodingId: ENCODING_ID,
			bitmovinAccountId: ACCOUNT_ID,
			lastHeartbeat: null,
			runs: [{ lastHeartbeat: null }],
			plan: {
				outputs: [
					{
						key: "archive-s3",
						kind: "S3",
						credentialId: "4c885bd1-33ef-47b0-9506-3b765f91f324",
						bucket: "channel-output",
					},
				],
				muxings: [
					{ destination: { outputKey: "archive-s3", path: "chan-1/archive" } },
				],
				liveManifests: [],
			},
		});
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(202);
		const body = (await res.json()) as {
			normalization: { note: string };
			preflight: { conversionDestination: unknown };
		};
		expect(body.preflight.conversionDestination).toEqual({
			bucket: "channel-output",
			keyPrefix: "chan-1/archive/slates",
			sameAsSource: false,
		});
		expect(JSON.stringify(body)).not.toContain(
			"4c885bd1-33ef-47b0-9506-3b765f91f324",
		);
		expect(body.normalization.note).toContain(
			"→ channel-output/chan-1/archive/slates",
		);
	});

	it("row #330: the row is created BEFORE the enqueue, and an enqueue failure marks it ERROR and surfaces", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		normalizeQueueAdd.mockRejectedValueOnce(new Error("redis down"));
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(500);
		expect(normalizationCreate).toHaveBeenCalledTimes(1);
		expect(
			normalizationCreate.mock.invocationCallOrder[0] as number,
		).toBeLessThan(normalizeQueueAdd.mock.invocationCallOrder[0] as number);
		expect(normalizationUpdate).toHaveBeenCalledWith({
			where: { id: NORMALIZATION_ID },
			data: {
				status: "ERROR",
				error: expect.stringContaining("Enqueue failed"),
			},
		});
		expect(contentCreate).not.toHaveBeenCalled();
	});

	it("row #330: a picked file whose inspection ERRORED is refused (422), never registered unprobed", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("ERROR", null, "read timed out"),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(422);
		const body = (await res.json()) as {
			error: string;
			details: { code: string };
		};
		expect(body.details.code).toBe("SLATE_INCOMPATIBLE");
		expect(body.error).toContain("inspection failed");
		expect(normalizationCreate).not.toHaveBeenCalled();
		expect(normalizeQueueAdd).not.toHaveBeenCalled();
		expect(s3InputCreate).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
	});

	it("a caller-supplied description is kept as theirs on an inline registration (a still, no reference)", async () => {
		runFindFirst.mockResolvedValue({ ingestMedia: null, lastHeartbeat: null });
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", {
				format: { format_name: "png_pipe" },
				streams: [
					{ codec_type: "video", codec_name: "png", width: 1280, height: 720 },
				],
			}),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: {
				description: "operator note",
				source: { ...SOURCE, key: "slates/brb.png" },
			},
		});
		expect(res.status).toBe(201);
		expect(contentCreate).toHaveBeenCalledWith(
			ENCODING_ID,
			expect.objectContaining({ description: "operator note" }),
		);
	});
	it("a verified inline registration (matching MPEG-TS) stamps no description", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(201);
		// rev406 R1: an OK names its scope. This fixture's reference is
		// ffprobe-derived (channels known), so only profile/level/pixel format
		// are not comparable.
		const body = (await res.json()) as {
			preflight: { summary: string; preparation: { action: string } };
		};
		expect(body.preflight.summary).toBe(
			"OK: matches the live ingest on media kind, video stream position, video stream, video codec, resolution, frame rate, audio streams, audio codec, audio sample rate, audio channels, container; not comparable: H.264 profile, H.264 level, pixel format",
		);
		expect(body.preflight.preparation).toEqual({
			action: "REGISTER_AS_IS",
			reason: "MATCHES_INGEST",
		});
		const created = contentCreate.mock.calls[0]?.[1] as {
			description?: unknown;
		};
		expect(created.description).toBeUndefined();
	});
	it.each([
		"endpoint",
		"secret",
	])("rejects a picker credential change (%s) even if the object version matches", async (change) => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		const selection = await post(
			{ bitmovinAccountId: ACCOUNT_ID, source: SOURCE },
			PREFLIGHT,
		);
		expect(await selection.json()).toMatchObject({
			verdict: "OK",
			inspectionId: INSPECTION_ID,
		});
		const replacement = {
			...stored("AWS_S3", { region: "cn-north-1" }),
			updatedAt: new Date("2026-09-03T13:00:00Z"),
		};
		if (change === "endpoint") credentialGet.mockResolvedValue(replacement);
		else
			revealVersioned.mockResolvedValueOnce({
				...replacement,
				secret: JSON.stringify({
					accessKeyId: "other",
					secretAccessKey: "other",
				}),
			});
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
			inspectionId: INSPECTION_ID,
		});
		expect(res.status).toBe(409);
		expect(s3InputCreate).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
	});

	it("a matching MPEG-TS is registered inline: the input is minted from the credential, the content names it, and no secret reaches the audit", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { name: "slate", source: { ...SOURCE, key: "/slates/brb.mp4" } },
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as {
			preflight: {
				verdict: string;
				inputPath: { path: string; original: string; stripped: boolean };
			};
		};
		expect(body.preflight.verdict).toBe("OK");
		expect(body.preflight.inputPath).toEqual({
			path: "slates/brb.mp4",
			original: "/slates/brb.mp4",
			stripped: true,
		});
		expect(s3InputCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				bucketName: "in",
				cloudRegion: "AP_NORTHEAST_1",
				accessKey: "AKIAFAKE",
				secretKey: "fake-secret-value",
			}),
		);
		expect(contentCreate).toHaveBeenCalledWith(
			ENCODING_ID,
			expect.objectContaining({
				name: "slate",
				inputs: [
					expect.objectContaining({
						inputId: INPUT_ID,
						inputPath: "slates/brb.mp4",
					}),
				],
			}),
		);
		const audit = JSON.stringify(writeAuditLog.mock.calls);
		expect(audit).toContain("/encoding/inputs/s3");
		expect(audit).toContain(
			`/encoding/encodings/${ENCODING_ID}/live/insertable-content`,
		);
		expect(audit).not.toContain("fake-secret-value");
		expect(audit).not.toContain("AKIAFAKE");
	});

	/**
	 * rev406 R1 — the reviewer's probe: 72 of 116 runs (all of the measured
	 * channel's) have no recorded ingestMedia, so the reference is the
	 * heartbeat, whose audio stream carries the sample rate as `rate`. Before
	 * the fix this arm answered 201 "OK: matches the live ingest".
	 */
	const HEARTBEAT_ONLY_RUN = {
		ingestMedia: null,
		lastHeartbeat: {
			at: "2026-09-02T13:40:00.000Z",
			raw: {
				ingest: {
					streams: [
						{
							mediaType: "video",
							codec: "h264",
							width: 1280,
							height: 720,
							rate: 30,
						},
						{
							mediaType: "audio",
							codec: "aac",
							rate: 48000,
							numberOfAudioChannels: null,
						},
					],
				},
			},
		},
	};

	it("on a heartbeat-only reference, a 30 fps / 44.1 kHz MP4 is queued for conversion, naming the sample rate and the container", async () => {
		runFindFirst.mockResolvedValue(HEARTBEAT_ONLY_RUN);
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", {
				...MATCHING_PROBE,
				streams: [
					MATCHING_PROBE.streams[0],
					{
						codec_type: "audio",
						codec_name: "aac",
						sample_rate: "44100",
						channels: 2,
					},
				],
			}),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(202);
		const body = (await res.json()) as {
			preflight: { preparation: { action: string; reasons: string[] } };
		};
		expect(body.preflight.preparation).toEqual({
			action: "NORMALIZE",
			target: {
				width: 1280,
				height: 720,
				frameRate: 30,
				sampleRate: 48000,
				channels: 2,
				channelsAssumed: true,
			},
			reasons: ["container", "audio sample rate"],
		});
		expect(contentCreate).not.toHaveBeenCalled();
	});
	it("on a heartbeat-only reference, the MKV arm is queued with frame rate, sample rate and the container as the conversion's reasons", async () => {
		runFindFirst.mockResolvedValue(HEARTBEAT_ONLY_RUN);
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(202);
		const body = (await res.json()) as {
			preflight: {
				differences: { attribute: string; blocking: boolean }[];
				preparation: { action: string; reasons: string[] };
			};
		};
		expect(body.preflight.differences.map((d) => d.attribute)).toEqual([
			"frame rate",
			"audio sample rate",
			"container",
		]);
		expect(body.preflight.preparation.reasons).toEqual([
			"container",
			"frame rate",
			"audio sample rate",
		]);
	});
	it("on a heartbeat-only reference, an OK names what was compared and what could not be", async () => {
		runFindFirst.mockResolvedValue(HEARTBEAT_ONLY_RUN);
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { source: SOURCE },
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as {
			preflight: {
				summary: string;
				compared: string[];
				notComparable: string[];
			};
		};
		expect(body.preflight.compared).toContain("audio sample rate");
		expect(body.preflight.notComparable).toEqual([
			"H.264 profile",
			"H.264 level",
			"pixel format",
			"audio channels",
		]);
		expect(body.preflight.summary).toMatch(
			/^OK: matches the live ingest on .*audio sample rate.*; not comparable: H\.264 profile, H\.264 level, pixel format, audio channels$/,
		);
	});

	it("legacy shape: resolves the input's bucket, finds the credential that can read the key, and refuses a mismatch", async () => {
		genericStorage();
		listObjects.mockResolvedValue({
			prefixes: [],
			objects: [{ key: "input/AWOLNATION_muxed.mkv", size: 1 }],
		});
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MISMATCHED_PROBE),
		);
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: {
				inputs: [
					{ inputId: INPUT_ID, inputPath: "/input/AWOLNATION_muxed.mkv" },
				],
			},
		});
		expect(res.status).toBe(422);
		// The leading slash was stripped before the lookup and the probe search.
		expect(listObjects).toHaveBeenCalledWith({
			bucket: "in",
			prefix: "input/AWOLNATION_muxed.mkv",
			limit: 1,
		});
		expect(inspectionFindFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					credentialId: CREDENTIAL_ID,
					bucket: "in",
					objectKey: "input/AWOLNATION_muxed.mkv",
				},
			}),
		);
		expect(contentCreate).not.toHaveBeenCalled();
	});

	it("legacy shape: no credential can read the bucket → UNVERIFIED NO_CREDENTIAL, registered with the normalised path", async () => {
		genericStorage();
		genericS3Get.mockResolvedValue({
			...genericInput,
			bucketName: "elsewhere",
		});
		listObjects.mockResolvedValue({ prefixes: [], objects: [] });
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: {
				inputs: [{ inputId: INPUT_ID, inputPath: "/slates/brb.mp4" }],
			},
		});
		expect(res.status).toBe(201);
		const body = (await res.json()) as {
			preflight: { verdict: string; standDown: string };
		};
		expect(body.preflight).toMatchObject({
			verdict: "UNVERIFIED",
			standDown: "NO_CREDENTIAL",
		});
		expect(inspectionCreate).not.toHaveBeenCalled();
		expect(contentCreate).toHaveBeenCalledWith(
			ENCODING_ID,
			expect.objectContaining({
				inputs: [
					expect.objectContaining({
						inputId: INPUT_ID,
						inputPath: "slates/brb.mp4",
					}),
				],
			}),
		);
	});

	it("legacy shape: an ingest input has no bucket → UNVERIFIED INPUT_UNRESOLVED", async () => {
		inputTypeGet.mockResolvedValue({ type: "RTMP" });
		const res = await post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { inputs: [{ inputId: INPUT_ID, inputPath: "live" }] },
		});
		expect(res.status).toBe(201);
		expect((await res.json()).preflight).toMatchObject({
			verdict: "UNVERIFIED",
			standDown: "INPUT_UNRESOLVED",
		});
		expect(listObjects).not.toHaveBeenCalled();
	});

	it("rejects a body carrying both shapes, or neither", async () => {
		for (const content of [
			{ source: SOURCE, inputs: [{ inputId: INPUT_ID, inputPath: "a.mp4" }] },
			{ name: "slate" },
		]) {
			const res = await post({ bitmovinAccountId: ACCOUNT_ID, content });
			expect(res.status).toBe(400);
		}
		expect(contentCreate).not.toHaveBeenCalled();
	});
});

describe("POST /api/live-channels/[id]/insertable-content/preflight", () => {
	it("answers 202 PENDING with the inspection it started, then 200 DONE with the verdict and the probe", async () => {
		inspectionFindFirst.mockResolvedValueOnce(null);
		const pending = await post(
			{ bitmovinAccountId: ACCOUNT_ID, source: SOURCE },
			PREFLIGHT,
		);
		expect(pending.status).toBe(202);
		expect(await pending.json()).toMatchObject({
			status: "PENDING",
			inspectionId: INSPECTION_ID,
			candidate: SOURCE,
		});
		expect(queueAdd).toHaveBeenCalledTimes(1);

		rows.set(INSPECTION_ID, inspection("FINISHED", MISMATCHED_PROBE));
		const done = await post(
			{
				bitmovinAccountId: ACCOUNT_ID,
				source: SOURCE,
				inspectionId: INSPECTION_ID,
			},
			PREFLIGHT,
		);
		expect(done.status).toBe(200);
		const body = (await done.json()) as {
			status: string;
			verdict: string;
			kind: string;
			container: string;
			differences: { attribute: string }[];
			probe: unknown;
		};
		expect(body.status).toBe("DONE");
		expect(body.verdict).toBe("INCOMPATIBLE");
		expect(body.kind).toBe("movie");
		expect(body.container).toBe("matroska");
		expect(body.differences.map((d) => d.attribute)).toEqual([
			"frame rate",
			"audio sample rate",
			"container",
		]);
		expect(body.probe).toEqual(MISMATCHED_PROBE);
		// A preflight never creates anything at the provider.
		expect(s3InputCreate).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
	});

	it("an errored inspection stands down INSPECTION_FAILED rather than re-probing forever", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("ERROR", null, "no streams found within the bounded window"),
		);
		const res = await post(
			{ bitmovinAccountId: ACCOUNT_ID, source: SOURCE },
			PREFLIGHT,
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			verdict: "UNVERIFIED",
			standDown: "INSPECTION_FAILED",
			note: expect.stringContaining("bounded window"),
		});
		expect(inspectionCreate).not.toHaveBeenCalled();
	});

	it("is RUNNING-gated like the registration it precedes", async () => {
		channelFindUnique.mockResolvedValue({
			status: "STOPPED",
			bitmovinEncodingId: ENCODING_ID,
			bitmovinAccountId: ACCOUNT_ID,
			lastHeartbeat: null,
			runs: [],
		});
		const res = await post(
			{ bitmovinAccountId: ACCOUNT_ID, source: SOURCE },
			PREFLIGHT,
		);
		expect(res.status).toBe(409);
		expect(inspectionFindFirst).not.toHaveBeenCalled();
	});
});

describe("existing provider input location", () => {
	const input = { inputId: INPUT_ID, inputPath: SOURCE.key };
	const register = (inspectionId?: string) =>
		post({
			bitmovinAccountId: ACCOUNT_ID,
			content: { inputs: [input] },
			inspectionId,
		});
	const check = () => post({ bitmovinAccountId: ACCOUNT_ID, input }, PREFLIGHT);
	beforeEach(() => {
		listObjects.mockResolvedValue({ objects: [{ key: SOURCE.key }] });
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
	});
	it("inspects the Azure account referenced by the provider even when an earlier account also has the same container and key", async () => {
		inputTypeGet.mockResolvedValue({ type: "AZURE" });
		azureGet.mockResolvedValue({
			container: SOURCE.bucket,
			accountName: "target",
		});
		const other = stored("AZURE_BLOB", { accountName: "other" }, INPUT_ID);
		const target = stored("AZURE_BLOB", { accountName: "target" });
		credentialList.mockResolvedValue([
			...Array.from({ length: 8 }, (_, i) => ({
				...other,
				id: `unrelated-${i}`,
			})),
			target,
		]);
		credentialGet.mockImplementation(async (id) =>
			id === target.id ? target : other,
		);
		expect((await register()).status).toBe(201);
		expect(listObjects).toHaveBeenCalledOnce();
		expect(inspectionFindFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					credentialId: target.id,
					bucket: SOURCE.bucket,
					objectKey: SOURCE.key,
				},
			}),
		);
		expect(contentCreate).toHaveBeenCalledOnce();
	});
	it("limits remote probes to eight compatible credentials", async () => {
		inputTypeGet.mockResolvedValue({ type: "AZURE" });
		azureGet.mockResolvedValue({
			container: SOURCE.bucket,
			accountName: "target",
		});
		credentialList.mockResolvedValue(
			Array.from({ length: 10 }, (_, i) =>
				stored("AZURE_BLOB", { accountName: "target" }, `compatible-${i}`),
			),
		);
		listObjects.mockResolvedValue({ objects: [] });
		await check();
		expect(listObjects).toHaveBeenCalledTimes(8);
		expect(inspectionCreate).not.toHaveBeenCalled();
	});
	it.each([
		{ host: "different.example.org" },
		{ port: 8443 },
		{ ssl: false },
		{ accessStyle: "VIRTUAL_HOSTED" },
		{ accessKey: "other-access-id" },
		{ host: undefined },
		{ accessKey: undefined },
	])("does not attest a same-name object on a different or unknown S3 endpoint or account %j", async (change) => {
		genericStorage();
		genericS3Get.mockResolvedValue({ ...genericInput, ...change });
		expect((await register()).status).toBe(409);
		expect(listObjects).not.toHaveBeenCalled();
		expect(headObject).not.toHaveBeenCalled();
		expect(contentCreate).not.toHaveBeenCalled();
	});
	it("cannot use an AWS S3 credential to inspect a GCS input of the same name", async () => {
		inputTypeGet.mockResolvedValue({ type: "GCS" });
		gcsGet.mockResolvedValue({ bucketName: SOURCE.bucket });
		const credential = stored("AWS_S3", { region: "us-east-1" });
		credentialList.mockResolvedValue([credential]);
		expect((await register()).status).toBe(409);
		expect(contentCreate).not.toHaveBeenCalled();
	});
	it("requires an AWS bucket in the provider's partition", async () => {
		inputTypeGet.mockResolvedValue({ type: "S3" });
		s3Get.mockResolvedValue({
			bucketName: SOURCE.bucket,
			cloudRegion: "US_EAST_1",
		});
		const aws = stored("AWS_S3", { region: "us-east-1" });
		credentialGet.mockResolvedValue(aws);
		credentialList.mockResolvedValue([
			stored("AWS_S3", { region: "cn-north-1" }),
		]);
		expect((await register()).status).toBe(409);
		expect(contentCreate).not.toHaveBeenCalled();
		credentialList.mockResolvedValue([aws]);
		expect((await register()).status).toBe(201);
	});
	it("refuses to reuse a receipt after the input changed accounts, including immediately before registration", async () => {
		inputTypeGet.mockResolvedValue({ type: "AZURE" });
		const original = { container: SOURCE.bucket, accountName: "original" };
		azureGet.mockResolvedValue(original);
		const credential = stored("AZURE_BLOB", {
			accountName: original.accountName,
		});
		credentialList.mockResolvedValue([credential]);
		credentialGet.mockResolvedValue(credential);
		expect(await (await check()).json()).toMatchObject({ verdict: "OK" });
		azureGet
			.mockResolvedValueOnce(original)
			.mockResolvedValue({ ...original, accountName: "swapped" });
		expect((await register(INSPECTION_ID)).status).toBe(409);
		expect((await register(INSPECTION_ID)).status).toBe(409);
		expect(contentCreate).not.toHaveBeenCalled();
	});
	it("does not adopt a checked version predating a credential redirect even if the version ID is reused", async () => {
		genericStorage();
		const credential = {
			...stored("GENERIC_S3", { host: genericInput.host }),
			updatedAt: new Date("2026-09-03T00:00:00Z"),
		};
		credentialGet.mockResolvedValue(credential);
		credentialList.mockResolvedValue([credential]);
		revealVersioned.mockResolvedValue({
			...credential,
			secret: JSON.stringify({ accessKeyId: genericInput.accessKey }),
		});
		expect((await register()).status).toBe(409);
		expect(contentCreate).not.toHaveBeenCalled();
	});
});

describe.each([
	"source",
	"input",
])("receipt-bound Slate registration: %s", (kind) => {
	const input = { inputId: INPUT_ID, inputPath: SOURCE.key };
	const check = (inspectionId?: string, reselect?: boolean) =>
		post(
			{
				bitmovinAccountId: ACCOUNT_ID,
				...(kind === "source" ? { source: SOURCE } : { input }),
				inspectionId,
				reselect,
			},
			PREFLIGHT,
		);
	const register = (inspectionId?: string) =>
		post({
			bitmovinAccountId: ACCOUNT_ID,
			content: kind === "source" ? { source: SOURCE } : { inputs: [input] },
			inspectionId,
		});
	const b = "00000000-0000-4000-8000-0000000000f2";
	beforeEach(() => {
		listObjects.mockResolvedValue({ objects: [{ key: SOURCE.key }] });
		if (kind === "input") genericStorage();
		inspectionFindFirst.mockResolvedValue(null);
	});
	function noCreation() {
		expect(contentCreate).not.toHaveBeenCalled();
		expect(s3InputCreate).not.toHaveBeenCalled();
		expect(normalizationCreate).not.toHaveBeenCalled();
	}
	it("returns the original unconfirmed ID and blocks delivery failures until explicit retry", async () => {
		queueAdd.mockRejectedValueOnce(new Error("lost reply"));
		const pending = await check();
		expect(pending.status).toBe(202);
		expect(await pending.json()).toMatchObject({
			inspectionId: INSPECTION_ID,
			code: "QUEUE_ACK_UNCONFIRMED",
		});
		expect(inspectionUpdate).not.toHaveBeenCalled();
		expect((await register(INSPECTION_ID)).status).toBe(409);
		rows.set(INSPECTION_ID, {
			...inspection("ERROR"),
			sourceIdentity: null,
			handoffFailure: "QUEUE_DELIVERY_FAILED",
		});
		expect(await (await check(INSPECTION_ID)).json()).toMatchObject({
			inspectionId: INSPECTION_ID,
			code: "QUEUE_DELIVERY_FAILED",
		});
		expect((await register(INSPECTION_ID)).status).toBe(409);
		noCreation();
		expect(queueAdd).toHaveBeenCalledTimes(1);
		inspectionCreate.mockResolvedValueOnce({ ...inspection("PENDING"), id: b });
		const retry = await check(INSPECTION_ID, true);
		expect(await retry.json()).toMatchObject({
			status: "PENDING",
			inspectionId: b,
		});
		expect(queueAdd).toHaveBeenCalledTimes(2);
	});
	it("can explicitly select an existing result while a prior request remains pending, without another enqueue", async () => {
		await check();
		inspectionFindFirst.mockResolvedValue({
			...inspection("FINISHED", MATCHING_TS_PROBE),
			id: b,
		});
		expect(await (await check(INSPECTION_ID, true)).json()).toMatchObject({
			inspectionId: b,
			verdict: "OK",
		});
		expect((await register(INSPECTION_ID)).status).toBe(409);
		expect((await register(b)).status).toBe(201);
		expect(queueAdd).toHaveBeenCalledTimes(1);
	});
	it("does not adopt a newer success on polling, deletion, or legacy submission", async () => {
		expect((await check()).status).toBe(202);
		inspectionFindFirst.mockResolvedValue({
			...inspection("FINISHED", MATCHING_TS_PROBE),
			id: b,
		});
		expect(await (await check(INSPECTION_ID)).json()).toMatchObject({
			status: "PENDING",
			inspectionId: INSPECTION_ID,
		});
		expect((await register(INSPECTION_ID)).status).toBe(409);
		rows.clear();
		expect((await register(INSPECTION_ID)).status).toBe(409);
		expect((await register()).status).toBe(409);
		noCreation();
		expect(await (await check(INSPECTION_ID, true)).json()).toMatchObject({
			verdict: "OK",
			inspectionId: b,
		});
		expect((await register(INSPECTION_ID)).status).toBe(409);
		expect((await register(b)).status).toBe(201);
		expect(contentCreate).toHaveBeenCalledTimes(1);
		expect(s3InputCreate).toHaveBeenCalledTimes(kind === "source" ? 1 : 0);
	});
	it.each([
		"revoked",
		"updated",
		"wrong version",
		"old worker",
		"different credential",
		"different settings",
		"history unavailable",
	])("blocks %s at registration", async (condition) => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		expect(await (await check()).json()).toMatchObject({ verdict: "OK" });
		const row = rows.get(INSPECTION_ID);
		if (!row) throw new Error("no receipt");
		if (condition === "revoked") {
			headObject.mockRejectedValue(new Error("denied"));
			listObjects.mockRejectedValue(new Error("denied"));
		} else if (condition === "updated") row.updatedAt = new Date();
		else if (condition === "wrong version")
			headObject.mockResolvedValue({ ...identity, versionId: "B" });
		else if (condition === "old worker") row.sourceIdentity = null;
		else if (condition === "different settings") row.verifyAudioCopy = true;
		else if (condition === "different credential") row.credentialId = b;
		else receiptRead.mockRejectedValueOnce(new Error("read unavailable"));
		expect((await register(INSPECTION_ID)).status).toBeGreaterThanOrEqual(400);
		noCreation();
	});
	it("will not inspect an unversioned object", async () => {
		headObject.mockResolvedValue({ size: 10, etag: "weak" });
		expect(await (await check()).json()).toMatchObject({
			code: "SLATE_SOURCE_UNVERIFIED",
		});
		expect((await register()).status).toBe(409);
		expect(queueAdd).not.toHaveBeenCalled();
		noCreation();
	});
	it("re-checks the selected version immediately before content creation", async () => {
		inspectionFindFirst.mockResolvedValue(
			inspection("FINISHED", MATCHING_TS_PROBE),
		);
		await check();
		if (kind === "source")
			s3InputCreate.mockImplementationOnce(async () => {
				headObject.mockResolvedValue({ ...identity, versionId: "B" });
				return { id: INPUT_ID };
			});
		else
			headObject
				.mockResolvedValueOnce(identity)
				.mockResolvedValue({ ...identity, versionId: "B" });
		expect((await register(INSPECTION_ID)).status).toBe(409);
		expect(contentCreate).not.toHaveBeenCalled();
		expect(s3InputCreate).toHaveBeenCalledTimes(kind === "source" ? 1 : 0);
	});
});
