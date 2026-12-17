import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	getCloudTimelineRequirements,
	getVodInputTimelineUsedSourceKeys,
	matchesCloudTimelineFiller,
	type VodInputCloudConcatenation,
	type VodInputPreviewResult,
	type VodInputTimelinePrepareRequest,
	type VodInputTimelineSource,
	type VodInputTimelineSourceFacts,
	vodInputPreviewResultSchema,
} from "@bitovp/core/vod-input-timeline";
import {
	sameTimelineObject,
	verifyTimelineObjectDigest,
} from "@bitovp/storage";
import { MediaOperationError } from "../library-editing/process";
import { renderCloudFiller } from "./cloud-filler";
import { verifyCloudVideoFrames } from "./cloud-frame-coverage";
import { probeVodInputSources } from "./media";
import type { VodInputMediaDependencies } from "./media-profile";
import { abortableVodOperation, assertVodSourceIdentity } from "./range-bridge";
import { renderVodInputPreview } from "./render";

type PreparationInput = VodInputMediaDependencies & {
	request: VodInputTimelinePrepareRequest;
	sources: VodInputTimelineSource[];
	facts: VodInputTimelineSourceFacts[];
	organizationId: string;
	taskId: string;
	attemptId: string;
	directory: string;
	onUpload?: () => void;
};

const fail = (code: string): never => {
	throw new MediaOperationError(code);
};

function validateAttempt(input: PreparationInput) {
	if (!isAbsolute(input.directory) || input.directory.includes("\0"))
		return fail("INVALID_LOCAL_PATH");
	for (const id of [input.organizationId, input.taskId, input.attemptId])
		if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))
			return fail("INVALID_LOCAL_PATH");
	input.signal.throwIfAborted();
}

async function verifySourceVersions(input: PreparationInput) {
	// The originals stay in storage for cloud concatenation, even when there is no filler.
	for (const key of getVodInputTimelineUsedSourceKeys(input.request.document)) {
		input.signal.throwIfAborted();
		const ref = input.sources.find((source) => source.key === key),
			fact = input.facts.find((fact) => fact.key === key);
		if (!ref || !fact) return fail("SOURCE_NOT_READY");
		assertVodSourceIdentity(fact.identity);
		const sourceBrowser = await abortableVodOperation(
			input.browserFor(ref.credentialId),
			input.signal,
			(late) => late.dispose?.(),
		);
		try {
			if (
				!sourceBrowser.headObject ||
				!sameTimelineObject(
					await abortableVodOperation(
						sourceBrowser.headObject({
							bucket: ref.bucket,
							key: ref.objectKey,
						}),
						input.signal,
					),
					fact.identity,
				)
			)
				return fail("SOURCE_CHANGED");
		} finally {
			sourceBrowser.dispose?.();
		}
	}
}

export async function prepareVodInputTimeline(
	input: PreparationInput,
): Promise<NonNullable<VodInputPreviewResult["preparation"]>> {
	validateAttempt(input);
	if (input.request.mode) return fail("INVALID_INTENT");
	const receipt = await publishPreparedInput(input);
	return (
		vodInputPreviewResultSchema.parse({
			preparation: {
				...receipt,
				profile: receipt.profile ?? "H264_CRF12_AAC320_SDR8_V1",
			},
		}).preparation ?? fail("OUTPUT_INVALID")
	);
}

export async function prepareVodInputCloudTimeline(
	input: PreparationInput,
): Promise<VodInputCloudConcatenation> {
	validateAttempt(input);
	if (input.request.mode !== "CLOUD_CONCATENATION")
		return fail("INVALID_INTENT");
	const requirements = getCloudTimelineRequirements(
		input.request.document,
		input.facts,
	);
	if (!requirements) return fail("TIMELINE_CLOUD_UNSUPPORTED");
	await verifyCloudVideoFrames({ ...input, document: input.request.document });
	if (!requirements.fillerDurationMs) {
		await verifySourceVersions(input);
		return {};
	}
	const filler = await publishPreparedInput(
		input,
		requirements.fillerDurationMs,
	);
	if (!matchesCloudTimelineFiller(requirements, filler))
		return fail("PREPARATION_OUTPUT_UNVERIFIED");
	return (
		vodInputPreviewResultSchema.parse({
			cloudConcatenation: { filler },
		}).cloudConcatenation ?? fail("OUTPUT_INVALID")
	);
}

async function publishPreparedInput(
	input: PreparationInput,
	fillerDurationMs?: number,
) {
	const deadline = Date.now() + (input.timeoutMs ?? 180_000);
	const source: VodInputTimelineSource = {
		key: `prepared_${input.taskId.replaceAll("-", "")}`,
		credentialId: input.request.output.credentialId,
		bucket: input.request.output.bucket,
		objectKey: [
			input.request.output.prefix.replace(/\/$/, ""),
			"bitovp-generated-inputs",
			input.organizationId,
			input.taskId,
			`${input.attemptId}.mp4`,
		]
			.filter(Boolean)
			.join("/"),
	};
	if (
		input.sources.some(
			(ref) =>
				ref.key === source.key ||
				(ref.bucket === source.bucket && ref.objectKey === source.objectKey),
		)
	)
		return fail("PREPARATION_OUTPUT_UNSUPPORTED");
	input.signal.throwIfAborted();
	const browser = await abortableVodOperation(
		input.browserFor(source.credentialId),
		input.signal,
		(late) => late.dispose?.(),
	);
	try {
		if (!browser.putObject || !browser.headObject || !browser.getObject)
			return fail("PREPARATION_OUTPUT_UNSUPPORTED");
		const rendered =
			fillerDurationMs !== undefined
				? await renderCloudFiller(input, fillerDurationMs)
				: await renderVodInputPreview(input);
		if (rendered.path !== join(input.directory, "prepared.mp4"))
			return fail("OUTPUT_INVALID");
		await verifySourceVersions(input);
		input.signal.throwIfAborted();
		input.onUpload?.();
		await abortableVodOperation(
			browser.putObject({
				bucket: source.bucket,
				key: source.objectKey,
				filePath: rendered.path,
				contentType: "video/mp4",
				signal: input.signal,
				timeoutMs: Math.max(1, deadline - Date.now()),
			}),
			input.signal,
		);
		const head = await abortableVodOperation(
			browser.headObject({
				bucket: source.bucket,
				key: source.objectKey,
			}),
			input.signal,
		);
		if (head.size !== rendered.size)
			return fail("PREPARATION_OUTPUT_UNVERIFIED");
		try {
			assertVodSourceIdentity(head);
			await verifyTimelineObjectDigest({
				browser,
				bucket: source.bucket,
				key: source.objectKey,
				identity: head,
				sha256: rendered.sha256,
				signal: input.signal,
			});
		} catch {
			input.signal.throwIfAborted();
			return fail("PREPARATION_OUTPUT_UNVERIFIED");
		}
		const [facts] = await probeVodInputSources({ ...input, sources: [source] });
		if (
			!facts ||
			!sameTimelineObject(facts.identity, head) ||
			!facts.video ||
			Math.abs(facts.durationMs - rendered.durationMs) > 100 ||
			!sameTimelineObject(
				await abortableVodOperation(
					browser.headObject({
						bucket: source.bucket,
						key: source.objectKey,
					}),
					input.signal,
				),
				head,
			)
		)
			return fail("PREPARATION_OUTPUT_UNVERIFIED");
		input.signal.throwIfAborted();
		// Rehash local bytes as well: no upload receipt can promote a changed local file.
		const localHash = createHash("sha256");
		for await (const chunk of createReadStream(rendered.path, {
			signal: input.signal,
		}))
			localHash.update(chunk);
		if (localHash.digest("hex") !== rendered.sha256)
			return fail("PREPARATION_OUTPUT_UNVERIFIED");
		return {
			source,
			facts,
			durationMs: rendered.durationMs,
			sha256: rendered.sha256,
			...("preparationProfile" in rendered && rendered.preparationProfile
				? { profile: rendered.preparationProfile }
				: {}),
		};
	} finally {
		browser.dispose?.();
	}
}
