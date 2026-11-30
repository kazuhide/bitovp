import type { EncodingPlan, PlanRendition } from "./schema";

export const TEXT_TIMECODE_FORMAT =
	/^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)([:;.])(\d{2})$/;

const maxRateComponent = 2_147_483_647;
const fractionalRates = [
	{ decimal: 23.976, numerator: 24_000 },
	{ decimal: 29.97, numerator: 30_000 },
	{ decimal: 47.952, numerator: 48_000 },
	{ decimal: 59.94, numerator: 60_000 },
] as const;

/** TextFilter accepts a string. Preserve the conventional NTSC ratios from numeric codec settings. */
function codecTimecodeRate(fps: number): string {
	const preset = fractionalRates.find(
		({ decimal, numerator }) => fps === decimal || fps === numerator / 1001,
	);
	return preset ? `${preset.numerator}/1001` : String(fps);
}

export function parseTextTimecodeRate(rate: string): number | undefined {
	const match = /^(\d+)(?:\.(\d+)|\/(\d+))?$/.exec(rate);
	if (!match || rate.length > 32) return undefined;
	const numerator = match[3] ? Number(match[1]) : Number(rate);
	const denominator = Number(match[3] ?? 1);
	if (
		denominator < 1 ||
		denominator > maxRateComponent ||
		(match[3] && numerator > maxRateComponent)
	)
		return undefined;
	const fps = numerator / denominator;
	return fps >= 1 && Math.round(fps) <= 100 ? fps : undefined;
}

export function textTimecodeFrameError(
	timecode: string,
	rate: string,
): string | undefined {
	const parts = TEXT_TIMECODE_FORMAT.exec(timecode);
	const fps = parseTextTimecodeRate(rate);
	if (!parts || fps === undefined) return undefined;
	const nominal = Math.round(fps);
	const frame = Number(parts[5]);
	if (frame >= nominal)
		return `Frame number must be below ${nominal} at ${rate} fps.`;
	if (parts[4] === ":") return undefined;

	const allowedDropFrame = [29.97, 30_000 / 1001, 30, 59.94, 60_000 / 1001, 60];
	if (!allowedDropFrame.includes(fps))
		return "Drop-frame timecode requires 29.97, 30, 59.94, or 60 fps.";
	if (
		Number(parts[2]) % 10 !== 0 &&
		Number(parts[3]) === 0 &&
		frame < (nominal / 30) * 2
	)
		return "This frame number is skipped at the start of a drop-frame minute.";
	return undefined;
}

/** Auto uses an explicitly configured codec rate when no attached filter can independently change cadence. */
export function attachedTextTimecodeRate(
	plan: EncodingPlan,
	rendition: PlanRendition,
): string | undefined {
	if (!("rate" in rendition) || typeof rendition.rate !== "number")
		return undefined;

	const rateChangingFilterKeys = new Set(
		plan.filters
			.filter((filter) => {
				switch (filter.kind) {
					case "CONFORM":
					case "INTERLACE":
						return true;
					case "DEINTERLACE":
						return filter.mode === "FIELD" || filter.mode === "FIELD_NOSPATIAL";
					case "ENHANCED_DEINTERLACE":
						return filter.mode === "FIELD";
					default:
						return false;
				}
			})
			.map((filter) => filter.key),
	);
	if (
		rendition.filters?.some((attachment) =>
			rateChangingFilterKeys.has(attachment.filterKey),
		)
	)
		return undefined;
	const rate = codecTimecodeRate(rendition.rate);
	return parseTextTimecodeRate(rate) === undefined ? undefined : rate;
}
