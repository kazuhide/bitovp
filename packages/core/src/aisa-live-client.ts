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
export type AisaLiveClient = {
	list(params: { offset: number; limit: number }): Promise<unknown>;
	create(analysis: AisaLiveCreateRequest): Promise<unknown>;
	get(id: string): Promise<unknown>;
	start(id: string): Promise<unknown>;
	stop(id: string): Promise<unknown>;
	latest(id: string, expectedEncodingId?: string): Promise<unknown>;
};

type SdkApi = {
	aiSceneAnalysis: {
		liveAnalyses: Pick<AisaLiveClient, "create" | "start" | "stop">;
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
	/** Validate the SDK before a caller reserves a durable write. */
	requireLifecycleSdk?: boolean;
}): AisaLiveClient {
	let sdk = options.requireLifecycleSdk ? loadSdk() : undefined;
	const { apiKey, tenantOrgId, versions = {} } = options;
	const transport = options.fetch ?? fetch;
	const reads = createAisaLiveReadClient(options);

	async function call(
		action: (api: SdkApi, activeSdk: SdkModule) => Promise<unknown>,
		start = false,
	): Promise<unknown> {
		let status = 0;
		sdk ??= loadSdk();
		try {
			const api = new sdk.default({
				apiKey,
				...(tenantOrgId ? { tenantOrgId } : {}),
				baseUrl: AISA_API_BASE,
				headers: {
					"Correlation-Id": randomUUID(),
					...(start && versions.esVersion
						? { "X-BITMOVIN-ES-VERSION": versions.esVersion }
						: {}),
					...(start && versions.aicaVersion
						? { "X-BITMOVIN-AICA-VERSION": versions.aicaVersion }
						: {}),
				},
				fetch: async (url, init) => {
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
			});
			return await action(api, sdk);
		} catch {
			throw new AisaLiveError(status >= 400 ? status : 502);
		}
	}

	return {
		list: reads.list,
		get: reads.get,
		latest: reads.latest,
		create: (analysis) =>
			call((api, activeSdk) =>
				api.aiSceneAnalysis.liveAnalyses.create(
					new activeSdk.AiSceneAnalysisLiveCreateRequest({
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
					}),
				),
			),
		start: (id) =>
			call((api) => api.aiSceneAnalysis.liveAnalyses.start(id), true),
		stop: (id) => call((api) => api.aiSceneAnalysis.liveAnalyses.stop(id)),
	};
}
