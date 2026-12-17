import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import {
	type EncodingPlan,
	matchesCloudTimelinePlan,
	providersForIoKind,
} from "@bitovp/core";
import {
	getCloudTimelineRequirements,
	getVodInputTimelineDurationMs,
	getVodInputTimelineUsedSourceKeys,
	MAX_VOD_INPUT_PREPARATION_BYTES,
	matchesCloudTimelineFiller,
	type VodInputTimelinePrepareRequest,
	type VodInputTimelineSource,
	vodInputPreviewRequestSchema,
	vodInputPreviewResultSchema,
} from "@bitovp/core/vod-input-timeline";
import type { ObjectIdentity, ObjectStorageBrowser } from "./types";

function pendingStorage<T>(
	pending: Promise<T>,
	signal: AbortSignal,
	dispose?: (value: T) => void,
): Promise<T> {
	return new Promise((resolve, reject) => {
		const canceled = () => reject(new Error("PREPARATION_CHECK_CANCELED"));
		signal.addEventListener("abort", canceled, { once: true });
		pending.then(
			(value) => {
				signal.removeEventListener("abort", canceled);
				if (signal.aborted) {
					dispose?.(value);
					canceled();
				} else resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", canceled);
				reject(error);
			},
		);
		if (signal.aborted) canceled();
	});
}

export function sameTimelineObject(a: ObjectIdentity, b: ObjectIdentity) {
	const canonical = (value: ObjectIdentity) =>
		JSON.stringify({
			size: value.size,
			etag: value.etag,
			versionId: value.versionId === "null" ? undefined : value.versionId,
			generation: value.generation,
		});
	return canonical(a) === canonical(b);
}

/** Bounded conditional full-object re-read; a short clean stream is not a verified object. */
export async function verifyTimelineObjectDigest(input: {
	browser: ObjectStorageBrowser;
	bucket: string;
	key: string;
	identity: ObjectIdentity;
	sha256: string;
	signal: AbortSignal;
}) {
	if (!input.browser.getObject)
		throw new Error("PREPARATION_OUTPUT_UNVERIFIED");
	let stream: Readable | undefined;
	const abort = () => stream?.destroy(new Error("PREPARATION_CHECK_CANCELED"));
	input.signal.addEventListener("abort", abort, { once: true });
	try {
		input.signal.throwIfAborted();
		stream = (await pendingStorage(
			input.browser.getObject({
				bucket: input.bucket,
				key: input.key,
				expect: input.identity,
				range: { start: 0, end: input.identity.size - 1 },
			}),
			input.signal,
			(value) => (value as Readable).destroy(),
		)) as Readable;
		input.signal.throwIfAborted();
		const hash = createHash("sha256");
		let size = 0;
		for await (const raw of stream) {
			input.signal.throwIfAborted();
			const bytes = Buffer.from(raw);
			size += bytes.length;
			if (size > input.identity.size)
				throw new Error("PREPARATION_OUTPUT_UNVERIFIED");
			hash.update(bytes);
		}
		if (size !== input.identity.size || hash.digest("hex") !== input.sha256)
			throw new Error("PREPARATION_OUTPUT_UNVERIFIED");
	} finally {
		input.signal.removeEventListener("abort", abort);
		stream?.destroy();
	}
}

function hasImmutableVersion(identity: ObjectIdentity): boolean {
	const version = identity.versionId?.trim();
	return Boolean(
		(version && version !== "null") || identity.generation?.trim(),
	);
}

function hasVersion(identity: ObjectIdentity): boolean {
	return Boolean(identity.etag?.trim() || hasImmutableVersion(identity));
}

function requestDigest(request: unknown) {
	return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

export type TimelinePreparationRow = {
	id: string;
	probeId: string | null;
	organizationId: string;
	kind: string;
	status: string;
	request: unknown;
	result: unknown;
	requestHash: string;
	expiresAt: Date;
	cancelRequestedAt: Date | null;
};

function ownsGeneratedObject(
	row: TimelinePreparationRow,
	output: VodInputTimelinePrepareRequest["output"],
	source: VodInputTimelineSource,
) {
	const prefix = `${[
		output.prefix.replace(/\/$/, ""),
		"bitovp-generated-inputs",
		row.organizationId,
		row.id,
	]
		.filter(Boolean)
		.join("/")}/`;
	return (
		source.credentialId === output.credentialId &&
		source.bucket === output.bucket &&
		source.objectKey.startsWith(prefix) &&
		/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.mp4$/.test(
			source.objectKey.slice(prefix.length),
		)
	);
}

function matchesBakedPlan(plan: EncodingPlan, source: VodInputTimelineSource) {
	// No residual trim, alternate source graph, or rendition may escape the baked program.
	if (
		plan.encodings?.length ||
		plan.ingest.length !== 1 ||
		plan.trimmingStreams.length ||
		plan.concatenationStreams.length ||
		plan.fileStreams.length ||
		plan.dolbyStreams.length ||
		plan.captionStreams.length ||
		plan.hdr10PlusStreams.length ||
		plan.audioMixStreams.length
	)
		return false;
	const ingest = plan.ingest[0];
	if (
		ingest?.selectionMode !== "AUTO" ||
		ingest.inputPath !== source.objectKey ||
		plan.renditions.some((rendition) => rendition.ingestKey !== ingest.key)
	)
		return false;
	const declared = plan.inputs.find((item) => item.key === ingest.inputKey);
	return (
		!!declared &&
		"bucket" in declared &&
		declared.bucket === source.bucket &&
		"credentialId" in declared &&
		declared.credentialId === source.credentialId
	);
}

/** One admission contract for create, rerun, retry and delayed Worker execution. */
export async function verifyInputTimelinePreparation(input: {
	plan: EncodingPlan;
	organizationId: string;
	allowExpired?: boolean;
	findTask: (id: string) => Promise<TimelinePreparationRow | null>;
	providerFor: (credentialId: string) => Promise<string | undefined>;
	browserFor: (credentialId: string) => Promise<ObjectStorageBrowser>;
	signal: AbortSignal;
	now?: Date;
}) {
	const ref = input.plan.inputTimelinePreparation;
	if (!ref) return;
	const fail = (): never => {
		throw new Error("INPUT_PREPARATION_INVALID");
	};
	const row = await input.findTask(ref.taskId);
	if (
		!row ||
		row.id !== ref.taskId ||
		row.organizationId !== input.organizationId ||
		row.kind !== "TIMELINE_PREPARE" ||
		row.status !== "SUCCEEDED" ||
		row.cancelRequestedAt ||
		row.requestHash !== ref.requestHash ||
		(!input.allowExpired && row.expiresAt <= (input.now ?? new Date()))
	)
		return fail();
	const request = vodInputPreviewRequestSchema.parse(row.request);
	if (
		request.kind !== "TIMELINE_PREPARE" ||
		row.probeId !== request.probeId ||
		request.mode !== ref.mode ||
		requestDigest(request) !== ref.requestHash
	)
		return fail();
	const result = vodInputPreviewResultSchema.parse(row.result);
	if (Object.keys(result).length !== 1) return fail();
	const prepared = result.preparation ?? result.cloudConcatenation?.filler;
	if (
		prepared &&
		(!ownsGeneratedObject(row, request.output, prepared.source) ||
			!hasVersion(prepared.facts.identity) ||
			prepared.facts.identity.size > MAX_VOD_INPUT_PREPARATION_BYTES)
	)
		return fail();
	const probe = await input.findTask(request.probeId);
	if (
		!probe ||
		probe.id !== request.probeId ||
		probe.organizationId !== input.organizationId ||
		probe.kind !== "PROBE" ||
		probe.status !== "SUCCEEDED" ||
		probe.cancelRequestedAt ||
		(!input.allowExpired && probe.expiresAt <= (input.now ?? new Date()))
	)
		return fail();
	const sourceRequest = vodInputPreviewRequestSchema.parse(probe.request);
	const probeResult = vodInputPreviewResultSchema.parse(probe.result);
	const { sources: facts } = probeResult;
	if (
		sourceRequest.kind !== "PROBE" ||
		requestDigest(sourceRequest) !== probe.requestHash ||
		Object.keys(probeResult).length !== 1 ||
		!facts ||
		facts.length !== sourceRequest.sources.length ||
		new Set(facts.map((fact) => fact.key)).size !== facts.length ||
		facts.some(
			(fact) =>
				!hasVersion(fact.identity) ||
				!sourceRequest.sources.some((source) => source.key === fact.key),
		)
	)
		return fail();
	if (request.mode === "CLOUD_CONCATENATION") {
		const { cloudConcatenation } = result;
		if (!cloudConcatenation) return fail();
		const { filler } = cloudConcatenation;
		const requirements = getCloudTimelineRequirements(request.document, facts);
		if (
			!requirements ||
			Boolean(filler) !== Boolean(requirements.fillerDurationMs) ||
			(filler &&
				(filler.source.key !== `prepared_${row.id.replaceAll("-", "")}` ||
					!matchesCloudTimelineFiller(requirements, filler))) ||
			!matchesCloudTimelinePlan(
				input.plan,
				request.document,
				sourceRequest.sources,
				filler?.source,
			)
		)
			return fail();
		// A probe identifies the tenant credential and object. The provider is
		// resolved from that credential, never from the submitted input kind.
		const used = new Set(input.plan.ingest.map((row) => row.inputKey));
		const providers = new Map<string, string>();
		for (const declaration of input.plan.inputs) {
			if (!used.has(declaration.key)) continue;
			if (!("credentialId" in declaration)) return fail();
			const { credentialId, kind } = declaration;
			input.signal.throwIfAborted();
			const provider =
				providers.get(credentialId) ??
				(await pendingStorage(input.providerFor(credentialId), input.signal));
			if (
				!provider ||
				!providersForIoKind(kind)?.some((candidate) => candidate === provider)
			)
				return fail();
			providers.set(credentialId, provider);
		}
	} else if (
		!result.preparation ||
		result.preparation.durationMs !==
			getVodInputTimelineDurationMs(request.document) ||
		!matchesBakedPlan(input.plan, result.preparation.source)
	)
		return fail();
	const browsers = new Set<ObjectStorageBrowser>();
	try {
		for (const key of getVodInputTimelineUsedSourceKeys(request.document)) {
			const source = sourceRequest.sources.find((source) => source.key === key),
				fact = facts.find((fact) => fact.key === key);
			if (!source || !fact) return fail();
			input.signal.throwIfAborted();
			const browser = await pendingStorage(
				input.browserFor(source.credentialId),
				input.signal,
				(value) => value.dispose?.(),
			);
			browsers.add(browser);
			if (
				!browser.headObject ||
				!sameTimelineObject(
					await pendingStorage(
						browser.headObject({
							bucket: source.bucket,
							key: source.objectKey,
						}),
						input.signal,
					),
					fact.identity,
				)
			)
				return fail();
		}
		input.signal.throwIfAborted();
		// Gap-free cloud concatenation reads only the verified original objects.
		if (!prepared) return;
		const browser = await pendingStorage(
			input.browserFor(prepared.source.credentialId),
			input.signal,
			(value) => value.dispose?.(),
		);
		browsers.add(browser);
		if (!browser.headObject) return fail();
		const head = await pendingStorage(
			browser.headObject({
				bucket: prepared.source.bucket,
				key: prepared.source.objectKey,
			}),
			input.signal,
		);
		if (!sameTimelineObject(head, prepared.facts.identity)) return fail();
		// An immutable version can be checked by HEAD. ETag-only storage needs a current full SHA reread.
		if (!hasImmutableVersion(head))
			await verifyTimelineObjectDigest({
				browser,
				bucket: prepared.source.bucket,
				key: prepared.source.objectKey,
				identity: head,
				sha256: prepared.sha256,
				signal: input.signal,
			});
		if (
			!sameTimelineObject(
				await pendingStorage(
					browser.headObject({
						bucket: prepared.source.bucket,
						key: prepared.source.objectKey,
					}),
					input.signal,
				),
				head,
			)
		)
			return fail();
		input.signal.throwIfAborted();
	} finally {
		for (const browser of browsers) browser.dispose?.();
	}
}
