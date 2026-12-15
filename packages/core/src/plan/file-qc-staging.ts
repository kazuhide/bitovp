import { z } from "zod";
import { type CompiledOperation, compilePlan } from "./compiler";
import { muxingStreamKeys } from "./muxing-streams";
import { outputFilePath } from "./output-files";
import { planHasPerTitle } from "./per-title-results";
import {
	type EncodingPlan,
	encodingPlanSchema,
	historicalEncodingPlanSchema,
} from "./schema";
import {
	type PlanValidationOptions,
	planHasErrors,
	validatePlan,
} from "./validate";

const stagingOutputKey = "file-qc-staging";
const bucketName = z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u);
const stagingTargetSchema = z.strictObject({
	credentialId: z.uuid(),
	bucket: bucketName,
	objectKey: z
		.string()
		.refine((key) => isCanonicalKey(key) && /\.mp4$/iu.test(key)),
});

export type FileQcStagingTarget = z.infer<typeof stagingTargetSchema>;

const videoCodecs = new Set(["H264", "H265", "AV1"]);
const audioCodecs = new Set(["AAC", "HE_AAC_V1", "HE_AAC_V2"]);
const operationKinds = new Set<CompiledOperation["kind"]>([
	"CREATE_INPUT_S3",
	"CREATE_OUTPUT_S3",
	"CREATE_ENCODING",
	"CREATE_INGEST_INPUT_STREAM",
	"CREATE_CODEC_H264",
	"CREATE_CODEC_H265",
	"CREATE_CODEC_AV1",
	"CREATE_CODEC_AAC",
	"CREATE_CODEC_HE_AAC_V1",
	"CREATE_CODEC_HE_AAC_V2",
	"CREATE_STREAM",
	"CREATE_MUXING_MP4",
	"START_ENCODING",
	"AWAIT_ENCODING",
]);

function isCanonicalKey(key: string): boolean {
	return (
		key.length <= 1_024 &&
		key
			.split("/")
			.every(
				(part) =>
					/^[a-zA-Z0-9._-]+$/u.test(part) && part !== "." && part !== "..",
			)
	);
}

/**
 * Compile the isolated encode portion of a File QC publication workflow.
 * The caller supplies a server-authorized target with a new, private object
 * key. This function neither grants publication nor verifies storage ownership.
 * Keep the original plan for the delivery commitment and retain these
 * operations as the worker's execution definition.
 */
export function compileFileQcStagingOperations(
	requestedPlan: unknown,
	stagingTarget: FileQcStagingTarget,
	validationOptions?: PlanValidationOptions,
): CompiledOperation[] {
	return compileStaging(
		encodingPlanSchema.parse(requestedPlan),
		stagingTarget,
		validationOptions,
	);
}

/** Reconstruct an admitted job's expected journal for exact comparison only.
 * New staging requests must use compileFileQcStagingOperations. */
export function expectedFileQcStagingOperations(
	storedPlan: unknown,
	stagingTarget: FileQcStagingTarget,
	validationOptions?: PlanValidationOptions,
): CompiledOperation[] {
	return compileStaging(
		historicalEncodingPlanSchema.parse(storedPlan),
		stagingTarget,
		validationOptions,
	);
}

function compileStaging(
	plan: EncodingPlan,
	stagingTarget: FileQcStagingTarget,
	validationOptions?: PlanValidationOptions,
): CompiledOperation[] {
	const staging = stagingTargetSchema.parse(stagingTarget);
	const [input] = plan.inputs;
	const [output] = plan.outputs;
	const [muxing] = plan.muxings;
	if (
		plan.inputs.length !== 1 ||
		input?.kind !== "S3" ||
		plan.outputs.length !== 1 ||
		output?.kind !== "S3" ||
		plan.muxings.length !== 1 ||
		muxing?.kind !== "MP4" ||
		!muxing.destination ||
		muxing.destination.outputKey !== output.key ||
		muxing.destination.acl === "PUBLIC_READ" ||
		muxing.fragmentDuration !== undefined ||
		muxing.minimumFragmentDuration !== undefined ||
		muxing.manifestType !== undefined ||
		muxing.streamConditionsMode !== undefined ||
		(plan.encodings?.length ?? 0) > 1 ||
		plan.generation.timing !== "POST_ENCODING" ||
		planHasPerTitle(plan) ||
		plan.perTitle ||
		plan.internal ||
		plan.intakeQc ||
		plan.inputTimelinePreparation ||
		plan.aiSceneAnalysis ||
		plan.kantar ||
		plan.qc?.only ||
		plan.qc?.gate ||
		plan.qc?.vmaf ||
		plan.qc?.banding ||
		plan.qc?.psnr ||
		[
			plan.deliveryMirrors,
			plan.supplements,
			plan.drm,
			plan.manifests,
			plan.thumbnails,
			plan.sprites,
			plan.keyframes,
			plan.filters,
			plan.fileStreams,
			plan.captionStreams,
			plan.hdr10PlusStreams,
			plan.dolbyStreams,
			plan.trimmingStreams,
			plan.concatenationStreams,
			plan.audioMixStreams,
		].some((items) => items?.length)
	) {
		throw new Error("File QC staging requires one private progressive S3 MP4");
	}

	const sourceKey = plan.ingest[0]?.inputPath.replace(/^\//u, "");
	const deliveryKey = outputFilePath(muxing.destination.path, muxing.filename);
	const normalizedDeliveryFolder = muxing.destination.path.replace(
		/^\/|\/$/gu,
		"",
	);
	if (
		!sourceKey ||
		!isCanonicalKey(sourceKey) ||
		!bucketName.safeParse(input.bucket).success ||
		!bucketName.safeParse(output.bucket).success ||
		muxing.destination.path.includes("//") ||
		(normalizedDeliveryFolder && !isCanonicalKey(normalizedDeliveryFolder)) ||
		muxing.filename.includes("/") ||
		!isCanonicalKey(deliveryKey) ||
		!/\.mp4$/iu.test(deliveryKey) ||
		plan.ingest.some(
			(ingest) =>
				ingest.inputKey !== input.key ||
				ingest.inputPath.replace(/^\//u, "") !== sourceKey,
		)
	) {
		throw new Error(
			"File QC staging requires unambiguous source and delivery object keys",
		);
	}
	if (
		(staging.bucket === input.bucket && staging.objectKey === sourceKey) ||
		(staging.bucket === output.bucket && staging.objectKey === deliveryKey) ||
		staging.credentialId.toLowerCase() === output.credentialId.toLowerCase()
	) {
		throw new Error("File QC staging requires an independent destination");
	}

	const streamKeys = new Set(muxingStreamKeys(muxing));
	const inputKeys = new Set(plan.renditions.map(({ ingestKey }) => ingestKey));
	if (
		streamKeys.size !== plan.renditions.length ||
		inputKeys.size !== plan.ingest.length ||
		plan.renditions.some(
			(rendition) =>
				!streamKeys.has(rendition.key) ||
				rendition.conditions ||
				rendition.burnInSrt ||
				rendition.nexguard ||
				!(rendition.key === muxing.streamKey ? videoCodecs : audioCodecs).has(
					rendition.codec,
				),
		) ||
		planHasErrors(validatePlan(plan, validationOptions))
	) {
		throw new Error(
			"File QC staging requires fixed video and audio tracks from one S3 object",
		);
	}

	const separator = staging.objectKey.lastIndexOf("/");
	const outputPath = staging.objectKey.slice(0, separator + 1);
	const filename = staging.objectKey.slice(separator + 1);
	const ops = compilePlan({
		...plan,
		outputs: [
			{
				key: stagingOutputKey,
				kind: "S3",
				credentialId: staging.credentialId,
				bucket: staging.bucket,
				name: "File QC staging",
			},
		],
		muxings: [
			{
				...muxing,
				filename,
				destination: {
					outputKey: stagingOutputKey,
					path: outputPath,
					acl: "PRIVATE",
				},
			},
		],
	});
	const outputStep = `output:${stagingOutputKey}`;
	const seen = new Set<string>();
	let outputs = 0;
	let muxings = 0;
	for (const op of ops) {
		const references = Object.values(op.refs).flat();
		if (
			!operationKinds.has(op.kind) ||
			op.phase ||
			seen.has(op.step) ||
			references.some((step) => !seen.has(step)) ||
			(op.kind !== "CREATE_MUXING_MP4" && references.includes(outputStep))
		) {
			throw new Error("Unexpected operation in File QC staging plan");
		}
		seen.add(op.step);
		if (op.kind === "CREATE_OUTPUT_S3") {
			outputs++;
			if (
				op.step !== outputStep ||
				op.payload.bucketName !== staging.bucket ||
				op.payload.credentialId !== staging.credentialId
			)
				throw new Error("Unexpected output in File QC staging plan");
		}
		if (op.kind === "CREATE_MUXING_MP4") {
			muxings++;
			if (
				op.refs.outputId !== outputStep ||
				op.refs.mirrorOutputIds !== undefined ||
				op.payload.outputPath !== outputPath ||
				op.payload.filename !== filename ||
				op.payload.acl !== "PRIVATE"
			) {
				throw new Error("Unexpected MP4 destination in File QC staging plan");
			}
		}
	}
	if (outputs !== 1 || muxings !== 1 || ops.at(-1)?.kind !== "AWAIT_ENCODING")
		throw new Error("Incomplete File QC staging plan");
	return ops;
}
