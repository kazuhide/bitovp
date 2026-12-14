import { useEffect, useMemo, useState } from "react";
import type { ReadingPolicy } from "./review-measures";
import { applyReading, measureTrack } from "./subtitle-reading";
import type { SubtitleTrack } from "./subtitle-track";

type Cues = SubtitleTrack["cues"];
type ReadingResult = {
	source: Cues;
	measures: Awaited<ReturnType<typeof measureTrack>>;
};

export function useSubtitleReading(
	base: SubtitleTrack | null,
	scope: string | null,
) {
	const [choice, setChoice] = useState<{
		scope: string;
		policy: ReadingPolicy;
	}>();
	const [result, setResult] = useState<ReadingResult>();
	// Settings belong to this review. Only the measurements belong to a file.
	const policy = base && choice?.scope === scope ? choice.policy : null;
	const source = policy ? base?.cues : undefined;
	useEffect(() => {
		setChoice((current) => (current?.scope === scope ? current : undefined));
	}, [scope]);

	useEffect(() => {
		if (!source) {
			setResult(undefined);
			return;
		}
		const controller = new AbortController();
		void measureTrack(source, controller.signal)
			.catch(() => null)
			.then((measures) => {
				if (!controller.signal.aborted) setResult({ source, measures });
			});
		return () => controller.abort();
	}, [source]);

	const checked = useMemo(() => {
		if (!base || !policy || !result?.measures || result.source !== base.cues)
			return null;
		return applyReading(base, result.measures, policy);
	}, [base, policy, result]);
	const pending = !!source && result?.source !== source;
	const unavailable = !!source && !pending && !checked;
	return {
		track: checked ?? base,
		reading: {
			policy,
			pending,
			unavailable,
			choose: (policy: ReadingPolicy | null) =>
				setChoice(scope && base && policy ? { scope, policy } : undefined),
		},
	};
}
