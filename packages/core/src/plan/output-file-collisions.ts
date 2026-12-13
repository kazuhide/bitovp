import {
	sceneAnalysisFilename,
	sceneAnalysisLocales,
} from "../content-library/languages";
import {
	type FilenameLanguage,
	type FilenameTokens,
	filenameLanguagesOverlap,
	hasOutputVariable,
	hasPerTitleDirectoryVariable,
	type OutputFilenamePattern,
	outputFilenamePattern,
	outputFilenamePatternsOverlap,
	qcOutputFilenameLanguage,
} from "../live/filename-language";
import { enumerateQcMirrors } from "../vmaf/targets";
import { supplementFilename } from "./encoding-supplements";
import { hlsPerTitleMuxings, hlsPerTitleVariantTarget } from "./hls-legs";
import { hlsStaticChildUris } from "./hls-media-defaults";
import { isStandaloneDeliveryDrm, muxingStreamKeys } from "./muxing-streams";
import {
	azureBlobPattern,
	hlsPlaylistStorageResolver,
	literalOutputPath,
	muxingSegmentNaming,
	outputFilePath,
	outputFileTargets,
	outputStorageFilenameLanguages,
	outputStorageKeys,
	outputsMayShareStorage,
	staticManifestOutputFiles,
	storageIdentity,
} from "./output-files";
import {
	closedFixedPerTitleResult,
	isPerTitleRendition,
	resolveFixedPerTitleDirectory,
} from "./per-title-results";
import {
	AUDIO_CODECS,
	type EncodingPlan,
	type PlanMuxing,
	type PlanRendition,
} from "./schema";
import {
	type StreamCondition,
	type StreamConditionMedia,
	streamConditionsAreExclusive,
} from "./stream-conditions";
import type { PlanIssue } from "./validate";

/**
 * The name of the one file a muxing writes, for the kinds that write one.
 * Segmented kinds write many files, which the provider names.
 */
function fileNameOf(muxing: PlanMuxing): string | undefined {
	if (muxing.kind === "WEBM")
		return muxing.progressive ? (muxing.filename ?? "output.webm") : undefined;
	return "filename" in muxing ? muxing.filename : undefined;
}

/** The outputs one muxing shares a file with, at one level of certainty. */
type Found = { others: Set<string>; shared?: string; twice?: string };

type AssessedCondition = {
	ingestKey: string;
	encodingKey: string | undefined;
	media: StreamConditionMedia;
	condition: StreamCondition;
};
type ProvisionedKeyFile = {
	filename: string;
	credentialId: string;
	path: string;
};
type OutputWriter = {
	renditionKey: string;
	destination: { outputKey: string; path: string };
	owner: string;
	path: string;
	standaloneDrm: boolean;
	segmentedRaw?: true;
	keyFile?: ProvisionedKeyFile;
};
type OutputClaim = {
	writer: OutputWriter;
	artifact: string;
	filename: OutputFilenamePattern;
	checkedWholeFile: boolean;
	fixedFiles?: ReadonlyMap<string, FilenameLanguage | undefined>;
	segmented: boolean;
	dynamicDirectory: boolean;
	requiredConditions: AssessedCondition[];
	keyFile?: ProvisionedKeyFile;
};

function renditionMedia(codec: PlanRendition["codec"]): StreamConditionMedia {
	if (AUDIO_CODECS.has(codec)) return "audio";
	return codec === "WEBVTT" || codec === "IMSC" || codec === "DVB_SUBTITLE"
		? "subtitle"
		: "video";
}

function requiredMuxingConditions(
	muxing: PlanMuxing,
	renditions: ReadonlyMap<string, PlanRendition>,
): AssessedCondition[] {
	const streams = muxingStreamKeys(muxing);
	// A writer with one track depends on that track. With several, only an
	// explicit DROP_MUXING guarantees omission if any condition fails.
	if (
		streams.length > 1 &&
		(!("streamConditionsMode" in muxing) ||
			muxing.streamConditionsMode !== "DROP_MUXING")
	)
		return [];
	return streams.flatMap((key) => {
		const rendition = renditions.get(key);
		return rendition?.conditions
			? [
					{
						ingestKey: rendition.ingestKey,
						encodingKey: rendition.encodingKey,
						media: renditionMedia(rendition.codec),
						condition: rendition.conditions,
					},
				]
			: [];
	});
}

function writersAreExclusive(
	left: AssessedCondition[],
	right: AssessedCondition[],
): boolean {
	return left.some((a) =>
		right.some(
			(b) =>
				a.ingestKey === b.ingestKey &&
				a.encodingKey === b.encodingKey &&
				// AUTO selection can choose different audio and video tracks.
				a.media === b.media &&
				streamConditionsAreExclusive(a.condition, b.condition),
		),
	);
}

/** Mirror the muxing dispatch: whole files are literal, and only the
 * template fields expand random tokens. Init names never expand policy tokens. */
function writtenNames(
	muxing: PlanMuxing,
	segmentNaming: string | undefined,
): ({ name: string } & FilenameTokens)[] {
	if (segmentNaming === undefined) {
		const filename = fileNameOf(muxing);
		return filename === undefined
			? []
			: [{ name: filename, policyTokens: false, randomTokens: false }];
	}
	const result = [];
	if ("initSegmentName" in muxing) {
		const template =
			"initSegmentNameTemplate" in muxing
				? muxing.initSegmentNameTemplate
				: undefined;
		result.push({
			name: template || muxing.initSegmentName,
			policyTokens: false,
			randomTokens: Boolean(template),
		});
	}
	result.push({
		name: segmentNaming,
		policyTokens: true,
		randomTokens:
			"segmentNamingTemplate" in muxing &&
			Boolean(muxing.segmentNamingTemplate),
	});
	return result;
}

function provisionedKeyCollision(
	key: OutputClaim,
	writer: OutputClaim,
	keyFile: ProvisionedKeyFile,
): PlanIssue {
	return {
		code: "PLAN_AES_KEY_FILE_COLLISION",
		level: "error",
		path: keyFile.path,
		message: writer.keyFile
			? `${key.writer.owner} and ${writer.writer.owner} reference the key file "${key.artifact}" with different saved credentials. Use one saved credential or distinct key filenames or folders.`
			: `The AES key file "${key.artifact}" for ${key.writer.owner} overlaps "${writer.artifact}" from ${writer.writer.owner}. Use a distinct key filename or folder.`,
	};
}

function fixedFilesOverlap(
	left: ReadonlyMap<string, FilenameLanguage | undefined>,
	right: ReadonlyMap<string, FilenameLanguage | undefined>,
): boolean {
	return [...left].some(
		([storage, filename]) =>
			right.has(storage) &&
			filenameLanguagesOverlap(filename, right.get(storage), {
				bindRepeatedNumber: true,
			}),
	);
}

/** Compare actual file languages on each physical storage, including mirrors.
 * A DRM writer inherits its muxing's naming policies even if the muxing has
 * no clear destination. An AES key file reserves its referenced object. */
function segmentedOutputCollisions(plan: EncodingPlan): PlanIssue[] {
	const drms = plan.drm ?? [];
	const azure = new Set(
		plan.outputs
			.filter((output) => output.kind === "AZURE")
			.map((output) => storageIdentity(output, plan.outputs)),
	);

	const hasSegmentedRaw = plan.muxings.some(
		({ kind }) => kind === "SEGMENTED_RAW",
	);
	if (
		!azure.size &&
		!hasSegmentedRaw &&
		!drms.some((drm) => isStandaloneDeliveryDrm(drm.kind))
	)
		return [];
	const claims = new Map<string, OutputClaim[]>();
	const renditions = new Map(
		plan.renditions.map((rendition) => [rendition.key, rendition] as const),
	);
	const perTitleStreams = new Set(
		plan.renditions
			.filter(isPerTitleRendition)
			.map((rendition) => rendition.key),
	);
	const issues: PlanIssue[] = [];
	for (const [index, muxing] of plan.muxings.entries()) {
		const segmentNaming = muxingSegmentNaming(muxing);
		const segmented = segmentNaming !== undefined;
		const names = writtenNames(muxing, segmentNaming);
		const geometry = closedFixedPerTitleResult(
			plan,
			renditions.get(muxing.streamKey),
		);
		const requiredConditions = requiredMuxingConditions(muxing, renditions);
		const conditional = muxingStreamKeys(muxing).some(
			(key) => renditions.get(key)?.conditions,
		);
		const children: OutputWriter[] = drms.flatMap((drm, i) =>
			drm.muxingKey === muxing.key
				? [
						{
							renditionKey: muxing.streamKey,
							destination: drm.destination,
							owner: `DRM output "${drm.key}"`,
							path: `drm[${i}].destination.path`,
							standaloneDrm: isStandaloneDeliveryDrm(drm.kind),
							...(drm.kind === "AES" && {
								keyFile: {
									filename: drm.keyFileUri,
									credentialId: drm.credentialId.toLowerCase(),
									path: `drm[${i}].keyFileUri`,
								},
							}),
						},
					]
				: [],
		);
		const writers: OutputWriter[] = [
			...(muxing.destination
				? [
						{
							renditionKey: muxing.streamKey,
							destination: muxing.destination,
							owner: `clear muxing "${muxing.key}"`,
							path: `muxings[${index}].destination.path`,
							standaloneDrm: false,
							...(muxing.kind === "SEGMENTED_RAW" && {
								segmentedRaw: true as const,
							}),
						},
					]
				: []),
			...children,
		];
		for (const writer of writers) {
			const reported = new Set<string>();
			const { outputKey, path } = writer.destination;
			const targets = outputStorageKeys(plan, outputKey);
			const dynamicDirectory =
				perTitleStreams.has(muxing.streamKey) && hasOutputVariable(path);
			const declaredDirectory = resolveFixedPerTitleDirectory(path, geometry);
			const files: ({
				name: string;
				keyFile?: ProvisionedKeyFile;
			} & FilenameTokens)[] = [...names];
			if (writer.keyFile)
				files.push({
					name: writer.keyFile.filename,
					keyFile: writer.keyFile,
					policyTokens: false,
					randomTokens: false,
				});
			for (const { name, keyFile, ...tokens } of files) {
				const media: OutputClaim = {
					writer,
					artifact: outputFilePath(path, name),
					// The whole-file pass skips conditional streams and tokens.
					checkedWholeFile:
						!segmented &&
						!conditional &&
						!hasOutputVariable(path) &&
						!hasOutputVariable(name),
					filename: outputFilenamePattern(declaredDirectory, name, {
						...tokens,
						perTitleDirectoryTokens: dynamicDirectory,
					}),
					segmented,
					dynamicDirectory,
					requiredConditions,
					keyFile,
				};
				if (
					hasSegmentedRaw &&
					!dynamicDirectory &&
					!writer.standaloneDrm &&
					!keyFile
				) {
					media.fixedFiles = outputStorageFilenameLanguages(
						plan,
						writer.destination,
						name,
						tokens,
					);
				}
				for (const target of targets) {
					const blob = azure.has(target);
					const claim = blob
						? {
								...media,
								filename: azureBlobPattern(
									declaredDirectory,
									name,
									tokens,
									dynamicDirectory ? writer.renditionKey : undefined,
								),
							}
						: media;
					const earlier = claims.get(target) ?? [];
					for (const other of earlier) {
						const standaloneDrm =
							writer.standaloneDrm || other.writer.standaloneDrm;
						const rawPair =
							!standaloneDrm &&
							(writer.segmentedRaw || other.writer.segmentedRaw);
						const protectedPair =
							(standaloneDrm || rawPair) && (segmented || other.segmented);
						const blobPair =
							blob && !(claim.checkedWholeFile && other.checkedWholeFile);
						const keyClaim = keyFile ? claim : other;
						const keyReference = keyClaim.keyFile;
						const peer = keyFile ? other : claim;
						const pair = keyReference
							? JSON.stringify([
									other.writer.path,
									keyReference.path,
									peer.keyFile?.path,
								])
							: other.writer.path;
						if (
							keyReference &&
							peer.keyFile?.credentialId === keyReference.credentialId
						)
							continue; // A key file serves the same bytes for both configurations.
						if (reported.has(pair)) continue;
						const sameRendition =
							other.writer.renditionKey === writer.renditionKey;
						if (!keyReference) {
							if (!protectedPair && !blobPair) continue;
							if (
								(!blob && other.writer.path === writer.path) ||
								writersAreExclusive(
									requiredConditions,
									other.requiredConditions,
								)
							)
								continue;
							// Keep the existing non-Blob policy. Azure writers can target
							// the same key even when both expand independent directories.
							if (
								!blob &&
								!sameRendition &&
								(dynamicDirectory || other.dynamicDirectory)
							)
								continue;
						}
						const overlap =
							!blob && rawPair && claim.fixedFiles && other.fixedFiles
								? fixedFilesOverlap(other.fixedFiles, claim.fixedFiles)
								: outputFilenamePatternsOverlap(
										other.filename,
										claim.filename,
										sameRendition && geometry !== undefined,
									);
						if (!overlap) continue;
						reported.add(pair);
						if (keyReference) {
							issues.push(
								provisionedKeyCollision(keyClaim, peer, keyReference),
							);
							continue;
						}
						const paths =
							claim.artifact === other.artifact
								? `"${claim.artifact}"`
								: `"${claim.artifact}" and "${other.artifact}"`;
						issues.push({
							code: rawPair
								? "PLAN_SEGMENTED_RAW_OUTPUT_COLLISION"
								: protectedPair
									? "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION"
									: "PLAN_OUTPUT_FILE_COLLISION",
							level: "error",
							path:
								!protectedPair || writer.standaloneDrm || writer.segmentedRaw
									? writer.path
									: other.writer.path,
							message: `${writer.owner} and ${other.writer.owner} can write the same storage object from ${paths}. Use distinct folders or names.`,
						});
					}
					earlier.push(claim);
					claims.set(target, earlier);
				}
			}
		}
	}
	if (azure.size)
		issues.push(
			...azureAdditionalOutputCollisions(plan, azure, claims, renditions),
		);
	return issues;
}

/** Reserve init, segments, whole files and keys before checking manifest
 * and ancillary objects against those reservations and each other. */
function azureAdditionalOutputCollisions(
	plan: EncodingPlan,
	azure: ReadonlySet<string>,
	claims: ReadonlyMap<string, OutputClaim[]>,
	renditions: ReadonlyMap<string, PlanRendition>,
) {
	const writers = new Map<
		string,
		{ path: string; filename: OutputFilenamePattern }[]
	>();
	for (const storage of azure)
		writers.set(
			storage,
			(claims.get(storage) ?? []).map(({ keyFile, writer, filename }) => ({
				path: keyFile?.path ?? writer.path,
				filename,
			})),
		);
	const issues: PlanIssue[] = [];
	visitAdditionalOutputs(
		plan,
		(destination, name, tokens, path, renditionKey, copied = true) => {
			const rendition = renditionKey ? renditions.get(renditionKey) : undefined;
			const folder = resolveFixedPerTitleDirectory(
				destination.path,
				closedFixedPerTitleResult(plan, rendition),
			);
			const filename = azureBlobPattern(
				folder,
				name,
				tokens,
				rendition && isPerTitleRendition(rendition) ? rendition.key : undefined,
			);
			const targets = outputStorageKeys(
				copied ? plan : { outputs: plan.outputs },
				destination.outputKey,
			);
			let first: string | undefined;
			for (const target of targets) {
				const earlier = writers.get(target);
				if (!earlier) continue;
				first ??= earlier.find((other) =>
					outputFilenamePatternsOverlap(other.filename, filename, false),
				)?.path;
				earlier.push({ path, filename });
			}
			if (first)
				issues.push({
					code: "PLAN_OUTPUT_FILE_COLLISION",
					level: "error",
					path,
					message: `${path} and ${first} can both write Azure object "${outputFilePath(destination.path, name)}". Choose distinct folders or names.`,
				});
		},
		azure,
	);
	return issues;
}

/** QC-only jobs still use the original muxing destinations to derive their
 * mirrors. Ignore delivery steps that the compiler drops, but keep AI output
 * and supplements. A retained step log may contain either even though fresh
 * admission now rejects them. Never modify the stored plan. */
function emittedDelivery(plan: EncodingPlan): EncodingPlan {
	return plan.qc?.only
		? {
				...plan,
				muxings: [],
				drm: [],
				manifests: [],
				thumbnails: [],
				sprites: [],
			}
		: plan;
}

/** The compiler writes a video-only QC file in addition to the declared
 * delivery. Even a conditional muxing must not overwrite that measurement.
 * Watch rules run this before admission and again on the final rebased plan. */
export function qcMirrorOutputCollisions(
	plan: EncodingPlan,
	azureAccounts?: ReadonlyMap<string, string>,
): PlanIssue[] {
	const generated = enumerateQcMirrors(plan);
	if (!generated.length) return [];

	// A mirror override replaces the template directory checked by C4.
	// A flexible template can produce several results for the same filename.
	const issues: PlanIssue[] = [];
	const override = plan.qc?.mirrorPath;
	if (
		override !== undefined &&
		!override.includes("{uuid}") &&
		!override.includes("{bitrate}") &&
		generated.some(
			({ rendition }) =>
				isPerTitleRendition(rendition) &&
				!closedFixedPerTitleResult(plan, rendition),
		)
	) {
		issues.push({
			code: "C4",
			level: "error",
			path: "qc.mirrorPath",
			message:
				"Per-Title QC mirrors need a {uuid} or {bitrate} directory variable to keep generated renditions separate.",
		});
	}
	const delivery = emittedDelivery(plan);
	const literal = { policyTokens: false, randomTokens: false };
	const outputs = new Map(plan.outputs.map((output) => [output.key, output]));
	const renditions = new Map(plan.renditions.map((r) => [r.key, r]));
	const fanout = plan.outputs.filter((output) =>
		plan.deliveryMirrors?.some((m) => m.outputKey === output.key),
	);

	// Bind only geometry the QC reader knows. Even for one fixed result,
	// comparing both writers with the same bitrate or UUID is insufficient:
	// a delivery key could look like a mirror at a different bitrate or UUID.
	// The reader must identify each candidate independently, including when
	// the actual mirror was never emitted.
	function claim(
		directory: string,
		filename: string,
		tokens: FilenameTokens,
		renditionKey?: string,
	) {
		const rendition = renditionKey ? renditions.get(renditionKey) : undefined;
		const geometry = closedFixedPerTitleResult(plan, rendition);
		const folder = resolveFixedPerTitleDirectory(directory, geometry);
		const perTitleDirectoryTokens = Boolean(
			rendition &&
				isPerTitleRendition(rendition) &&
				hasPerTitleDirectoryVariable(folder),
		);
		return {
			path: outputFilePath(folder, filename),
			dynamic:
				perTitleDirectoryTokens ||
				((tokens.policyTokens || tokens.randomTokens) &&
					hasOutputVariable(filename)),
			language: qcOutputFilenameLanguage(folder, filename, {
				...tokens,
				perTitleDirectoryTokens,
			}),
		};
	}
	const mirrors = generated.map(({ destination, path, rendition }) => ({
		output: outputs.get(destination.outputKey),
		...claim(path, "", literal, rendition.key),
	}));

	function check(
		destination: { outputKey: string; path: string },
		name: string,
		tokens: FilenameTokens,
		path: string,
		renditionKey?: string,
		copied = true,
	) {
		const output = outputs.get(destination.outputKey);
		if (!output) return;
		const file = claim(destination.path, name, tokens, renditionKey);
		const conflict = mirrors.find((mirror) => {
			if (!mirror.output) return false;
			if (!mirror.dynamic && !file.dynamic) {
				if (file.path !== mirror.path) return false;
			} else if (
				!filenameLanguagesOverlap(mirror.language, file.language, {
					bindRepeatedNumber: true,
				})
			)
				return false;
			// The QC file always fans out. An AI description writes only to
			// its own destination and can still collide with one of those copies.
			return (
				outputsMayShareStorage(mirror.output, output, azureAccounts) ||
				fanout.some(
					(copy) =>
						copied || outputsMayShareStorage(copy, output, azureAccounts),
				)
			);
		});
		if (conflict)
			issues.push({
				code: "PLAN_QC_MIRROR_OUTPUT_COLLISION",
				level: "error",
				path,
				message: `Output can overwrite the QC mirror "${conflict.path}". Choose a separate QC folder or output filename.`,
			});
	}

	for (const [index, muxing] of delivery.muxings.entries()) {
		const names = writtenNames(muxing, muxingSegmentNaming(muxing));
		for (const file of names) {
			if (muxing.destination)
				check(
					muxing.destination,
					file.name,
					file,
					`muxings[${index}].destination`,
					muxing.streamKey,
				);
		}
		for (const [i, drm] of delivery.drm.entries()) {
			if (drm.muxingKey !== muxing.key) continue;
			for (const file of names)
				check(
					drm.destination,
					file.name,
					file,
					`drm[${i}].destination`,
					muxing.streamKey,
				);
			if (drm.kind === "AES")
				check(
					drm.destination,
					drm.keyFileUri,
					literal,
					`drm[${i}].keyFileUri`,
					muxing.streamKey,
				);
		}
	}
	visitAdditionalOutputs(delivery, check);
	return issues;
}

/** The compiler fans all of these writes out to delivery mirrors, except
 * for the AI description. A relative HLS child resolves against its master
 * on each target, including any subfolders in the master filename. */
function visitAdditionalOutputs(
	plan: EncodingPlan,
	check: (
		destination: OutputWriter["destination"],
		name: string,
		tokens: FilenameTokens,
		path: string,
		renditionKey?: string,
		copied?: boolean,
	) => void,
	azure?: ReadonlySet<string>,
) {
	const literal = { policyTokens: false, randomTokens: false };
	// Keep a mirror's SFTP or NetStorage normalization out of Azure keys.
	const paths = (resolved: ReadonlyMap<string, string>) =>
		new Set(
			[...resolved]
				.filter(([storage]) => !azure || azure.has(storage))
				.map(([, key]) => key),
		);
	for (const file of staticManifestOutputFiles(plan))
		check(file.destination, file.filename, literal, file.path);
	for (const [index, manifest] of plan.manifests.entries()) {
		if (manifest.kind !== "HLS" || manifest.generationMode === "DEFAULT")
			continue;
		let resolve: ReturnType<typeof hlsPlaylistStorageResolver>;
		try {
			resolve = hlsPlaylistStorageResolver(
				plan,
				manifest.destination,
				manifest.manifestName,
			);
		} catch {
			continue; // Invalid master paths are handled by manifest validation.
		}
		for (const uri of hlsStaticChildUris(plan, manifest)) {
			for (const key of paths(resolve(uri)))
				check(
					{ ...manifest.destination, path: "" },
					key,
					literal,
					`manifests[${index}]`,
				);
		}
		if (azure && hlsPerTitleMuxings(plan, manifest).length) {
			const variant = hlsPerTitleVariantTarget(manifest).uriTemplate.replace(
				/\{(?:avg|codec)Bitrate\}/u,
				"%number%",
			);
			for (const path of paths(resolve(".")))
				check(
					{ ...manifest.destination, path },
					variant,
					{ ...literal, policyTokens: true },
					`manifests[${index}]`,
				);
		}
	}
	for (const [index, supplement] of (plan.supplements ?? []).entries()) {
		if (!("destination" in supplement)) continue;
		if (
			azure &&
			supplement.kind === "WEBVTT_SIDECAR" &&
			supplement.segmentation
		) {
			check(
				supplement.destination,
				"fileSequence%number%.webvtt",
				{ ...literal, policyTokens: true },
				`supplements[${index}].destination`,
			);
			continue;
		}
		const filename = supplementFilename(supplement);
		if (filename)
			check(
				supplement.destination,
				filename,
				literal,
				`supplements[${index}].destination`,
				"renditionKey" in supplement ? supplement.renditionKey : undefined,
			);
	}
	for (const [index, thumbnail] of plan.thumbnails.entries())
		check(
			thumbnail.destination,
			thumbnail.pattern,
			{ ...literal, policyTokens: true, thumbnailPosition: true },
			`thumbnails[${index}].pattern`,
			thumbnail.streamKey,
		);
	for (const [index, sprite] of plan.sprites.entries()) {
		check(
			sprite.destination,
			sprite.filename,
			{ ...literal, policyTokens: true },
			`sprites[${index}].filename`,
			sprite.streamKey,
		);
		if (sprite.vttName)
			check(
				sprite.destination,
				sprite.vttName,
				literal,
				`sprites[${index}].vttName`,
				sprite.streamKey,
			);
	}
	const analysis = plan.aiSceneAnalysis;
	if (analysis) {
		const description = analysis.assetDescription;
		for (const locale of sceneAnalysisLocales(analysis.outputLanguageCodes))
			check(
				description.destination,
				sceneAnalysisFilename(description.filename, locale),
				literal,
				"aiSceneAnalysis.assetDescription.filename",
				undefined,
				false,
			);
	}
}

/** A primary and a fan-out destination, or two fan-out destinations,
 * can name the same container under different Azure credential IDs.
 * Check before deduplicating physical file keys for the writer comparison. */
function azureMirrorAliases(plan: EncodingPlan): PlanIssue[] {
	if (!plan.deliveryMirrors?.length) return [];
	const active = new Set(
		[
			...(plan.qc?.only
				? enumerateQcMirrors(plan)
				: [
						...plan.muxings,
						...plan.drm,
						...plan.manifests,
						...plan.thumbnails,
						...plan.sprites,
					]),
			...(plan.supplements ?? []).filter((site) => "destination" in site),
		].flatMap(({ destination }) =>
			destination ? [destination.outputKey] : [],
		),
	);
	if (!active.size) return [];
	const azure = plan.outputs.filter((output) => output.kind === "AZURE");
	const seen = new Map<string, string>();
	for (const output of azure)
		if (active.has(output.key))
			seen.set(storageIdentity(output, azure), output.key);
	const issues: PlanIssue[] = [];
	for (const [index, { outputKey }] of plan.deliveryMirrors.entries()) {
		const target = azure.find((output) => output.key === outputKey);
		if (!target) continue;
		const key = storageIdentity(target, azure);
		const prior = seen.get(key);
		if (prior !== undefined && prior !== outputKey) {
			issues.push({
				code: "PLAN_OUTPUT_FILE_COLLISION",
				level: "error",
				path: `deliveryMirrors[${index}].outputKey`,
				message: `Azure mirror "${outputKey}" shares a container with "${prior}". Choose a separate storage account or container for each copy.`,
			});
		}
		seen.set(key, outputKey);
	}
	return issues;
}

/**
 * Two outputs that each write one file must not write the same file.
 *
 * Nothing else catches it: keys are unique, every reference resolves, the plan
 * compiles, and storage then keeps one output under the name both were given.
 * A plan that puts several files in one folder is a single typed name away from
 * it, and the file-export flow writes exactly such plans.
 *
 * "The same file" is decided where the bytes land: an output listed under two keys
 * is one bucket, and a delivery mirror receives every destination's files. The
 * outputs compared are the ones a muxing writes under its file name: its own
 * destination and those of its DRM configurations, against each other and against
 * every other muxing's. Azure additionally reserves the init and segment names,
 * manifests, sprites and other declared writers on each physical account.
 *
 * Only what is certain is refused. Two paths spelled the same are one file. Two that
 * differ only in how they spell their way there ("./out" and "out", "a//b" and
 * "a/b", "out//" and "out") are one file if the storage normalises paths and two if
 * it does not, and which it does is not measured: that is a warning. A muxing that
 * is certain of one output and unsure of another is refused, and told of the one it
 * is certain of. Which muxing the plan lists first decides where an issue is
 * reported and never whether: every spelling an output reached a file under is
 * kept and compared. A path or a name with a
 * placeholder gets its value at the provider (per-title paths, which need one, have
 * their own rule, C4). A muxing with a conditional stream may not be written at all
 * — for one that holds other streams too, Bitmovin's `streamConditionsMode` decides,
 * and its default is unmeasured (`PLAN_MUXING_CONDITIONAL_STREAM`) — so two of those
 * can share a name on purpose: one for sources that meet a condition, one for the
 * rest.
 *
 * `level` is the level of a certain collision: an error, except on a re-run of a job
 * that was accepted before this rule existed (`demoteFileOutputRails`).
 * Azure accounts can converge after credential edits. A confirmed Azure
 * overwrite is always an error, even when retrying an older job.
 */
export function outputFileCollisions(
	plan: EncodingPlan,
	level: "error" | "warning" = "error",
): PlanIssue[] {
	const issues = azureMirrorAliases(plan);
	if (plan.qc?.only)
		return [
			...issues,
			...segmentedOutputCollisions(emittedDelivery(plan)),
			...qcMirrorOutputCollisions(plan),
		];
	const conditional = new Set(
		plan.renditions
			.filter((rendition) => rendition.conditions !== undefined)
			.map((rendition) => rendition.key),
	);
	const writers = new Map<string, { key: string; spellings: Set<string> }[]>();
	for (const [index, muxing] of plan.muxings.entries()) {
		const filename = fileNameOf(muxing);
		if (filename === undefined || hasOutputVariable(filename)) continue;
		if (muxingStreamKeys(muxing).some((key) => conditional.has(key))) continue;
		// An encrypted muxing writes through its DRM configurations as well, or instead.
		const destinations = [
			...(muxing.destination ? [muxing.destination] : []),
			...(plan.drm ?? [])
				.filter((drm) => drm.muxingKey === muxing.key)
				.map((drm) => drm.destination),
		].filter((destination) => !hasOutputVariable(destination.path));
		let azureConflict = false;
		const own = new Map<string, Set<string>>();
		const same: Found = { others: new Set() };
		const near: Found = { others: new Set() };
		for (const destination of destinations) {
			const path = outputFilePath(destination.path, filename);
			const files = outputFileTargets(plan, { destination, filename });
			for (const [file, kind] of files) {
				// A delivery mirror can use a different path convention from its primary.
				const spelling = literalOutputPath(
					destination.path,
					filename,
					kind === "AZURE",
				);
				for (const other of writers.get(file) ?? []) {
					const found = other.spellings.has(spelling) ? same : near;
					if (found === same && kind === "AZURE") azureConflict = true;
					found.others.add(other.key);
					found.shared ??= path;
				}
				const earlier = own.get(file);
				if (earlier !== undefined) {
					const found = earlier.has(spelling) ? same : near;
					if (found === same && kind === "AZURE") azureConflict = true;
					found.twice ??= path;
				}
				own.set(file, (earlier ?? new Set<string>()).add(spelling));
			}
		}
		const certain = same.shared !== undefined || same.twice !== undefined;
		const { others, shared, twice } = certain ? same : near;
		if (shared !== undefined || twice !== undefined) {
			const names = [...others].map((key) => `muxing "${key}"`).join(" and ");
			const what =
				shared !== undefined
					? `writes "${shared}", the file that ${names} ${others.size > 1 ? "write" : "writes"}`
					: `writes "${twice}" from two of its outputs`;
			issues.push({
				code: "PLAN_OUTPUT_FILE_COLLISION",
				level: azureConflict ? "error" : certain ? level : "warning",
				path: `muxings[${index}].filename`,
				message: certain
					? `muxing "${muxing.key}" ${what} — one would replace the other. Give each file its own name or folder.`
					: `muxing "${muxing.key}" ${what}, if the storage reads the two spellings of that path as one — one would then replace the other. Spell the path one way, or give each file its own name or folder.`,
			});
		}
		for (const [file, spellings] of own)
			writers.set(file, [
				...(writers.get(file) ?? []),
				{ key: muxing.key, spellings },
			]);
	}
	return [
		...issues,
		...segmentedOutputCollisions(plan),
		...qcMirrorOutputCollisions(plan),
	];
}
