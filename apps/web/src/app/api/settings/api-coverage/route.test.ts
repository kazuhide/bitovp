import { version as installedSdkVersion } from "@bitmovin/api-sdk/package.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import current from "@/data/api-coverage/current.json";
import { evaluateRole } from "@/lib/auth/roles";
import { GET } from "./route";

afterEach(() => vi.unstubAllGlobals());

describe("GET /api/settings/api-coverage", () => {
	it("returns the current POST GUI field counts independently of operation coverage without network access", async () => {
		const fetch = vi.fn(() => {
			throw new Error("Unexpected network access");
		});
		vi.stubGlobal("fetch", fetch);
		const response = await GET(
			new Request("http://test/api/settings/api-coverage"),
		);
		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data).toMatchObject({
			sdk: {
				installed: installedSdkVersion,
				surveyed: current.provenance.sdkVersion,
				stale: installedSdkVersion !== current.provenance.sdkVersion,
			},
			current,
			postParameterCoverage: {
				sdkVersion: installedSdkVersion,
				summary: {
					postOperations: current.endpoints.filter(
						(row) => row.httpVerb === "POST",
					).length,
					documentedOperations: expect.any(Number),
					writableFields: expect.any(Number),
					guiConfirmedFields: expect.any(Number),
					automaticConfirmedFields: expect.any(Number),
				},
			},
		});
		expect(data).not.toHaveProperty("parameterSnapshot");
		const { writableFields, guiConfirmedFields } =
			data.postParameterCoverage.summary;
		expect(guiConfirmedFields).toBeGreaterThan(0);
		expect(writableFields).toBeGreaterThan(guiConfirmedFields);
		const { operations, summary: ledgerSummary } = data.operationLedger;
		expect(Object.keys(operations)).toHaveLength(
			current.summary.totalOperations,
		);
		expect(ledgerSummary).toMatchObject({
			total: current.summary.totalOperations,
			providerVerified: 0,
		});
		expect(operations["encoding.errorDefinitions.list"]).toMatchObject({
			reachability: "app-confirmed",
			contract: "transport-confirmed",
			provider: "unverified",
			proof: { scope: "settings" },
		});
		expect(operations["encoding.configurations.video.h264.create"]).toEqual({
			reachability: "unreviewed",
			contract: "unverified",
			provider: "unverified",
			proof: null,
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it("exports matching ledger rows across the entire canonical denominator", async () => {
		const response = await GET(
			new Request("http://test/api/settings/api-coverage?format=csv"),
		);
		expect(response.headers.get("content-type")).toBe(
			"text/csv; charset=utf-8",
		);
		expect(response.headers.get("content-disposition")).toBe(
			'attachment; filename="encoding-api-coverage.csv"',
		);
		const csv = await response.text();
		expect(csv.trimEnd().split("\r\n")).toHaveLength(
			current.summary.totalOperations + 1,
		);
		expect(csv).toContain(
			'"source-confirmed","unreviewed","unverified","unverified"',
		);
	});

	it("returns historical provider results with their tested source and SDK", async () => {
		const response = await GET(
			new Request("http://test/api/settings/api-coverage"),
		);
		const { operationLedger, providerEvidence } = await response.json();
		expect(operationLedger.summary.providerVerified).toBe(0);
		expect(
			providerEvidence.operations[
				"encoding.encodings.streams.filters.deleteAll"
			],
		).toEqual([
			{
				run: expect.objectContaining({
					id: "vod-stream-filter-collection-20261128",
					recordedOn: "2026-11-28",
					bitovpRevision: "474617a043b5080cb92869fe9ee3da293823e53c",
					sdkVersion: "1.289.0",
					encoder: { requested: "STABLE" },
				}),
				result: expect.objectContaining({
					en: expect.stringMatching(/2 attachments.*0 attachments/),
				}),
			},
		]);
		expect(
			providerEvidence.operations["encoding.watchFolders.delete"][0].result.en,
		).toContain("404");
		expect(
			providerEvidence.operations["encoding.errorDefinitions.list"],
		).toBeUndefined();
	});

	it("exports only recorded matches with the same historical observations", async () => {
		const response = await GET(
			new Request(
				"http://test/api/settings/api-coverage?format=csv&provider=recorded&scope=settings&q=encoding.watchFolders.delete",
			),
		);
		const [header, row, ...others] = (await response.text())
			.trimEnd()
			.split("\r\n");
		expect(others).toEqual([]);
		expect(header).toContain('"Provider run IDs"');
		expect(header).toContain('"Tested SDK versions"');
		expect(row).toContain('"encoding.watchFolders.delete"');
		expect(row).toContain('"watch-folder-s3-20261128"');
		expect(row).toContain('"9e4a64645cd620d4b70ff7d24a8a0853d62329ba"');
		expect(row).toContain("404");
	});

	it("searches the recorded encoder selection in the export", async () => {
		const response = await GET(
			new Request(
				"http://test/api/settings/api-coverage?format=csv&provider=recorded&q=STABLE",
			),
		);
		const [, ...rows] = (await response.text()).trimEnd().split("\r\n");
		expect(rows).toHaveLength(24);
		expect(rows.every((row) => row.includes('"STABLE"'))).toBe(true);
	});

	it("credits the scheduled Worker entry point for the current heartbeat", async () => {
		const response = await GET(
			new Request(
				"http://test/api/settings/api-coverage?format=csv&q=encoding.encodings.live.heartbeat.get",
			),
		);
		const [, row, ...others] = (await response.text()).trimEnd().split("\r\n");
		expect(others).toEqual([]);
		expect(row).toContain(
			"apps/worker/src/orchestrator/live-heartbeat-sweep.ts#buildLiveHeartbeatSweep",
		);
		expect(row).not.toContain("/health");
	});

	it("intersects family, source, reachability, workflow scope and search in the export", async () => {
		const response = await GET(
			new Request(
				"http://test/api/settings/api-coverage?format=csv&family=errorDefinitions&source=source-confirmed&reachability=app-confirmed&scope=settings&q=GET%20%2Fencoding%2Ferror-definitions",
			),
		);
		const [header, row, ...others] = (await response.text())
			.trimEnd()
			.split("\r\n");
		expect(others).toEqual([]);
		expect(header).toContain(
			'"Source evidence","Reachability","SDK transport","Provider"',
		);
		expect(row).toContain('"encoding.errorDefinitions.list"');
		expect(row).toContain(
			'"app-confirmed","transport-confirmed","unverified","settings"',
		);
		expect(row).toContain('"GET /api/encoding-error-definitions"');
		expect(row).toContain("route.sdk.test.ts");
	});

	it("retains the proxy VIEWER read floor", () => {
		expect(
			evaluateRole("VIEWER", "/api/settings/api-coverage", "GET"),
		).toMatchObject({ allowed: true, minRole: "VIEWER" });
	});
});
