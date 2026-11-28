import { version as installedSdkVersion } from "@bitmovin/api-sdk/package.json";
import { NextResponse } from "next/server";
import current from "@/data/api-coverage/current.json";
import audit from "@/data/api-coverage/implementation-audit.json";
import providerRuns from "@/data/api-coverage/provider-runs.json";
import summary from "@/data/api-coverage/summary.json";
import {
	buildOperationLedger,
	filterCoverageOperations,
	formatOperationEntrypoint,
	operationEvidence,
} from "@/lib/api-coverage/operation-ledger";
import { buildProviderEvidence } from "@/lib/api-coverage/provider-evidence";

const operationLedger = buildOperationLedger(
	current,
	audit,
	installedSdkVersion,
);
const providerEvidence = buildProviderEvidence(current, providerRuns);

function csvRow(values: string[]) {
	return values
		.map((value) => {
			const safe = /^[\s]*[=+@-]/.test(value) ? `'${value}` : value;
			return `"${safe.replaceAll('"', '""')}"`;
		})
		.join(",");
}

function csvDownload(query: URLSearchParams) {
	const endpoints = filterCoverageOperations(
		current.endpoints,
		operationLedger,
		{
			family: query.get("family") ?? "",
			source: query.get("source") ?? "",
			reachability: query.get("reachability") ?? "",
			scope: query.get("scope") ?? "",
			q: query.get("q") ?? "",
			provider: query.get("provider") ?? "",
		},
		providerEvidence,
	);
	const csv = [
		csvRow([
			"Surveyed SDK",
			"Family",
			"SDK method",
			"HTTP method",
			"Path",
			"Source evidence",
			"Reachability",
			"SDK transport",
			"Provider",
			"Scope",
			"Workflow",
			"App route",
			"Route anchor",
			"SDK call file",
			"SDK call anchor",
			"Contract test file",
			"Contract test anchor",
			"Source locations",
			"Worker entry point",
			"Worker entry point anchor",
			"Provider run IDs",
			"Provider run dates (UTC)",
			"Tested BitOVP revisions",
			"Tested SDK versions",
			"Requested encoder versions",
			"Observed encoder versions",
			"Provider observations",
		]),
		...endpoints.map((row) => {
			const { reachability, contract, provider, proof } = operationEvidence(
				operationLedger,
				row.sdkMethod,
			);
			const entrypoint = proof?.entrypoint;
			const workerEntry = entrypoint && "file" in entrypoint;
			const entryLabel = entrypoint
				? formatOperationEntrypoint(entrypoint)
				: "";
			const runs = providerEvidence.operations[row.sdkMethod] ?? [];
			return csvRow([
				operationLedger.sdkVersion,
				row.family,
				row.sdkMethod,
				row.httpVerb,
				row.path,
				row.status,
				reachability,
				contract,
				provider,
				proof?.scope ?? "",
				proof?.scenario ?? "",
				workerEntry ? "" : entryLabel,
				workerEntry ? "" : (entrypoint?.anchor ?? ""),
				proof?.transport.file ?? "",
				proof?.transport.anchor ?? "",
				proof?.contractTest.file ?? "",
				proof?.contractTest.anchor ?? "",
				row.evidence.map(({ file, line }) => `${file}:${line}`).join(" | "),
				workerEntry ? entryLabel : "",
				workerEntry ? entrypoint.anchor : "",
				runs.map(({ run }) => run.id).join(" | "),
				runs.map(({ run }) => run.recordedOn).join(" | "),
				runs.map(({ run }) => run.bitovpRevision).join(" | "),
				runs.map(({ run }) => run.sdkVersion).join(" | "),
				runs.map(({ run }) => run.encoder?.requested ?? "").join(" | "),
				runs.map(({ run }) => run.encoder?.observed ?? "").join(" | "),
				runs
					.map(({ run, result }) => `${run.title.en}. ${result.en}`)
					.join(" | "),
			]);
		}),
	].join("\r\n");
	return new NextResponse(`${csv}\r\n`, {
		headers: {
			"content-type": "text/csv; charset=utf-8",
			"content-disposition": 'attachment; filename="encoding-api-coverage.csv"',
		},
	});
}

/** Read-only bundled evidence with the proxy's VIEWER read floor. */
export async function GET(request: Request) {
	const query = new URL(request.url).searchParams;
	if (query.get("format") === "csv") return csvDownload(query);
	return NextResponse.json({
		sdk: {
			installed: installedSdkVersion,
			surveyed: current.provenance.sdkVersion,
			stale: installedSdkVersion !== current.provenance.sdkVersion,
		},
		current,
		operationLedger,
		providerEvidence,
		parameterSnapshot: {
			surveyedSdk: summary.surveyedSdk,
			surveyedAt: summary.surveyedAt,
			paramTotals: summary.paramTotals,
			paramFamilies: summary.paramFamilies,
			fields: summary.headline.paramFields,
			operatorReachable: summary.headline.paramOperatorReachable,
		},
	});
}
