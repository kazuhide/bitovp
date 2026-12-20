import { filterCoverageOperations } from "@/lib/api-coverage/operation-ledger";
import { nativeOperationActions } from "@/lib/native-account-operations";
import { nativeCodecKinds } from "@/lib/native-codec-configurations";
import { DEMO_VOD_JOB_ID, type DemoRecord } from "./fixtures";
import type { DemoRouteOptions } from "./runtime";

async function coverage(
	json: DemoRouteOptions["json"],
	query: URLSearchParams,
) {
	// Only the checked-in public SDK inventory. No provider logs or account data.
	const current = (await import("@/data/api-coverage/current.json")).default;
	const sdk = current.provenance.sdkVersion;
	if (query.get("format") !== "csv")
		return json({
			current,
			sdk: { installed: sdk, surveyed: sdk, stale: false },
			postParameterCoverage: null,
		});
	const filter = Object.fromEntries(query);
	const rows = filterCoverageOperations(current.endpoints, undefined, {
		family: "",
		source: "",
		reachability: "",
		scope: "",
		q: "",
		...filter,
	});
	const csv = [
		["SDK", "Family", "SDK method", "Verb", "Path", "Source"],
		...rows.map((r) => [
			sdk,
			r.family,
			r.sdkMethod,
			r.httpVerb,
			r.path,
			r.status,
		]),
	]
		.map((row) =>
			row.map((value) => `"${value.replace(/"/g, '""')}"`).join(","),
		)
		.join("\r\n");
	return new Response(csv, {
		headers: {
			"content-type": "text/csv;charset=UTF-8",
			"x-bitovp-demo": "simulated",
		},
	});
}

export function adminCatalogue({
	json,
	runtime,
	readBody,
	now,
}: DemoRouteOptions) {
	return async (request: Request, url: URL) => {
		const path = url.pathname;
		const query = url.searchParams;
		const at = new Date(now()).toISOString();
		const get = request.method === "GET";
		if (get && path === "/api/settings/api-coverage")
			return coverage(json, query);
		if (get && path === "/api/encoding-error-definitions")
			return json({
				items: [
					{
						code: 99001,
						category: "INPUT",
						message: "Sample · Input is missing",
						description: "The demo object was moved.",
					},
					{
						code: 99002,
						category: "OUTPUT",
						message: "Sample · Destination is read-only",
						description: "Select a writable sample folder.",
					},
				],
				totalCount: 2,
			});
		if (path === "/api/encoding-native/statistics")
			return json({
				rows: [
					{
						date: at.slice(0, 10),
						timeEncoded: 1800,
						bytesEncoded: 273000000,
						billableMinutes: 30,
					},
				],
			});
		if (
			path === "/api/encoding-native/codecs" ||
			path === "/api/encoding-native/operations"
		) {
			const codec = path.endsWith("/codecs");
			const rows = runtime.read<DemoRecord[]>(path, []);
			if (get) return json({ rows, scopeVersion: "1", hasMore: false });
			if (rows.length >= 20)
				return json({ error: "Sample limit reached." }, 409);
			const body = await readBody(request);
			const input =
				Object.values(body).find(
					(v): v is DemoRecord =>
						!!v && typeof v === "object" && !Array.isArray(v),
				) ?? body;
			const id = crypto.randomUUID();
			const row = codec
				? {
						id,
						codec:
							nativeCodecKinds.find(
								(c) => c === body.codec || c === input.codec,
							) ?? "mp3",
						name: "Demo codec",
						state: "ACTIVE",
						providerId: id,
						canAct: false,
						canRetryDelete: false,
						canResumeCreate: false,
					}
				: {
						id,
						action:
							nativeOperationActions.find(
								(a) => a === input.action || a === body.action,
							) ?? nativeOperationActions[0],
						state: "SUCCEEDED",
						targetId: null,
						providerId: id,
						passed: true,
						createdAt: at,
					};
			rows.unshift(row);
			runtime.write(path, rows);
			return json(row);
		}
		if (
			get &&
			(path === "/api/encoding-native" ||
				path === "/api/encoding-native/manifests")
		) {
			const type = path.endsWith("manifests")
				? "HLS"
				: query.get("type") === "LIVE"
					? "LIVE"
					: "VOD";
			const resourceType = query.get("kind") ?? "HLS";
			const item = {
				id: DEMO_VOD_JOB_ID,
				name: `Demo · ${resourceType}`,
				type,
				createdAt: at,
				modifiedAt: at,
				resourceType,
				outputCount: 1,
			};
			return json({
				item,
				items: [item],
				totalCount: 1,
				offset: 0,
				nextOffset: null,
				keyCount: 0,
				resourceType,
			});
		}
	};
}
