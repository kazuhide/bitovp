import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
	AISA_API_BASE,
	AisaLiveError,
	createAisaLiveReadClient,
	readBoundedAisaBody,
} from "./live/aisa-live-rest";

export {
	AisaLiveError,
	type AisaLiveErrorCode,
	aisaClipId,
	createAisaLiveReadClient,
} from "./live/aisa-live-rest";

export type AisaLiveCreateRequest = {
	name: string;
	input:
		| { type: "RTMP"; streamKey: string }
		| { type: "REFERENCE"; inputId: string; streamKey?: string }
		| { type: "HLS"; url: string; name?: string };
	cloudRegion?: string;
	encoderVersion?: string;
	recording: { outputs: AisaLiveDestination[] };
	outputs: AisaLiveDestination[];
};
type AisaLiveDestination = {
	outputId: string;
	outputPath: string;
	acl?: { permission: "PRIVATE" }[];
};

export const AISA_LIVE_PREVIEW_SDK_VERSION = "1.289.0-develop.4d2bbf1d";
const SDK_PACKAGE = "@bitmovin-internal/api-sdk";
const requireModule = createRequire(import.meta.url);

export function aisaLivePreviewEnabled(): boolean {
	return process.env.BITOVP_AISA_LIVE_PREVIEW === "true";
}

export type AisaLiveVersions = { esVersion?: string; aicaVersion?: string };
export type AisaLiveLifecycleOperation = "create" | "start" | "stop";
export type AisaLiveClient = {
	list(params: { offset: number; limit: number }): Promise<unknown>;
	prepareCreate(analysis: AisaLiveCreateRequest): () => Promise<unknown>;
	create(analysis: AisaLiveCreateRequest): Promise<unknown>;
	get(id: string): Promise<unknown>;
	start(id: string): Promise<unknown>;
	stop(id: string): Promise<unknown>;
	latest(id: string, expectedEncodingId?: string): Promise<unknown>;
};

type SdkLifecycle = Pick<AisaLiveClient, AisaLiveLifecycleOperation>;
type SdkApi = {
	aiSceneAnalysis: {
		liveAnalyses: SdkLifecycle;
	};
};
type SdkModule = {
	default: new (configuration: {
		apiKey: string;
		tenantOrgId?: string;
		baseUrl: string;
		headers: Record<string, string>;
		fetch: typeof fetch;
	}) => SdkApi;
	AiSceneAnalysisLiveCreateRequest: new (
		analysis: AisaLiveCreateRequest,
	) => AisaLiveCreateRequest;
};
type SdkAction = (api: SdkLifecycle) => Promise<unknown>;

/** Resolve the private runtime dependency only for provider writes. */
function loadSdk(): SdkModule {
	const configuredPath = process.env.BITOVP_AISA_LIVE_SDK_PATH?.trim();
	const modulePath = configuredPath
		? resolve(/* turbopackIgnore: true */ configuredPath)
		: SDK_PACKAGE;
	const metadataPath = `${modulePath}/package.json`;
	try {
		// Native runtime loading is intentional: this optional SDK is installed
		// separately. Turbopack otherwise replaces these calls with throwing stubs.
		const metadata: unknown = requireModule(
			/* turbopackIgnore: true */ metadataPath,
		);
		if (
			!metadata ||
			typeof metadata !== "object" ||
			!("version" in metadata) ||
			metadata.version !== AISA_LIVE_PREVIEW_SDK_VERSION
		) {
			throw new AisaLiveError(503, "AISA_LIVE_SDK_VERSION_MISMATCH");
		}
		const sdk: unknown = requireModule(/* turbopackIgnore: true */ modulePath);
		if (
			!sdk ||
			typeof sdk !== "object" ||
			!("default" in sdk) ||
			typeof sdk.default !== "function" ||
			!("AiSceneAnalysisLiveCreateRequest" in sdk) ||
			typeof sdk.AiSceneAnalysisLiveCreateRequest !== "function"
		) {
			throw new AisaLiveError(503, "AISA_LIVE_SDK_UNAVAILABLE");
		}
		// All private generated SDK types stay at this version-checked boundary.
		return sdk as SdkModule;
	} catch (error) {
		if (error instanceof AisaLiveError) throw error;
		throw new AisaLiveError(503, "AISA_LIVE_SDK_UNAVAILABLE");
	}
}

export function createAisaLiveClient(options: {
	apiKey: string;
	tenantOrgId?: string;
	versions?: AisaLiveVersions;
	fetch?: typeof fetch;
	/** Construct one SDK request context before a caller reserves its write. */
	prepareLifecycle?: AisaLiveLifecycleOperation;
}): AisaLiveClient {
	let sdk: SdkModule | undefined;
	const { apiKey, tenantOrgId, versions = {}, prepareLifecycle } = options;
	const transport = options.fetch ?? fetch;
	const reads = createAisaLiveReadClient(options);

	function prepare(operation: AisaLiveLifecycleOperation) {
		sdk ??= loadSdk();
		const activeSdk = sdk;
		let api: SdkLifecycle;
		let status = 0;
		let sending = false;
		try {
			api = new activeSdk.default({
				apiKey,
				...(tenantOrgId ? { tenantOrgId } : {}),
				baseUrl: AISA_API_BASE,
				headers: {
					"Correlation-Id": randomUUID(),
					...(operation === "start" && versions.esVersion
						? { "X-BITMOVIN-ES-VERSION": versions.esVersion }
						: {}),
					...(operation === "start" && versions.aicaVersion
						? { "X-BITMOVIN-AICA-VERSION": versions.aicaVersion }
						: {}),
				},
				fetch: async (url, init) => {
					if (!sending) throw new AisaLiveError(503);
					const endpoint = new URL(String(url));
					const prefix = "/v1/ai-scene-analysis/live-analyses";
					if (
						endpoint.origin !== "https://api.bitmovin.com" ||
						!(
							endpoint.pathname === prefix ||
							endpoint.pathname.startsWith(`${prefix}/`)
						)
					) {
						throw new AisaLiveError(502);
					}
					const response = await transport(url, {
						...init,
						redirect: "error",
						cache: "no-store",
						signal: AbortSignal.timeout(20_000),
					});
					status = response.status;
					const bytes = await readBoundedAisaBody(response);
					if (bytes === null) throw new AisaLiveError(502);
					const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
					return new Response(text || null, {
						status: response.status,
						headers: response.headers,
					});
				},
			}).aiSceneAnalysis.liveAnalyses;
			if (typeof api[operation] !== "function")
				throw new AisaLiveError(503, "AISA_LIVE_SDK_UNAVAILABLE");
		} catch {
			throw new AisaLiveError(503, "AISA_LIVE_SDK_UNAVAILABLE");
		}
		return {
			sdk: activeSdk,
			send: async (action: SdkAction) => {
				sending = true;
				try {
					return await action(api);
				} catch {
					throw new AisaLiveError(status >= 400 ? status : 502);
				} finally {
					sending = false;
				}
			},
		};
	}

	let prepared = prepareLifecycle ? prepare(prepareLifecycle) : undefined;
	function takePreparation(operation: AisaLiveLifecycleOperation) {
		if (operation !== prepareLifecycle || !prepared) return prepare(operation);
		const context = prepared;
		prepared = undefined;
		return context;
	}

	/** Build the actual SDK model before a caller records a durable send claim. */
	function prepareCreate(analysis: AisaLiveCreateRequest) {
		const { sdk, send } = takePreparation("create");
		let request: AisaLiveCreateRequest;
		try {
			request = new sdk.AiSceneAnalysisLiveCreateRequest({
				...analysis,
				recording: {
					outputs: analysis.recording.outputs.map((destination) => ({
						...destination,
						acl: [{ permission: "PRIVATE" }],
					})),
				},
				outputs: analysis.outputs.map((destination) => ({
					...destination,
					acl: [{ permission: "PRIVATE" }],
				})),
			});
		} catch {
			throw new AisaLiveError(503, "AISA_LIVE_SDK_UNAVAILABLE");
		}
		let dispatched = false;
		return async () => {
			if (dispatched) throw new AisaLiveError(502);
			dispatched = true;
			return send((api) => api.create(request));
		};
	}

	return {
		list: reads.list,
		get: reads.get,
		latest: reads.latest,
		prepareCreate,
		create: async (analysis) => prepareCreate(analysis)(),
		start: async (id) => takePreparation("start").send((api) => api.start(id)),
		stop: async (id) => takePreparation("stop").send((api) => api.stop(id)),
	};
}
