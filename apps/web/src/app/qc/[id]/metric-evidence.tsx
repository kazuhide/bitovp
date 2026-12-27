import type { LocalVmafExecution, VmafExecution } from "@bitovp/core";
import { useT } from "@/lib/i18n/context";
import type { PublicBandingExecution } from "@/lib/server/banding-public";
import type {
	RenditionRef,
	VmafJobDetail,
	VmafResultDetail,
} from "../vmaf-shared";
import { localSelectionReason } from "./local-execution-summary";

type VmafSample = {
	localExecution?: LocalVmafExecution;
	renditionRef: RenditionRef;
	frameCount: number;
	referenceHeight?: number;
	request?: VmafExecution | null;
};

/** The worker records only the first reference at job level. A single visible
 * series can still come from a partial report or a filtered comparison. */
export function vmafSample(
	result: VmafResultDetail,
	job?: Pick<
		VmafJobDetail,
		"execution" | "totalUnits" | "results" | "reference"
	>,
): VmafSample {
	const single =
		job?.totalUnits === 1 &&
		job.results.length === 1 &&
		job.results[0]?.id === result.id;
	const hdr = result.hdrMeasurement;
	return {
		localExecution: result.localExecution,
		request: job?.execution,
		frameCount: result.frameCount,
		referenceHeight:
			result.comparison?.reference?.height ??
			hdr?.reference.height ??
			result.referencePreparation?.height ??
			(single ? job.reference?.height : undefined),
		renditionRef: hdr ? { height: hdr.distorted.height } : result.renditionRef,
	};
}

type Props =
	| { metric: "VMAF"; results: VmafSample[] }
	| {
			metric: "CAMBI";
			results: { bandingExecution?: PublicBandingExecution }[];
	  };

const labels = {
	ja: {
		actual: "実行",
		score: "スコアの根拠",
		conditions: "比較条件",
		check: "GPU 算出・CPU 照合済み",
		reused: "検証済みスコアを再利用",
		cpuReference: "公式 CPU 参照値",
		single: "出力のみ・全フレーム",
		cloud: "クラウド指定",
		decoded: "デコード",
		frames: "フレーム",
		framesUnavailable: "フレーム数不明",
		notRecorded: "記録なし",
	},
	en: {
		actual: "Processing",
		score: "Score source",
		conditions: "Measurement conditions",
		check: "GPU score checked against CPU",
		reused: "Reused verified score",
		cpuReference: "Official CPU reference",
		single: "Output only · all frames",
		cloud: "Cloud requested",
		decoded: "Decode",
		frames: "frames",
		framesUnavailable: "Frame count unavailable",
		notRecorded: "Not recorded",
	},
};

function processor(backend: "cpu" | "cuda" | "vulkan") {
	return backend === "cuda"
		? "GPU · CUDA"
		: backend === "vulkan"
			? "GPU · Vulkan"
			: "CPU";
}

/** Separate recorded execution from requests and decision values. A mixed run
 * may fall back on just one pair. Never infer execution from AUTO. */
export function MetricEvidence(props: Props) {
	const { locale, t } = useT();
	const copy = labels[locale];
	const processors = new Set<string>();
	const sources = new Set<string>();
	const conditions = new Set<string>();
	const reasons = new Set<string>();
	if (props.metric === "VMAF") {
		for (const {
			localExecution: execution,
			renditionRef,
			referenceHeight,
			frameCount,
			request,
		} of props.results) {
			const selection = execution?.selection;
			const requested =
				request?.backend === "CLOUD"
					? copy.cloud
					: (request?.localMode ?? selection?.requested);
			const scoring = execution?.scoring;
			const actual = scoring ? processor(scoring.backend) : copy.notRecorded;
			const recorded = execution?.reusedVerifiedResult
				? `${copy.reused} (${actual})`
				: actual;
			processors.add(requested ? `${requested} → ${recorded}` : recorded);
			const reason = localSelectionReason(selection?.reason, t);
			if (reason) reasons.add(reason);
			sources.add(
				!scoring
					? copy.notRecorded
					: scoring.implementation === "bitovp-owned"
						? copy.check
						: scoring.implementation === "vmafx"
							? "VMAFx"
							: "CPU · libvmaf",
			);
			if (execution) {
				const { reference, distorted } = execution.decode;
				const decoded = [reference, distorted].map((d) =>
					d.backend === "cuda" ? "NVDEC" : "CPU",
				);
				conditions.add(
					`${copy.decoded} · ${[...new Set(decoded)].join(" / ")}`,
				);
			}
			const height =
				scoring && scoring.backend !== "cpu"
					? scoring.distortedOriginal.height
					: renditionRef.height;
			if (height && height > 0 && referenceHeight && referenceHeight > 0)
				conditions.add(`${height}p → ${referenceHeight}p`);
			// The detail API uses zero when the per-frame data is absent.
			conditions.add(
				Number.isSafeInteger(frameCount) && frameCount > 0
					? `${frameCount.toLocaleString(locale)} ${copy.frames}`
					: copy.framesUnavailable,
			);
		}
	} else {
		for (const { bandingExecution: execution } of props.results) {
			const actual = execution
				? processor(execution.backend)
				: copy.notRecorded;
			processors.add(
				execution?.selection
					? `${execution.selection.requested} → ${actual}`
					: actual,
			);
			sources.add(
				execution?.decisionSource === "CPU_REFERENCE"
					? copy.cpuReference
					: copy.notRecorded,
			);
			conditions.add(
				execution?.coverage.complete ? copy.single : copy.notRecorded,
			);
			if (execution?.inputTransfer)
				conditions.add(execution.inputTransfer === "HLG" ? "HLG → PQ" : "PQ");
			if (execution?.selection?.reason && execution.backend === "cpu")
				reasons.add(
					t(
						execution.selection.reason === "GPU_NOT_AVAILABLE"
							? "banding.autoNoGpu"
							: "banding.autoNoRuntime",
					),
				);
		}
	}
	if (!processors.size) return null;
	return (
		<div className="min-w-0 space-y-1 border-zinc-800 border-b pb-2 text-xs">
			<dl
				aria-label={`${props.metric} · ${copy.actual}`}
				className="grid gap-x-4 gap-y-2 sm:grid-cols-3"
			>
				{(
					[
						[copy.actual, processors],
						[copy.score, sources],
						[copy.conditions, conditions],
					] as const
				).map(([label, values]) => (
					<div key={label} className="min-w-0">
						<dt className="text-zinc-400">{label}</dt>
						<dd className="mt-0.5 break-words font-medium text-zinc-200 tabular-nums">
							{[...values].join(" / ")}
						</dd>
					</div>
				))}
			</dl>
			{[...reasons].map((reason) => (
				<p key={reason} className="break-words text-zinc-400">
					{reason}
				</p>
			))}
		</div>
	);
}
