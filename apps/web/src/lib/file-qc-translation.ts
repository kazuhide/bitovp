import { z } from "zod";

export const QC_TRANSLATION_WAIT_MEDIA =
	"application/vnd.bitovp.qc-translation+json";

export const qcTranslationLanguages = {
	ja: "Japanese",
	en: "English",
	ko: "Korean",
	zh: "Chinese",
	"zh-Hans": "Simplified Chinese",
	"zh-Hant": "Traditional Chinese",
	fr: "French",
	de: "German",
	es: "Spanish",
	it: "Italian",
	pt: "Portuguese",
	th: "Thai",
	vi: "Vietnamese",
	id: "Indonesian",
} as const;

const line = z
	.string()
	.trim()
	.min(1)
	.refine((text) => !/[\uD800-\uDFFF]/u.test(text) && !text.includes("\u0000"));
export const qcSegment = z.strictObject({
	number: z.int().min(1).max(10000),
	text: line.max(500),
});
const translation = z.strictObject({
	number: z.int().min(1).max(10000),
	translation: line.max(2000),
});
export const translationBatch = z
	.strictObject({
		targetLanguage: z.enum(
			Object.keys(
				qcTranslationLanguages,
			) as (keyof typeof qcTranslationLanguages)[],
		),
		segments: z.array(qcSegment).min(1).max(16),
	})
	.refine(
		({ segments }) =>
			segments.every((s, i) => s.number === (segments[0]?.number ?? 0) + i) &&
			segments.reduce((n, s) => n + s.text.length, 0) <= 1600,
	);

export type QcTranslationBatch = z.infer<typeof translationBatch>;

export function readQcTranslations(
	raw: unknown,
	segments: readonly { number: number }[],
) {
	const output = z
		.strictObject({ translations: z.array(translation).min(1).max(16) })
		.safeParse(raw);
	if (
		!output.success ||
		output.data.translations.length !== segments.length ||
		output.data.translations.some((t, i) => t.number !== segments[i]?.number)
	)
		throw new Error("Invalid subtitle translation coverage");
	return output.data.translations;
}

export function qcTranslationBatches(
	segments: readonly { number: number; text: string }[],
	targetLanguage: string,
): QcTranslationBatch[] {
	if (!segments.length || segments.length > 10000)
		throw new Error("Invalid transcript size");
	let current: z.infer<typeof qcSegment>[] = [];
	const result: QcTranslationBatch[] = [];
	let chars = 0;
	for (const [i, raw] of segments.entries()) {
		const s = qcSegment.parse({ number: raw.number, text: raw.text });
		if (s.number !== i + 1) throw new Error("Invalid segment order");
		if (current.length >= 16 || chars + s.text.length > 1600) {
			result.push(
				translationBatch.parse({ targetLanguage, segments: current }),
			);
			current = [];
			chars = 0;
		}
		current.push(s);
		chars += s.text.length;
	}
	result.push(translationBatch.parse({ targetLanguage, segments: current }));
	return result;
}
