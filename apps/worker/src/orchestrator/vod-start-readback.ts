import {
	AclPermission,
	AudioVideoSyncMode,
	EncodingMode,
	ManifestGenerator,
	PerTitleFixedResolutionAndBitrateConfigurationMode,
	RegulatoryAdvisoryTopic,
	type StartEncodingRequest,
} from "@bitmovin/api-sdk";
import type { JIT_START_REF_KEYS } from "@bitovp/core";
import { z } from "zod";
import type { SdkFetch } from "./retrying-fetch";

type ManifestRefKey = (typeof JIT_START_REF_KEYS)[number];
export type VodStartManifestIds = Record<ManifestRefKey, string[]>;
const manifestLists = {
	vodHlsManifestIds: "vodHlsManifests",
	vodDashManifestIds: "vodDashManifests",
	vodSmoothManifestIds: "vodSmoothManifests",
	previewHlsManifestIds: "previewHlsManifests",
	previewDashManifestIds: "previewDashManifests",
} as const satisfies Record<ManifestRefKey, keyof StartEncodingRequest>;

const optionalObject = <T extends z.ZodRawShape>(shape: T) =>
	z.strictObject(shape).partial();
const number = z.number();
const perTitleFields = {
	minBitrate: number,
	maxBitrate: number,
	minBitrateStepSize: number,
	maxBitrateStepSize: number,
	complexityFactor: number,
	resolutionScaleFactor: number,
	autoRepresentations: optionalObject({ adoptConfigurationThreshold: number }),
	fixedResolutionAndBitrateConfiguration: optionalObject({
		forcedRenditionAboveHighestFixedRepresentation: number,
		forcedRenditionAboveHighestFixedRepresentationFactor: number,
		forcedRenditionAboveHighestFixedRepresentationCalculationMode: z.enum(
			PerTitleFixedResolutionAndBitrateConfigurationMode,
		),
	}),
};
const perTitleCrf = optionalObject({
	...perTitleFields,
	targetQualityCrf: number,
});
const perTitleCodecFactors = {
	codecMinBitrateFactor: number,
	codecMaxBitrateFactor: number,
};
const perTitleAvcHevc = optionalObject({
	...perTitleFields,
	...perTitleCodecFactors,
	codecBufsizeFactor: number,
	targetQualityCrf: number,
});

const sceneAnalysis = optionalObject({
	features: optionalObject({
		assetDescription: optionalObject({
			filename: z.string(),
			outputs: z.array(
				optionalObject({
					outputId: z.string(),
					outputPath: z.string(),
					acl: z.array(
						optionalObject({
							scope: z.string(),
							permission: z.enum(AclPermission),
						}),
					),
				}),
			),
		}),
		automaticAdPlacement: optionalObject({
			schedule: z.array(
				optionalObject({
					position: number,
					maxDeviation: number,
					duration: number,
				}),
			),
			allSceneBoundaries: optionalObject({
				isEnabled: z.boolean(),
				insertCueTags: z.boolean(),
			}),
		}),
		outputLanguageCodes: optionalObject({
			outputLanguageCodes: z.array(z.string()),
		}),
		regulatoryAdvisories: optionalObject({
			topics: z.array(z.enum(RegulatoryAdvisoryTopic)),
		}),
	}),
});

const manifests = z.array(
	z.strictObject({ manifestId: z.string().trim().min(1) }),
);
const startRequest = optionalObject({
	trimming: optionalObject({
		offset: number,
		duration: number,
		ignoreDurationIfInputTooShort: z.boolean(),
		startPicTiming: z.string(),
		endPicTiming: z.string(),
	}),
	scheduling: optionalObject({
		priority: number.int(),
		prewarmedEncoderPoolIds: z.array(z.string()),
	}),
	tweaks: optionalObject({ audioVideoSyncMode: z.enum(AudioVideoSyncMode) }),
	handleVariableInputFps: z.boolean(),
	encodingMode: z.enum(EncodingMode),
	manifestGenerator: z.enum(ManifestGenerator),
	previewDashManifests: manifests,
	previewHlsManifests: manifests,
	vodDashManifests: manifests,
	vodHlsManifests: manifests,
	vodSmoothManifests: manifests,
	perTitle: optionalObject({
		h264Configuration: perTitleAvcHevc,
		h265Configuration: perTitleAvcHevc,
		vp9Configuration: perTitleCrf,
		av1Configuration: perTitleCrf,
		h265V2Configuration: optionalObject({
			...perTitleFields,
			...perTitleCodecFactors,
			targetQualityQp: number,
		}),
	}),
	aiSceneAnalysis: sceneAnalysis,
} satisfies Record<keyof StartEncodingRequest, z.ZodType>);
const acceptedStart = z.object({
	status: z.literal("SUCCESS"),
	data: z.object({ result: startRequest }),
});
const path = /^\/v1\/encoding\/encodings\/[^/]+\/start$/;

/** The SDK defaults missing lists to []; validate a direct accepted request first. */
export function validatedVodStartReadback(base: SdkFetch): SdkFetch {
	return async (url, rawRequest) => {
		const request = rawRequest as RequestInit | undefined;
		if (request?.method !== "GET" || !path.test(new URL(url).pathname))
			return base(url, rawRequest);
		const response = await base(url, { ...request, redirect: "manual" });
		if (!response.ok) return response;
		const body: unknown = await response.json().catch(() => undefined);
		if (
			response.redirected ||
			response.status !== 200 ||
			!acceptedStart.safeParse(body).success
		)
			throw new Error(
				"Bitmovin returned an invalid accepted VOD start request",
			);
		return Response.json(body, { status: response.status });
	};
}

export function vodStartManifestIds(
	request: StartEncodingRequest,
): VodStartManifestIds {
	const ids = (key: ManifestRefKey) =>
		(request[manifestLists[key]] ?? []).map((item) => {
			if (!item.manifestId)
				throw new Error("Bitmovin returned invalid VOD start manifests");
			return item.manifestId;
		});
	return {
		vodHlsManifestIds: ids("vodHlsManifestIds"),
		vodDashManifestIds: ids("vodDashManifestIds"),
		vodSmoothManifestIds: ids("vodSmoothManifestIds"),
		previewHlsManifestIds: ids("previewHlsManifestIds"),
		previewDashManifestIds: ids("previewDashManifestIds"),
	};
}
