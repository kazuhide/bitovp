"use client";

import { Button } from "@/components/ui/button";
import { InfoHint } from "@/components/ui/info-hint";
import { useT } from "@/lib/i18n/context";
import type { FileQcDetail } from "../file-qc-shared";
import { burninCopy } from "./burnin-copy";
import { BurninPanel, BurninReview } from "./burnin-review";
import { fileProof, localTrack, matchReport } from "./pair-review-data";
import { FileControl, useLocalFile } from "./paired-local-video";
import { reviewMetadata } from "./review-clock";
import type { SubtitleTrack } from "./subtitle-track";

type Props = {
	job: FileQcDetail;
	org: string;
	subtitles: SubtitleTrack | null;
	cursor: number;
	seek: (at: number) => void;
};
type Proof = NonNullable<ReturnType<typeof fileProof>>;
type Clock = NonNullable<ReturnType<typeof localTrack>>;
function LocalScan({
	proof,
	track,
	job,
	subtitles,
	cursor,
	seek,
}: Props & { proof: Proof; track: Clock }) {
	const { locale } = useT(),
		m = burninCopy[locale];
	const field = useLocalFile(proof);
	const url = field.selection?.url;
	const timed = track.index !== null;
	return (
		<>
			<div className="flex flex-wrap items-center gap-3">
				<FileControl label={m.file} field={field} />
				<InfoHint labelFor={m.file} text={m.fileHelp} />
				{field.selection ? (
					<Button size="sm" variant="secondary" onClick={field.clear}>
						{m.reset}
					</Button>
				) : null}
			</div>
			{url ? (
				<BurninReview
					scope={{
						endMs: track.endMs,
						timed,
						videos: [
							{
								url,
								sha256: proof.sha256,
								side: job.direction === "INTAKE" ? "input" : "output",
							},
						],
					}}
					subtitles={subtitles}
					current={() => cursor}
					seek={
						timed
							? (at) => {
									seek(at);
									return true;
								}
							: undefined
					}
				/>
			) : null}
		</>
	);
}

export function BurninLocal(props: Props) {
	const { job, org } = props;
	if (!matchReport(job, org, job.id, job.direction)) return null;
	const proof = fileProof(job);
	const track = localTrack(job, reviewMetadata(job).durationMs);
	if (!proof || !track) return null;
	return (
		<BurninPanel>
			<LocalScan
				key={JSON.stringify([org, job.id, proof, track])}
				{...props}
				proof={proof}
				track={track}
			/>
		</BurninPanel>
	);
}
