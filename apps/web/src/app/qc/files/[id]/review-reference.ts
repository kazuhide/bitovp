import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { apiFetch } from "@/lib/api";
import type { FileQcAudioReference } from "../file-qc-series";

export const reviewAudioKey = (
	organizationId: string | undefined,
	jobId: string,
) => ["file-qc-audio", organizationId, jobId] as const;

export type Reference = {
	organizationId: string;
	outputId: string;
	inputId: string;
	outputTrack: number;
};

function useIntake(reference?: Reference, ordinal?: number) {
	return useQuery({
		queryKey: [
			...reviewAudioKey(reference?.organizationId, reference?.outputId ?? ""),
			"reference",
			reference?.inputId,
			ordinal,
		],
		enabled: !!reference,
		retry: false,
		gcTime: 0,
		staleTime: Infinity,
		queryFn: async ({ signal }) => {
			if (!reference) throw new Error("No reference");
			const data = await apiFetch<FileQcAudioReference>(
				`/api/file-qc/jobs/${reference.outputId}?series=reference${ordinal === undefined ? "" : `&track=${ordinal}`}`,
				{ signal },
			);
			const { audio, tracks } = data;
			const expected =
				ordinal === undefined
					? tracks.length === 1
						? tracks[0]
						: undefined
					: tracks.find((t) => t.ordinal === ordinal);
			if (
				data.referenceQcJobId !== reference.inputId ||
				!tracks.length ||
				(ordinal !== undefined && !expected) ||
				(expected
					? !audio ||
						audio.track !== expected.ordinal ||
						audio.streamIndex !== expected.stream
					: audio !== null)
			)
				throw new Error("Input track mismatch");
			return data;
		},
	});
}

/** Track choice belongs to this exact pair. Keep the inventory available on
 * failed reads, so a reviewer can select another input without leaving QC. */
export function useReviewReference(reference?: Reference) {
	const [choice, choose] = useState<{ pair: string; ordinal?: number }>();
	const pair =
		reference &&
		JSON.stringify([
			reference.organizationId,
			reference.outputId,
			reference.inputId,
			reference.outputTrack,
		]);
	const active = !!pair && choice?.pair === pair;
	const menu = useIntake(active ? reference : undefined);
	const ordinal =
		active && menu.data?.tracks.some((t) => t.ordinal === choice?.ordinal)
			? choice?.ordinal
			: undefined;
	const selected = useIntake(
		ordinal !== undefined ? reference : undefined,
		ordinal,
	);
	const query = ordinal === undefined ? menu : selected;
	return {
		active,
		toggle: () => choose(active || !pair ? undefined : { pair }),
		choose: (ordinal: number) => {
			if (pair) choose({ pair, ordinal });
		},
		tracks: active ? menu.data?.tracks : undefined,
		ordinal,
		pending: active && query.isPending,
		error: active && query.isError,
		retry: () => void query.refetch(),
		audio: active && !query.isError ? query.data?.audio : undefined,
	};
}
