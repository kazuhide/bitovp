import { useMemo } from "react";
import { channelLimits, db } from "./channel-data";

// This band is an Integrated reference, never a pass/fail threshold
// for the momentary and short-term traces drawn over it.
export function IntegratedBand({
	profile,
	low,
	high,
	legend,
}: {
	profile: unknown;
	low: number;
	high: number;
	legend?: boolean;
}) {
	const limits = useMemo(() => channelLimits(profile), [profile]);
	if (limits?.target == null || limits.tolerance == null || high <= low)
		return null;
	const { target, tolerance } = limits;
	const upper = Math.min(target + tolerance, high),
		lower = Math.max(target - tolerance, low);
	if (lower > upper) return null;
	if (legend)
		return (
			<span className="inline-flex items-center gap-1.5 text-violet-200">
				<i
					className="h-2 w-4 border-violet-300/80 border-y bg-violet-400/25"
					aria-hidden
				/>
				Integrated {db(target)} ± {tolerance / 100} LUFS
			</span>
		);
	return (
		<span
			aria-hidden
			className="pointer-events-none absolute inset-x-0 min-h-px border-violet-300/70 border-y bg-violet-400/15"
			style={{
				top: `${(100 * (high - upper)) / (high - low)}%`,
				bottom: `${(100 * (lower - low)) / (high - low)}%`,
			}}
		/>
	);
}
