"use client";

import { EncodingErrorDefinitionsLink } from "@/components/encoding-error-definitions-link";
import { DetailPopover } from "@/components/ui/detail-popover";
import { type Translator, useT } from "@/lib/i18n/context";

// Older jobs have only a bounded, semicolon-joined string. A progress update
// or a filename containing digits is not evidence of an error code.
function describeFailure(error: string, t: Translator) {
	const task = /^await:\S+ ended (ERROR|TRANSFER_ERROR)(?:: |$)/.exec(error);
	const detail = error.slice(task?.[0].length ?? 0);
	const marker =
		task && /^Bitmovin error code (-1|0|[1-9]\d*)(?:; |$)/.exec(detail);
	const code =
		marker && Number.isSafeInteger(Number(marker[1]))
			? Number(marker[1])
			: undefined;
	const messages = detail.slice(marker?.[0].length ?? 0).split("; ");
	const upload = /Error uploading file '([^'\r\n]+)' to (\w+) storage\b/i.exec(
		detail,
	);
	const transfer = /Error transferring ([^;\r\n]+?) to your storage\b/i.exec(
		detail,
	);
	if (upload || transfer || task?.[1] === "TRANSFER_ERROR") {
		const file = (upload?.[1] ?? transfer?.[1])?.split(/[/\\]/).pop();
		return {
			code,
			title: file
				? t("jobDetail.uploadFailed", { file })
				: t("jobDetail.outputFailed"),
			hint: t(
				upload?.[2] === "GENERICS3"
					? "jobDetail.checkS3Output"
					: "jobDetail.checkOutput",
			),
		};
	}
	// Legacy snapshots can contain just one progress update. Require evidence
	// of a failure before promoting an untyped task message to the headline.
	const summary = messages.find((message) => {
		if (/^Encoding (?:has )?failed\.?$/i.test(message)) return false;
		if (/\b(in progress|finished|started)\.?$/i.test(message)) return false;
		return (
			!task ||
			/\b(error|failed|unable|cannot|could not|denied|invalid|not found|missing|unsupported|unavailable|timed out|refused|unreachable|corrupt|exceeded|insufficient)\b/i.test(
				message,
			)
		);
	});
	return {
		code,
		title:
			summary && summary !== "[withheld]" && summary.length <= 180
				? summary
				: t(task ? "jobDetail.encodingFailed" : "jobDetail.jobFailed"),
	};
}

export function JobError({
	error,
	bitmovinAccountId,
}: {
	error: string;
	bitmovinAccountId: string | null;
}) {
	const { t } = useT();
	const { title, hint, code } = describeFailure(error, t);
	return (
		<div className="mt-4 min-w-0 border-red-400 border-l-2 pl-3 text-sm">
			<div role="alert" className="wrap-anywhere">
				<p className="font-medium text-red-400">{title}</p>
				{hint ? <p className="mt-1 text-zinc-300">{hint}</p> : null}
			</div>
			<div className="flex flex-wrap items-center gap-x-4 text-xs text-zinc-400">
				{title !== error ? (
					<DetailPopover
						summary={t("jobs.technicalDetails")}
						label={t("jobs.providerFailureDetail")}
					>
						<p className="select-all whitespace-pre-wrap wrap-anywhere font-mono text-zinc-200">
							{error}
						</p>
					</DetailPopover>
				) : null}
				<EncodingErrorDefinitionsLink
					bitmovinAccountId={bitmovinAccountId}
					code={code}
				/>
			</div>
		</div>
	);
}
