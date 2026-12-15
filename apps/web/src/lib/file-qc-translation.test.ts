import fc from "fast-check";
import { expect, it } from "vitest";
import {
	qcTranslationBatches,
	readQcTranslations,
	translationBatch,
} from "./file-qc-translation";

it("preserves exact speech numbers, order and content across bounded batches", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 1, max: 500 }), {
				minLength: 1,
				maxLength: 100,
			}),
			(lengths) => {
				const src = lengths.map((len, i) => ({
					number: i + 1,
					text: "用".repeat(len),
				}));
				const batches = qcTranslationBatches(src, "ja");
				expect(batches.flatMap((b) => b.segments)).toEqual(src);
				for (const item of batches) {
					expect(item.segments.length).toBeLessThanOrEqual(16);
					expect(
						item.segments.reduce((a, b) => a + b.text.length, 0),
					).toBeLessThanOrEqual(1600);
					expect(translationBatch.safeParse(item).success).toBe(true);
					const translations = item.segments.map((s) => ({
						number: s.number,
						translation: "訳",
					}));
					expect(readQcTranslations({ translations }, item.segments)).toEqual(
						translations,
					);
					expect(() =>
						readQcTranslations(
							{ translations: translations.slice(1) },
							item.segments,
						),
					).toThrow();
					if (translations.length > 1)
						expect(() =>
							readQcTranslations(
								{ translations: translations.reverse() },
								item.segments,
							),
						).toThrow();
				}
			},
		),
		{ seed: 314159, numRuns: 120 },
	);
});
it("rejects unbound languages, malformed, duplicate, or incomplete evidence", () => {
	const line = { number: 1, text: "Hi" };
	expect(() => qcTranslationBatches([line, line], "ja")).toThrow();
	expect(() => qcTranslationBatches([line], "unknown")).toThrow();
	expect(() =>
		qcTranslationBatches([{ ...line, text: "\ud800" }], "ja"),
	).toThrow();
	expect(() =>
		readQcTranslations({ translations: [{ number: 1, translation: "" }] }, [
			line,
		]),
	).toThrow();
	expect(
		translationBatch.safeParse({
			targetLanguage: "zh",
			segments: [line],
			url: "https://example.org",
		}).success,
	).toBe(false);
});
