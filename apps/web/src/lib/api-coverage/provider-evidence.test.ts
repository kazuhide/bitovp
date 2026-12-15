import { describe, expect, it } from "vitest";
import current from "@/data/api-coverage/current.json";
import providerRuns from "@/data/api-coverage/provider-runs.json";
import { buildProviderEvidence } from "./provider-evidence";

function watchFolderFixture() {
	const archive = structuredClone(providerRuns);
	const entry = archive.runs.find(({ run }) =>
		run.id.startsWith("watch-folder-"),
	);
	const list = entry?.observations.find(
		({ sdkMethod }) => sdkMethod === "encoding.watchFolders.list",
	);
	if (!entry || !list) throw new Error("Missing Watch Folder evidence fixture");
	return { archive, entry, list };
}

describe("archived Encoding provider runs", () => {
	it("does not attach a same-version observation to a different REST operation", () => {
		const { archive, entry, list } = watchFolderFixture();
		entry.run.sdkVersion = current.provenance.sdkVersion;
		list.httpVerb = "POST";
		expect(() => buildProviderEvidence(current, archive)).toThrow(
			"Unknown provider operation",
		);
	});

	it("retains the tested SDK version on older observations and skips unmatched operations", () => {
		const { archive, entry, list } = watchFolderFixture();
		entry.run.sdkVersion = "1.288.0";
		list.path = "/encoding/old-watch-folders";
		const evidence = buildProviderEvidence(current, archive);
		expect(evidence.operations["encoding.watchFolders.list"]).toBeUndefined();
		expect(
			evidence.operations["encoding.watchFolders.get"]?.[0]?.run.sdkVersion,
		).toBe("1.288.0");
	});

	it("rejects duplicate runs or observations", () => {
		const { archive, entry, list } = watchFolderFixture();
		archive.runs.push(entry);
		expect(() => buildProviderEvidence(current, archive)).toThrow(
			"Duplicate provider run",
		);
		archive.runs.pop();
		entry.observations.push(list);
		expect(() => buildProviderEvidence(current, archive)).toThrow(
			"Duplicate provider observation",
		);
	});
});
