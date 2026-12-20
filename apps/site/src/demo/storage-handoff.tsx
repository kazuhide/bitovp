import { encodingPlanSchema, mapDestinationPaths } from "@bitovp/core";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/context";
import Link from "../shims/link";
import {
	DEMO_BUCKET,
	DEMO_GENERIC_S3_ID,
	DEMO_STORAGE_ID,
	demoVodPlan,
} from "./fixtures";
import { csvDocument, sampleCsv } from "./intake-samples";
import type { DemoRuntime } from "./runtime";
import { DEMO_TEMPLATE_ID } from "./settings-routes";
import { installDemoTransport } from "./transport";
import {
	additionalStorageIds,
	availableDemoStorage,
	DEMO_VOD_SAMPLES,
} from "./vod-input-samples";

export { csvDocument };

// A short closed set of IDs keeps arbitrary storage paths and credentials out
// of URLs, including when a visitor edits the hash by hand.
const sources = [
	{ credentialId: DEMO_STORAGE_ID, alias: "s3" },
	{ credentialId: DEMO_GENERIC_S3_ID, alias: "generic" },
	...additionalStorageIds.map((credentialId, index) => ({
		credentialId,
		alias: `generic-${index + 1}`,
	})),
].flatMap(({ credentialId, alias }) =>
	DEMO_VOD_SAMPLES.filter((sample) => sample.kind === "VIDEO").map(
		(sample) => ({
			id: `${sample.scene}-${alias}`,
			credentialId,
			objectKey: sample.key,
		}),
	),
);

export function videoSample(key: string) {
	return sources.some((source) => source.objectKey === key);
}

export function DemoVodLink({
	input,
}: {
	input?: { credentialId: string; bucket: string; objectKey: string };
}) {
	const { locale } = useT();
	const source =
		input?.bucket === DEMO_BUCKET &&
		sources.find(
			(s) =>
				s.credentialId === input.credentialId &&
				s.objectKey === input.objectKey,
		);
	if (
		!source ||
		!availableDemoStorage(installDemoTransport(), source.credentialId)
	)
		return null;
	return (
		<Link
			href={`/vod/new?demoSource=${source.id}`}
			className="inline-flex rounded border border-emerald-600 px-3 py-2 font-medium text-emerald-300 text-sm hover:bg-emerald-900/30"
		>
			{locale === "ja"
				? "選んだ素材で VOD を作成"
				: "Create VOD from this input"}
		</Link>
	);
}

export function selectedSource(id: string | null, runtime: DemoRuntime) {
	const source = sources.find((s) => s.id === id);
	if (!source || !availableDemoStorage(runtime, source.credentialId)) return;
	const plan = encodingPlanSchema.parse(
		mapDestinationPaths(demoVodPlan(), (path) =>
			path.replace("encodings/big-buck-bunny/", `encodings/${source.id}/`),
		),
	);
	const name = source.objectKey.slice("samples/".length);
	return {
		id: source.id,
		plan: encodingPlanSchema.parse({
			...plan,
			name,
			inputs: plan.inputs.map((input) => ({
				...input,
				name,
				credentialId: source.credentialId,
				kind: source.credentialId === DEMO_STORAGE_ID ? "S3" : "GENERIC_S3",
			})),
			ingest: plan.ingest.map((stream) => ({
				...stream,
				inputPath: source.objectKey,
			})),
		}),
	};
}

export function DemoOrders({
	onLoad,
	invalid,
}: {
	onLoad: (format: "CSV" | "JSON", text: string, templateId: string) => void;
	invalid: boolean;
}) {
	const ja = useT().locale === "ja";
	return (
		<div className="space-y-2">
			<p className="text-sm text-zinc-300">
				{ja
					? "サンプル動画を使って作業指示を 5 件まで試せます。実際の業務データや認証情報は入力しないでください。"
					: "Try up to five orders using sample videos. Keep private data and credentials out of this demo."}
			</p>
			<div className="flex flex-wrap gap-2">
				{(["JSON", "CSV"] as const).map((format) => (
					<Button
						key={format}
						type="button"
						variant="secondary"
						onClick={() =>
							onLoad(
								format,
								format === "CSV" ? sampleCsv : (csvDocument(sampleCsv) ?? ""),
								DEMO_TEMPLATE_ID,
							)
						}
					>
						{ja ? `${format} の例を使う` : `Load sample ${format}`}
					</Button>
				))}
			</div>
			{invalid && (
				<p role="alert" className="text-sm text-amber-300">
					{ja
						? "CSV の見出し（id、source は必須）、列数、引用符を確認してください。"
						: "Check CSV headers (id and source are required), column counts and quotes."}
				</p>
			)}
		</div>
	);
}
