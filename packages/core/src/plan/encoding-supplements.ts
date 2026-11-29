import {
	outputFileKeys,
	outputStorageKeys,
	staticManifestOutputFiles,
	staticMuxingOutputFiles,
} from "./output-files";
import type { EncodingPlan, EncodingSupplement } from "./schema";
import type { PlanIssue } from "./validate";

/** Segmented WebVTT sidecars emit numbered files in their destination folder. */
const sidecarFragment = /^fileSequence(?:0|[1-9]\d*)\.webvtt$/;
const firstSidecarFragment = "fileSequence0.webvtt";
const sidecarSequenceNaming = "fileSequence%number%.webvtt";

function numberedMuxingDestinations(plan: EncodingPlan) {
	if (plan.qc?.only) return [];
	const writers = plan.muxings.filter((muxing) => {
		if (!("segmentNaming" in muxing)) return false;
		const policy =
			"segmentNamingTemplate" in muxing
				? (muxing.segmentNamingTemplate ?? muxing.segmentNaming)
				: muxing.segmentNaming;
		return policy === sidecarSequenceNaming;
	});
	const keys = new Set(writers.map(({ key }) => key));
	return [
		...writers.flatMap(({ destination }) => (destination ? [destination] : [])),
		...plan.drm
			.filter(({ muxingKey }) => keys.has(muxingKey))
			.map(({ destination }) => destination),
	];
}

function recordedOutputFiles(plan: EncodingPlan) {
	return [
		...staticMuxingOutputFiles(plan),
		...staticManifestOutputFiles(plan),
		...plan.sprites.flatMap(({ destination, vttName }) =>
			vttName ? [{ destination, filename: vttName }] : [],
		),
	];
}

function inputExtension(item: EncodingSupplement) {
	switch (item.kind) {
		case "SIDECAR":
		case "WEBVTT_SIDECAR":
			return ".vtt";
		case "SCC_CONVERSION":
		case "CEA_SCC":
			return ".scc";
		case "CEA_SRT":
			return ".srt";
		default:
			return;
	}
}

/** The Azure outputs a supplement can write, and the Azure files it can collide with. */
export function azureSupplementStorageKeys(plan: EncodingPlan): string[] {
	const destinations = (plan.supplements ?? []).flatMap((item) =>
		"destination" in item ? [item.destination.outputKey] : [],
	);
	if (!destinations.length) return [];
	const supplementKeys = new Set([
		...destinations,
		...(plan.deliveryMirrors ?? []).map(({ outputKey }) => outputKey),
	]);
	const azure = plan.outputs.filter(({ kind }) => kind === "AZURE");
	if (!azure.some(({ key }) => supplementKeys.has(key))) return [];
	const otherFileKeys = new Set(
		[
			...recordedOutputFiles(plan).map(({ destination }) => destination),
			...numberedMuxingDestinations(plan),
		].map(({ outputKey }) => outputKey),
	);
	return azure
		.filter(({ key }) => supplementKeys.has(key) || otherFileKeys.has(key))
		.map(({ key }) => key);
}

export function validateEncodingSupplements(
	plan: EncodingPlan,
	resolvedStorageKeys?: ReadonlyMap<string, string>,
): PlanIssue[] {
	if (!plan.supplements?.length) return [];
	const issues: PlanIssue[] = [];
	const videoCodecs = new Set(["H264", "H265", "VP9", "AV1"]);
	const keys = new Set<string>();
	const singletons = new Set<string>();
	const renditions = new Map(
		plan.renditions.map((rendition) => [rendition.key, rendition]),
	);
	const inputs = new Set(plan.inputs.map((input) => input.key));
	const outputs = new Map(
		plan.outputs.map((output) => [output.key, output.kind]),
	);
	const firstEncoding = plan.encodings?.[0]?.key;
	const encodings = new Set(
		plan.encodings?.map((encoding) => encoding.key) ?? [],
	);
	const declaredFiles = recordedOutputFiles(plan);
	const fileKeys = (file: Parameters<typeof outputFileKeys>[1]) => [
		...outputFileKeys(plan, file, resolvedStorageKeys),
	];
	const segmentKeys = (
		destination: Parameters<typeof outputFileKeys>[1]["destination"],
	) => fileKeys({ destination, filename: firstSidecarFragment });
	const written = new Set(declaredFiles.flatMap(fileKeys));
	const numberedFiles = new Set(
		declaredFiles.flatMap((file) =>
			sidecarFragment.test(file.filename) ? segmentKeys(file.destination) : [],
		),
	);
	const segmented = new Set(
		numberedMuxingDestinations(plan).flatMap(segmentKeys),
	);
	const copiedInput = plan.renditions.find(
		(rendition) => rendition.codec === "AUDIO_PASSTHROUGH",
	)?.ingestKey;
	const capturedInput = plan.ingest.find(
		(stream) => stream.key === copiedInput,
	)?.inputKey;
	for (const [index, item] of plan.supplements.entries()) {
		const problem = (code: string, message: string, field?: string) => {
			issues.push({
				code: `PLAN_SUPPLEMENT_${code}`,
				level: "error",
				path: `supplements.${index}${field ? `.${field}` : ""}`,
				message,
			});
		};
		if (plan.qc?.only)
			problem(
				"QC_ONLY",
				"Supplementary output and provider QC require a normal VOD job",
			);
		if (keys.has(item.key))
			problem("KEY", "Supplement keys must be unique", "key");
		keys.add(item.key);

		const rendition =
			"renditionKey" in item ? renditions.get(item.renditionKey) : undefined;
		if (
			"renditionKey" in item &&
			(!rendition || !videoCodecs.has(rendition.codec))
		)
			problem("VIDEO", "Choose a video rendition", "renditionKey");
		if (
			"encodingKey" in item &&
			item.encodingKey !== undefined &&
			!encodings.has(item.encodingKey)
		)
			problem("ENCODING", "Choose a declared encoding", "encodingKey");

		if ("inputKey" in item) {
			if (!inputs.has(item.inputKey) || item.inputKey === capturedInput)
				problem(
					"INPUT",
					"Choose a plan input with a reusable file path",
					"inputKey",
				);
			const extension = inputExtension(item);
			if (extension && !item.inputPath.toLowerCase().endsWith(extension))
				problem(
					"INPUT_PATH",
					`The input path must end in ${extension}`,
					"inputPath",
				);
			if (!item.inputPath.split("/").at(-1))
				problem("INPUT_PATH", "The input path must name a file", "inputPath");
		}
		if (item.kind === "BURN_IN_DVBSUB") {
			const ingest = plan.ingest.find(
				(stream) => stream.key === item.ingestKey,
			);
			if (
				ingest?.selectionMode !== "SUBTITLE_RELATIVE" ||
				(ingest.encodingKey ?? firstEncoding) !==
					(rendition?.encodingKey ?? firstEncoding)
			)
				problem(
					"INGEST",
					"Choose a subtitle-relative ingest stream in the same encoding",
					"ingestKey",
				);
		}

		let singleton: string | undefined;
		if (item.kind === "PSNR") singleton = `${item.renditionKey}:psnr`;
		if (item.kind === "BURN_IN_ASSA" || item.kind === "BURN_IN_DVBSUB")
			singleton = `${item.renditionKey}:burn-in`;
		if (item.kind === "CEA_SCC" || item.kind === "CEA_SRT")
			singleton = `${item.renditionKey}:cea:${item.kind === "CEA_SRT" ? item.ccChannel : "CC1"}`;
		if (item.kind === "SCTE35_TRIGGER")
			singleton = `trigger:${item.encodingKey ?? firstEncoding ?? ""}:${item.base64EncodedMetadata}`;
		if (singleton) {
			if (singletons.has(singleton))
				problem("DUPLICATE", "This setting is already present on its target");
			singletons.add(singleton);
		}
		if (singleton?.endsWith(":burn-in") && rendition?.burnInSrt)
			problem("DUPLICATE", "The rendition already declares a burn-in subtitle");
		if ("destination" in item) {
			const kind = outputs.get(item.destination.outputKey);
			if (
				!kind ||
				kind === "AKAMAI_MSL" ||
				kind === "LIVE_MEDIA_INGEST" ||
				kind === "MOQ"
			)
				problem("DESTINATION", "Choose a file output", "destination");
			if (
				kind &&
				outputStorageKeys(plan, item.destination.outputKey, resolvedStorageKeys)
					.size !==
					1 + (plan.deliveryMirrors?.length ?? 0)
			)
				problem(
					"DESTINATION_MIRROR",
					"Choose distinct storage destinations for the supplement and its mirrors",
					"destination",
				);
			const writesSegments =
				item.kind === "WEBVTT_SIDECAR" && item.segmentation !== undefined;
			const filename =
				"filename" in item ? item.filename : item.inputPath.split("/").at(-1);
			const files =
				!writesSegments && filename
					? fileKeys({ destination: item.destination, filename })
					: [];
			const numbered = Boolean(filename && sidecarFragment.test(filename));
			const directoryKeys =
				writesSegments || numbered ? segmentKeys(item.destination) : [];
			const sameFile = files.some((file) => written.has(file));
			const sameSequence = directoryKeys.some(
				(key) =>
					segmented.has(key) || (writesSegments && numberedFiles.has(key)),
			);
			if (sameFile || sameSequence) {
				problem(
					"OUTPUT_COLLISION",
					sameFile
						? "This file is already written by this plan. Choose a different name or directory."
						: "This WebVTT segment sequence overlaps an output from this plan. Choose a different directory.",
					"destination",
				);
			}
			for (const file of files) written.add(file);
			for (const key of directoryKeys)
				(writesSegments ? segmented : numberedFiles).add(key);
		}
	}
	return issues;
}
