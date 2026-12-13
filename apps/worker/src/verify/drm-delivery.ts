import type {
	ExpectedArtefacts,
	ExpectedDrm,
	ExpectedMuxing,
} from "@bitovp/core";
import type { BoxFacts, EngineDeps, ObjectEntry } from "./engine-contracts";
import type { ReportBuilder } from "./verification-report";
import {
	initPathMatcher,
	segmentPathMatcher,
	vodDestinationPath,
} from "./vod-destination-path";

export const AES128_SAMPLE_REQUIRED =
	"AES-128 protects complete segments. Codec checks require a decrypted sample.";
export const SAMPLE_AES_SAMPLE_REQUIRED =
	"SAMPLE-AES protects the media samples. Codec checks require decrypted samples.";

export function aesMediaPaths(drm: ExpectedDrm, expected: ExpectedArtefacts) {
	const muxing = expected.muxings.find((muxing) =>
		drm.muxingKeys.includes(muxing.muxingKey),
	);
	if (!drm.dir || !muxing) return undefined;
	const segmentMatches = segmentPathMatcher(muxing);
	const initMatches = initPathMatcher(muxing);
	if (!segmentMatches) return undefined;
	const { directoryOf } = vodDestinationPath(drm.dir.pattern, muxing.perTitle);
	const matchingDirectory = (
		key: string,
		matches?: (name: string) => boolean,
	) => {
		const directory = directoryOf(key);
		return directory !== undefined && matches?.(key.slice(directory.length))
			? directory
			: undefined;
	};
	return {
		segmentDirectory: (key: string) => matchingDirectory(key, segmentMatches),
		initDirectory: (key: string) => matchingDirectory(key, initMatches),
	};
}

export function aesProbeSkip(
	muxing: Pick<
		ExpectedMuxing,
		"aes128Segments" | "sampleAesFmp4" | "progressiveTsAesFile"
	>,
) {
	if (muxing.progressiveTsAesFile)
		return "Progressive TS AES codec checks require a decrypted file.";
	if (muxing.sampleAesFmp4) return SAMPLE_AES_SAMPLE_REQUIRED;
	if (muxing.aes128Segments) return AES128_SAMPLE_REQUIRED;
}

function aesDeliveryOutputKeys(
	expected: ExpectedArtefacts,
	deps: EngineDeps,
	outputKey: string,
): Set<string> {
	return new Set([
		outputKey,
		...(expected.deliveryMirrorOutputKeys ?? []).filter(
			(output) => !deps.unboundDeliveryMirrorOutputKeys?.has(output),
		),
	]);
}

async function verifyAesDelivery(
	report: ReportBuilder,
	deps: EngineDeps,
	expected: ExpectedArtefacts,
	drm: ExpectedDrm,
): Promise<void> {
	const id = `drm:${drm.drmKey}`;
	const method = drm.sampleAesFmp4 ? "SAMPLE-AES" : "AES-128";
	const paths = aesMediaPaths(drm, expected);
	if (!drm.dir || !drm.outputKey || !paths) {
		report.fail(
			id,
			"drm",
			`The planned ${method} output directory or segment naming is absent`,
		);
		return;
	}
	for (const output of aesDeliveryOutputKeys(expected, deps, drm.outputKey)) {
		const listed = await deps.listAll(output, drm.dir.prefix);
		const deliveredObjects = listed.filter(
			(object) => deps.foreignKeyFilter?.(object.key, object, output) !== true,
		);
		const segments = deliveredObjects.filter(
			({ key }) => paths.segmentDirectory(key) !== undefined,
		);
		const destination = `${output}:${drm.dir.pattern}`;
		if (
			!report.assert(
				`${id}:segments:${output}`,
				"drm",
				segments.length > 0,
				`${segments.length} ${method} media object(s) at the planned destination ${destination}`,
			)
		)
			continue;
		const sized = segments.filter((segment) => segment.size !== undefined);
		if (sized.some((segment) => segment.size === 0))
			report.fail(
				`${id}:segment-bytes:${output}`,
				"drm",
				`${method} segments must contain bytes`,
			);
		else if (sized.length < segments.length)
			report.skip(
				`${id}:segment-bytes:${output}`,
				"drm",
				`Object sizes were unavailable for some ${method} segments`,
			);
		else
			report.pass(
				`${id}:segment-bytes:${output}`,
				"drm",
				`Each ${method} segment contains bytes`,
			);
		if (drm.sampleAesFmp4) {
			const mediaDirectories = new Set(
				segments.map(({ key }) => paths.segmentDirectory(key)),
			);
			const initByDirectory = new Map<string, ObjectEntry[]>();
			for (const object of deliveredObjects) {
				const directory = paths.initDirectory(object.key);
				if (directory === undefined || !mediaDirectories.has(directory))
					continue;
				const inits = initByDirectory.get(directory) ?? [];
				inits.push(object);
				initByDirectory.set(directory, inits);
			}
			if (
				!report.assert(
					`${id}:init:${output}`,
					"drm",
					initByDirectory.size === mediaDirectories.size &&
						[...initByDirectory.values()].every(
							([init, extra]) =>
								init !== undefined && extra === undefined && init.size !== 0,
						),
					"Each fMP4 SAMPLE-AES media folder must contain one matching initialization segment",
				)
			)
				continue;
			let protectedInits = 0;
			for (const { key } of [...initByDirectory.values()].flat()) {
				try {
					const boxes = await deps.scanBoxes(
						await deps.fetchObject(output, key),
					);
					if (boxes.schemeType === "cbcs" && boxes.defaultIsProtected === true)
						protectedInits++;
				} catch {
					// The scan is required for every matching initialization segment.
				}
			}
			report.assert(
				`${id}:schm:${output}`,
				"drm",
				protectedInits === mediaDirectories.size,
				`${protectedInits} of ${mediaDirectories.size} fMP4 initialization segments declare protected cbcs samples`,
			);
		}
	}
}

async function verifyProgressiveTsAesDelivery(
	report: ReportBuilder,
	deps: EngineDeps,
	expected: ExpectedArtefacts,
	drm: ExpectedDrm,
	{ filename, keyFileUri }: NonNullable<ExpectedDrm["progressiveTsAes"]>,
): Promise<void> {
	const id = `drm:${drm.drmKey}`;
	if (!drm.dir || !drm.outputKey) {
		report.fail(
			id,
			"drm",
			"The planned Progressive TS AES destination is absent",
		);
		return;
	}
	const perTitle = expected.muxings.some(
		(muxing) => muxing.perTitle && drm.muxingKeys.includes(muxing.muxingKey),
	);
	const { prefix, directoryOf } = vodDestinationPath(drm.dir.pattern, perTitle);
	for (const output of aesDeliveryOutputKeys(expected, deps, drm.outputKey)) {
		const listed = await deps.listAll(output, prefix);
		const files = listed.flatMap((object) => {
			const folder = directoryOf(object.key);
			return folder !== undefined &&
				object.key === `${folder}${filename}` &&
				deps.foreignKeyFilter?.(object.key, object, output) !== true
				? [{ folder, object }]
				: [];
		});
		report.assert(
			`${id}:file:${output}`,
			"drm",
			files.length > 0 && files.every(({ object }) => object.size !== 0),
			`The Progressive TS AES file "${filename}" must exist and contain bytes at ${output}:${drm.dir.pattern}`,
		);
		const folders = new Set(
			perTitle ? files.map(({ folder }) => folder) : [prefix],
		);
		// The key is provisioned before the job, so its age cannot disqualify it.
		const availableKeys = new Set(
			listed
				.filter(({ size }) => size === undefined || size === 16)
				.map(({ key }) => key),
		);
		report.assert(
			`${id}:key-object:${output}`,
			"drm",
			folders.size > 0 &&
				[...folders].every((folder) =>
					availableKeys.has(`${folder}${keyFileUri}`),
				),
			`The provisioned key "${keyFileUri}" must exist alongside the Progressive TS AES file at ${output}:${drm.dir.pattern} and report 16 bytes when size is available`,
		);
	}
	report.skip(
		id,
		"drm",
		"Progressive TS AES encryption checks require a decrypted file",
	);
}

export async function verifyDrm(
	report: ReportBuilder,
	deps: EngineDeps,
	expected: ExpectedArtefacts,
	drm: ExpectedDrm,
): Promise<void> {
	const id = `drm:${drm.drmKey}`;
	if (drm.progressiveTsAes) {
		await verifyProgressiveTsAesDelivery(
			report,
			deps,
			expected,
			drm,
			drm.progressiveTsAes,
		);
		return;
	}
	if (drm.aes128Segments || drm.sampleAesFmp4) {
		await verifyAesDelivery(report, deps, expected, drm);
		return;
	}
	if (drm.kind !== "CENC" && drm.kind !== "FAIRPLAY" && drm.kind !== "SPEKE") {
		report.skip(
			id,
			"drm",
			`${drm.kind} requires a dedicated media verification method`,
		);
		return;
	}
	if (!drm.dir || !drm.outputKey) {
		report.skip(id, "drm", "the DRM row names no destination of its own");
		return;
	}
	const muxing = expected.muxings.find((m) =>
		m.viaDrmKeys?.includes(drm.drmKey),
	);
	const initName = muxing?.initSegment;
	if (!initName) {
		// TS has no init segment, and its encryption is signalled in the HLS media
		// playlist (`#EXT-X-KEY`) rather than in ISO-BMFF boxes — so a box scan is the
		// wrong instrument, not merely unavailable. Every FAIRPLAY row in the corpus
		// lands here, which means FairPlay is currently UNVERIFIED (§9b, review catch);
		// this SKIP says so rather than implying the check ran.
		report.skip(
			id,
			"drm",
			`${muxing?.container ?? "this container"} carries no init segment — its encryption is signalled in the playlist, not in ISO-BMFF boxes, so a box scan cannot verify it (FairPlay/TS is unverified)`,
		);
		return;
	}
	if (muxing?.container === "WEBM_SEGMENTED") {
		// `webmMuxingSchema` sets `initSegmentName: "init.hdr"`, so this used to proceed
		// and hand an EBML file to the MP4 box walker, which found no `pssh` and FAILED a
		// correct encode. WebM encryption lives in EBML ContentEncryption elements.
		report.skip(
			id,
			"drm",
			"WebM encryption lives in EBML ContentEncryption elements, not in ISO-BMFF boxes — the MP4 box walker cannot verify it",
		);
		return;
	}
	const listed = await deps.listAll(drm.outputKey, drm.dir.prefix);
	const init = listed.find((o) => o.key.endsWith(initName));
	if (
		!report.assert(
			`${id}:init`,
			"drm",
			init !== undefined,
			`encrypted init segment ${initName} under ${drm.dir.pattern} — ${init?.key ?? "absent"}`,
		)
	) {
		return;
	}
	let boxes: BoxFacts;
	try {
		// Bounded read: the boxes we need sit at the head of an init segment.
		const path = await deps.fetchObject(
			drm.outputKey,
			(init as ObjectEntry).key,
		);
		boxes = await deps.scanBoxes(path);
	} catch (err) {
		report.fail(
			`${id}:boxes`,
			"drm",
			`could not scan boxes: ${err instanceof Error ? err.message : String(err)}`,
		);
		return;
	}
	const seen = boxes.psshSystemIds.map((x) =>
		x.replace(/-/g, "").toLowerCase(),
	);
	if (drm.systemIds && drm.systemIds.length > 0) {
		// WHICH system, not merely how many. Counting boxes passed an init segment
		// encrypted for PlayReady against a plan configuring Widevine only — a wrong
		// artefact that reads as a working one, which is the worst kind (review catch).
		const missing = drm.systemIds.filter((want) => !seen.includes(want));
		report.assert(
			`${id}:pssh`,
			"drm",
			missing.length === 0,
			`pssh for every configured system ${drm.systemIds.join(", ")} — found ${seen.join(", ") || "none"}${missing.length > 0 ? `, missing ${missing.join(", ")}` : ""}`,
		);
	} else {
		report.assert(
			`${id}:pssh`,
			"drm",
			seen.length > 0,
			`at least one pssh box — found ${seen.length} (${seen.join(", ") || "none"})`,
		);
	}
	if (drm.schemeType) {
		report.assert(
			`${id}:schm`,
			"drm",
			boxes.schemeType === drm.schemeType,
			`schm scheme ${drm.schemeType} — ${boxes.schemeType ?? "absent"}`,
		);
	}
	if (drm.ivSizeBytes) {
		report.assert(
			`${id}:iv`,
			"drm",
			boxes.ivSizeBytes === drm.ivSizeBytes,
			`C9: default_IV_size ${drm.ivSizeBytes} — ${boxes.ivSizeBytes ?? "absent"}`,
		);
	}
	if (drm.kid) {
		report.assert(
			`${id}:kid`,
			"drm",
			boxes.defaultKid === drm.kid,
			`default_KID ${drm.kid} — ${boxes.defaultKid ?? "absent"}`,
		);
	}
}
