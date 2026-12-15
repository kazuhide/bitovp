import "server-only";
import { z } from "zod";
import {
	observationsSchema,
	resultSchema,
	ruleSchema,
} from "@/lib/file-qc-assessment";
import { readAisaTranslationEngineConfig } from "./aisa-live-translations-engine";
import { readBoundedBody } from "./request-body";

const scene = z.object({ sceneEvidence: observationsSchema });
const inputs = z.object({
	rule: ruleSchema,
	durationMs: z.int().positive(),
	observations: observationsSchema.nullable(),
	overlaps: z.array(ruleSchema).max(10),
	intake: z.boolean(),
	edge: z.boolean(),
});
type Signals = z.infer<typeof inputs>;
export function readObservations(raw: unknown) {
	return scene.safeParse(raw).data?.sceneEvidence ?? null;
}

/** Only bounded QC measurements reach the configured local inference service.
 * No filenames, notes, prior opinions, diagnostics, identifiers or media are in
 * the prompt. A model response is never used by the gate or persisted as intent. */
export async function localSceneAdvice(
	input: Signals,
	organizationId: string,
	signal: AbortSignal,
	send: typeof fetch = fetch,
) {
	try {
		const config = readAisaTranslationEngineConfig();
		if (!config || signal.aborted) return null;
		const data = inputs.parse(input);
		const response = await send(`${config.baseUrl}/chat/completions`, {
			method: "POST",
			signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
			redirect: "error",
			cache: "no-store",
			headers: {
				"Content-Type": "application/json",
				"x-bitovp-organization-id": organizationId,
				...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
			},
			body: JSON.stringify({
				model: config.model,
				temperature: 0,
				stream: false,
				max_tokens: 160,
				response_format: { type: "json_object" },
				messages: [
					{
						role: "system",
						content:
							'Act as a film QC reviewer. Look only at the supplied measurements. Classify the edit as TRANSITION if continuous presentation timestamps, fade context and audio support a deliberate transition, RISK for potential signal dropout, or UNSURE with limited evidence. Missing measurements are unknown. Choose the review focus PICTURE, SOUND or BOTH. Return only JSON {"opinion":"UNSURE","focus":"BOTH"} with values from those enums. Never approve media.',
					},
					{ role: "user", content: JSON.stringify(data) },
				],
			}),
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			return null;
		}
		const dataBytes = await readBoundedBody(response, 16 * 1024);
		if (!dataBytes || signal.aborted) return null;
		const responseData = z
			.object({
				model: z.literal(config.model),
				choices: z.tuple([
					z.object({
						finish_reason: z.literal("stop"),
						message: z.object({ content: z.string().max(512) }),
					}),
				]),
			})
			.parse(
				JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(dataBytes)),
			);
		const value = resultSchema.parse(
			JSON.parse(responseData.choices[0].message.content),
		);
		if (
			value.opinion === "TRANSITION" &&
			!(
				data.intake &&
				data.observations?.continuousPts &&
				data.observations.fadeOut &&
				data.observations.fadeIn &&
				data.observations.sound === "PRESENT" &&
				data.observations.overlapMs === 0 &&
				!data.overlaps.includes("AUDIO_SILENCE") &&
				!data.edge &&
				data.durationMs <= 5000 &&
				data.rule === "VIDEO_BLACK"
			)
		)
			return { opinion: "UNSURE" as const, focus: "BOTH" as const };
		return value;
	} catch {
		return null;
	}
}

type Prior = {
	qcJobId: string;
	reviewedAt: Date | null;
	reviewStatus: string;
	confirmedIntentional: boolean;
	qcJob: { finishedAt: Date | null };
};
export function previousDecisions(rows: Prior[]) {
	const history = {
		intentional: 0,
		mistaken: 0,
		other: 0,
		partial: rows.length > 20,
	};
	const seen = new Set<string>();
	for (const row of rows.slice(0, 20)) {
		if (
			!row.reviewedAt ||
			!row.qcJob.finishedAt ||
			row.reviewedAt < row.qcJob.finishedAt ||
			seen.has(row.qcJobId)
		)
			continue;
		seen.add(row.qcJobId);
		if (row.reviewStatus === "CONFIRMED" && row.confirmedIntentional)
			history.intentional++;
		else if (row.reviewStatus === "FALSE_POSITIVE") history.mistaken++;
		else history.other++;
	}
	return history;
}
