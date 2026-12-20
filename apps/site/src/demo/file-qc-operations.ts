import {
	fileQcDirectionSchema,
	qcProfileRulesSchema,
	remediationRecipeSchema,
	standardFileQcProfileSchema,
	standardFileQcStageChecks,
	supportsFileQcRemediationOutputProfile,
} from "@bitovp/core";
import { localGpuAllowsRemediation } from "@bitovp/core/local-gpu";
import { z } from "zod";
import type { FileQcProfileItem } from "@/app/qc/files/file-qc-shared";
import {
	audioLevels,
	correctedSample,
	demoFileQcSamples,
	fileQcListItem,
	type Sample,
} from "./file-qc-fixtures";
import { DEMO_STORAGE_ID } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";
import { demoSample } from "./vod-input-samples";

const limit = 20;
const scanSchema = z.strictObject({
	credentialId: z.uuid(),
	bucket: z.string(),
	objectKey: z.string(),
	direction: fileQcDirectionSchema.default("INTAKE"),
	standardProfile: standardFileQcProfileSchema.optional(),
	qcProfileId: z.uuid().optional(),
	requestKey: z.uuid().optional(),
	referenceQcJobId: z.uuid().optional(),
	checkVersionOnly: z.literal(true).optional(),
	expectedVersionDigest: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	mode: z.literal("FULL").optional(),
});
const repairSchema = z.strictObject({
	recipe: remediationRecipeSchema,
	requestId: z.uuid().optional(),
});

type Repair = z.infer<typeof repairSchema> & {
	id: string;
	sourceId: string;
	createdAt: number;
	canceledAt?: number;
	output: Sample;
};

function measurements(sample: Sample) {
	const { frameRate } = sample;
	const { integratedCentiLufs, truePeakCentiDbTp } = audioLevels(sample);
	return {
		dimensions: `${sample.width ?? (sample.height * 16) / 9} × ${sample.height}`,
		fps: frameRate
			? String(Number((frameRate.num / frameRate.den).toFixed(3)))
			: "24",
		codec: sample.codec ?? "H.264",
		timecode: sample.timecode ?? "00:00:00:00",
		audio: sample.audioPassthrough ? "AAC · passthrough" : "AAC",
		loudness: (integratedCentiLufs / 100).toFixed(2),
		peak: (truePeakCentiDbTp / 100).toFixed(2),
	};
}
export type FileQcComparison = {
	recipe: Repair["recipe"]["kind"];
	before: ReturnType<typeof measurements>;
	after: ReturnType<typeof measurements>;
};

export function createFileOperations({ json, now, runtime }: DemoRouteOptions) {
	const profiles = runtime.read<FileQcProfileItem[]>("qcProfiles", []);
	const samples = runtime.read<Sample[]>("qcFiles", demoFileQcSamples(now()));
	const repairs = runtime.read<Repair[]>("qcRepairs", []);
	const error = (status: number, error: string) => json({ error }, status);
	const stage = (sample: Sample) => runtime.stage(sample.createdAt);
	const listItem = (sample: Sample, summary = false) =>
		fileQcListItem(sample, summary, stage(sample));

	function save() {
		runtime.write("qcProfiles", profiles);
		runtime.write("qcFiles", samples);
		runtime.write("qcRepairs", repairs);
		runtime.notify("qc");
	}
	// A verification report first becomes visible after the correction finishes.
	// It keeps the same identity across polling, route changes and reloads.
	function reports() {
		return [
			...samples,
			...repairs
				.filter((r) => r.canceledAt === undefined && stage(r.output) === 2)
				.map((r) => r.output),
		].sort((a, b) => b.createdAt - a.createdAt);
	}
	function start(body: unknown) {
		const parsed = scanSchema.safeParse(body);
		if (!parsed.success) return error(400, "Invalid scan settings.");
		const { requestKey, checkVersionOnly, expectedVersionDigest, ...input } =
			parsed.data;
		const target = demoSample(input);
		if (target?.kind !== "VIDEO") return error(422, "Select a sample video.");
		const digest = (target.scene === "harbor" ? "a" : "b").repeat(64);
		if (checkVersionOnly)
			return json({ version: `demo-${target.scene}-v1`, digest });
		const intent = JSON.stringify(input);
		const previous =
			requestKey && samples.find((s) => s.requestKey === requestKey);
		if (previous)
			return previous.intent === intent
				? json(listItem(previous))
				: error(409, "Changed scan request.");
		if (expectedVersionDigest && expectedVersionDigest !== digest)
			return error(409, "The sample version has changed.");
		if (samples.length >= limit)
			return error(409, "Reset the demo to scan more files.");
		const { direction, referenceQcJobId, standardProfile, qcProfileId } = input;
		const profile = profiles.find(
			(p) => p.id === qcProfileId && p.direction === direction,
		);
		if (qcProfileId && (!profile || standardProfile))
			return error(400, "Choose a matching profile.");
		const rules = qcProfileRulesSchema.parse(
			profile?.rules ?? {
				formatVersion: 1,
				standardProfile: standardProfile ?? "STANDARD_FULL_GUARD",
			},
		);
		if (referenceQcJobId) {
			const ref = samples.find((s) => s.id === referenceQcJobId);
			if (
				!ref ||
				direction !== "OUTPUT" ||
				listItem(ref).direction !== "INTAKE" ||
				listItem(ref).status !== "FINISHED"
			)
				return error(409, "Choose a finished intake check.");
		}
		const warning = demoFileQcSamples(now())[1];
		if (!warning) throw new Error("Missing demo signal.");
		const check = standardFileQcStageChecks(rules.standardProfile, direction);
		const peakRule = rules.rules.find((rule) => rule.id === "AUDIO_TRUE_PEAK");
		const findings =
			check.loudness === "OFF" || peakRule?.enabled === false
				? []
				: warning.findings.map((f) => ({
						...f,
						id: crypto.randomUUID(),
						severity: peakRule?.severity ?? f.severity,
					}));
		const sample: Sample = {
			...warning,
			id: crypto.randomUUID(),
			name: target.scene,
			size: target.size,
			durationMs: target.durationMs,
			objectKey: input.objectKey,
			credentialId: input.credentialId,
			createdAt: now(),
			rules,
			findings,
			peak: -70,
			centiLufs: -1900,
			direction,
			referenceQcJobId,
			requestKey,
			intent,
		};
		samples.unshift(sample);
		save();
		return json(listItem(sample), 201);
	}

	function historyItem(repair: Repair) {
		const { id, createdAt, canceledAt, output } = repair;
		const finished = canceledAt === undefined && stage(output) === 2;
		const result = finished ? listItem(output) : null;
		const status =
			canceledAt !== undefined
				? "CANCELED"
				: !result
					? stage(output) === 0
						? "PENDING"
						: "RUNNING"
					: result.verdict === "PASS"
						? "FINISHED"
						: "ERROR";
		return {
			id,
			status,
			dstKey: output.objectKey,
			outputQcJobId: result?.id ?? null,
			createdAt: new Date(createdAt).toISOString(),
			finishedAt:
				canceledAt !== undefined
					? new Date(canceledAt).toISOString()
					: (result?.finishedAt ?? null),
			error: status === "ERROR" ? "REMEDIATION_VALIDATION_FAILED" : null,
			verification: result
				? {
						verdict: result.verdict,
						findings: output.findings.length,
						loudness: [
							{ stream: 1, centiLufs: audioLevels(output).integratedCentiLufs },
						],
					}
				: undefined,
		};
	}

	function history(source: Sample) {
		const records = repairs.filter((r) => r.sourceId === source.id);
		const jobs = records.map(historyItem);
		const latest = records.find(
			(r) => r.canceledAt === undefined && stage(r.output) === 2,
		);
		const comparison: FileQcComparison | undefined = latest
			? {
					recipe: latest.recipe.kind,
					before: measurements(source),
					after: measurements(latest.output),
				}
			: undefined;
		return json({ jobs, comparison });
	}
	function repair(source: Sample, body: unknown) {
		const parsed = repairSchema.safeParse(body);
		if (!parsed.success) return error(400, "Invalid recipe.");
		const { recipe, requestId } = parsed.data;
		if (!localGpuAllowsRemediation(recipe.kind, runtime.gpu()))
			return json(
				{ code: "LOCAL_GPU_DISABLED", error: "Local GPU disabled." },
				409,
			);
		if (source.credentialId && source.credentialId !== DEMO_STORAGE_ID)
			return error(409, "Use the demo S3 bucket.");
		if (
			listItem(source).status !== "FINISHED" ||
			(source.rules &&
				!supportsFileQcRemediationOutputProfile(source.rules.standardProfile))
		)
			return error(409, "This report cannot be corrected.");
		if (
			(recipe.kind === "LOUDNESS_2PASS_NORMALIZE" &&
				(recipe.audioStreamIndex ?? 1) !== 1) ||
			(recipe.kind === "REMUX_AUDIO_PASSTHROUGH" &&
				recipe.audioStreamIndexes.some((i) => i !== 1))
		)
			return error(400, "Select audio stream 1.");
		const previous =
			requestId &&
			repairs.find(
				(r) => r.requestId === requestId && r.sourceId === source.id,
			);
		if (previous)
			return JSON.stringify(previous.recipe) === JSON.stringify(recipe)
				? json(historyItem(previous), 202)
				: error(409, "Changed remediation request.");
		if (repairs.length >= limit)
			return error(409, "Reset the demo to create more corrections.");
		const createdAt = now();
		const job = {
			...parsed.data,
			sourceId: source.id,
			id: crypto.randomUUID(),
			createdAt,
			output: correctedSample(source, recipe, crypto.randomUUID(), createdAt),
		};
		repairs.unshift(job);
		save();
		return json(historyItem(job), 202);
	}
	function cancel(sample: Sample, repairId?: string) {
		const task = repairId
			? repairs.find((r) => r.id === repairId && r.sourceId === sample.id)
			: sample;
		if (!task) return error(404, "Correction not found.");
		if (runtime.stage(task.createdAt) === 2 || task.canceledAt !== undefined)
			return error(409, "Job has ended.");
		task.canceledAt = now();
		save();
		return json({ id: task.id, status: "CANCELED" });
	}
	return {
		samples,
		profiles,
		reports,
		listItem,
		start,
		history,
		repair,
		cancel,
		save,
		stage,
		reset() {
			samples.splice(0, samples.length, ...demoFileQcSamples(now()));
			profiles.length = 0;
			repairs.length = 0;
		},
	};
}
