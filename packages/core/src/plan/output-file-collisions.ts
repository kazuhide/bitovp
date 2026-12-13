import {
	type FilenameLanguage,
	type FilenameTokens,
	filenameLanguagesOverlap,
	outputFilenamePattern,
	outputFilenamePatternsOverlap,
} from "../live/filename-language";
import { enumerateQcMirrors } from "../vmaf/targets";
import { isStandaloneDeliveryDrm, muxingStreamKeys } from "./muxing-streams";
import {
	muxingSegmentNaming,
	outputFileKeys,
	outputFilePath,
	outputStorageFilenameLanguages,
	outputStorageKeys,
	outputsMayShareStorage,
	staticManifestOutputFiles,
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

/** `{uuid}`, `{bitrate}` and `%number%` become a value per output at the provider. */
const resolvedLater = (text: string) => /[%{}]/.test(text);

/**
 * A destination's file as the plan spells it. The one slash that closes a folder is
 * not part of it; a second one is, and so is a path that is nothing but a slash.
 */
const spelled = (path: string, filename: string) =>
	`${path === "/" ? path : path.replace(/\/$/, "")}/${filename}`;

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
type OutputFilename = ReturnType<typeof outputFilenamePattern>;
type OutputClaim = {
	writer: OutputWriter;
	artifact: string;
	filename: OutputFilename;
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
	const hasSegmentedRaw = plan.muxings.some(
		({ kind }) => kind === "SEGMENTED_RAW",
	);
	if (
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
				perTitleStreams.has(muxing.streamKey) && resolvedLater(path);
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
				const claim: OutputClaim = {
					writer,
					artifact: outputFilePath(path, name),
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
					claim.fixedFiles = outputStorageFilenameLanguages(
						plan,
						writer.destination,
						name,
						tokens,
					);
				}
				for (const target of targets) {
					const earlier = claims.get(target) ?? [];
					for (const other of earlier) {
						const standaloneDrm =
							writer.standaloneDrm || other.writer.standaloneDrm;
						const rawPair =
							!standaloneDrm &&
							(writer.segmentedRaw || other.writer.segmentedRaw);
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
						if (
							(!keyReference &&
								((!standaloneDrm && !rawPair) ||
									(!segmented && !other.segmented) ||
									other.writer.path === writer.path ||
									writersAreExclusive(
										requiredConditions,
										other.requiredConditions,
									))) ||
							reported.has(pair) ||
							// Separate media templates keep their existing allocation
							// rules. A provisioned key can be reused by either, so compare
							// its filename pattern against every affected directory.
							(!keyReference &&
								other.writer.renditionKey !== writer.renditionKey &&
								(dynamicDirectory || other.dynamicDirectory))
						)
							continue;
						const overlap =
							rawPair && claim.fixedFiles && other.fixedFiles
								? fixedFilesOverlap(other.fixedFiles, claim.fixedFiles)
								: outputFilenamePatternsOverlap(
										other.filename,
										claim.filename,
										other.writer.renditionKey === writer.renditionKey &&
											geometry !== undefined,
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
								: "PLAN_SEGMENTED_DRM_OUTPUT_COLLISION",
							level: "error",
							path:
								writer.standaloneDrm || (rawPair && writer.segmentedRaw)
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
	return issues;
}

/** The compiler writes a video-only QC file in addition to the declared
 * delivery. Even a conditional muxing must not overwrite that measurement.
 * Watch rules run this before admission and again on the final rebased plan. */
export function qcMirrorOutputCollisions(
	plan: EncodingPlan,
	azureAccounts?: ReadonlyMap<string, string>,
): PlanIssue[] {
	if (plan.qc?.only) return [];
	const literal = { policyTokens: false, randomTokens: false };
	const outputs = new Map(plan.outputs.map((output) => [output.key, output]));
	const mirrors = enumerateQcMirrors(plan).map(({ destination, path }) => ({
		output: outputs.get(destination.outputKey),
		path: outputFilePath("", path),
		pattern: outputFilenamePattern("", path, literal),
	}));
	if (!mirrors.length) return [];

	const issues: PlanIssue[] = [];
	function check(
		destination: { outputKey: string; path: string },
		name: string,
		tokens: FilenameTokens,
		path: string,
	) {
		const output = outputs.get(destination.outputKey);
		if (!output) return;
		const artifact = outputFilePath(destination.path, name);
		const pattern =
			(tokens.policyTokens || tokens.randomTokens) && resolvedLater(name)
				? outputFilenamePattern(destination.path, name, tokens)
				: undefined;
		const conflict = mirrors.find(
			(mirror) =>
				mirror.output &&
				(mirror.path === artifact ||
					(pattern &&
						outputFilenamePatternsOverlap(mirror.pattern, pattern, false))) &&
				// Every writer also sends its file to every delivery mirror.
				(plan.deliveryMirrors?.length ||
					outputsMayShareStorage(mirror.output, output, azureAccounts)),
		);
		if (conflict)
			issues.push({
				code: "PLAN_QC_MIRROR_OUTPUT_COLLISION",
				level: "error",
				path,
				message: `Delivery can overwrite the QC mirror "${conflict.path}". Choose a separate QC folder or delivery filename.`,
			});
	}

	for (const [index, muxing] of plan.muxings.entries()) {
		const names = writtenNames(muxing, muxingSegmentNaming(muxing));
		for (const file of names) {
			if (muxing.destination)
				check(
					muxing.destination,
					file.name,
					file,
					`muxings[${index}].destination`,
				);
			for (const [i, drm] of plan.drm.entries()) {
				if (drm.muxingKey === muxing.key)
					check(drm.destination, file.name, file, `drm[${i}].destination`);
			}
		}
	}
	for (const [index, drm] of plan.drm.entries()) {
		if (drm.kind === "AES")
			check(
				drm.destination,
				drm.keyFileUri,
				literal,
				`drm[${index}].keyFileUri`,
			);
	}
	for (const file of staticManifestOutputFiles(plan))
		check(file.destination, file.filename, literal, file.path);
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
 * every other muxing's. Manifests, sprites and thumbnails are not compared here.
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
 */
export function outputFileCollisions(
	plan: EncodingPlan,
	level: "error" | "warning" = "error",
): PlanIssue[] {
	// A measurement-only job writes none of its muxings.
	if (plan.qc?.only) return [];
	const conditional = new Set(
		plan.renditions
			.filter((rendition) => rendition.conditions !== undefined)
			.map((rendition) => rendition.key),
	);
	const writers = new Map<string, { key: string; spellings: Set<string> }[]>();
	const issues: PlanIssue[] = [];
	for (const [index, muxing] of plan.muxings.entries()) {
		const filename = fileNameOf(muxing);
		if (filename === undefined || resolvedLater(filename)) continue;
		if (muxingStreamKeys(muxing).some((key) => conditional.has(key))) continue;
		// An encrypted muxing writes through its DRM configurations as well, or instead.
		const destinations = [
			...(muxing.destination ? [muxing.destination] : []),
			...(plan.drm ?? [])
				.filter((drm) => drm.muxingKey === muxing.key)
				.map((drm) => drm.destination),
		].filter((destination) => !resolvedLater(destination.path));
		const own = new Map<string, Set<string>>();
		const same: Found = { others: new Set() };
		const near: Found = { others: new Set() };
		for (const destination of destinations) {
			const spelling = spelled(destination.path, filename);
			const path = outputFilePath(destination.path, filename);
			const files = outputFileKeys(plan, { destination, filename });
			for (const file of files) {
				for (const other of writers.get(file) ?? []) {
					const found = other.spellings.has(spelling) ? same : near;
					found.others.add(other.key);
					found.shared ??= path;
				}
				const earlier = own.get(file);
				if (earlier !== undefined)
					(earlier.has(spelling) ? same : near).twice ??= path;
			}
			for (const file of files)
				own.set(file, (own.get(file) ?? new Set<string>()).add(spelling));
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
				level: certain ? level : "warning",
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
