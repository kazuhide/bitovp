import {
	EncodingMode,
	ManifestGenerator,
	type StartEncodingRequest,
} from "@bitmovin/api-sdk";
import type { JIT_START_REF_KEYS } from "@bitovp/core";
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

const objectFields = [
	"trimming",
	"scheduling",
	"tweaks",
	"perTitle",
	"aiSceneAnalysis",
] as const;
const requestFields = new Set([
	...objectFields,
	"handleVariableInputFps",
	"encodingMode",
	"manifestGenerator",
	...Object.values(manifestLists),
]);
const path = /^\/v1\/encoding\/encodings\/[^/]+\/start$/;
const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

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
			!record(body) ||
			body.status !== "SUCCESS" ||
			!record(body.data) ||
			!record(body.data.result) ||
			Object.keys(body.data.result).some((key) => !requestFields.has(key))
		)
			throw new Error("Bitmovin did not return the accepted VOD start request");
		const result = body.data.result;
		if (
			objectFields.some(
				(key) => result[key] !== undefined && !record(result[key]),
			) ||
			(result.handleVariableInputFps !== undefined &&
				typeof result.handleVariableInputFps !== "boolean") ||
			(result.encodingMode !== undefined &&
				!Object.values(EncodingMode).some(
					(mode) => mode === result.encodingMode,
				)) ||
			(result.manifestGenerator !== undefined &&
				!Object.values(ManifestGenerator).some(
					(mode) => mode === result.manifestGenerator,
				))
		)
			throw new Error(
				"Bitmovin returned an invalid accepted VOD start request",
			);
		for (const key of Object.values(manifestLists)) {
			const list = result[key];
			if (
				list !== undefined &&
				(!Array.isArray(list) ||
					list.some(
						(item) =>
							!record(item) ||
							typeof item.manifestId !== "string" ||
							!item.manifestId.trim(),
					))
			)
				throw new Error("Bitmovin returned invalid VOD start manifests");
		}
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
