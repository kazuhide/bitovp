import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPostParameterCoverage } from "../apps/web/src/lib/api-coverage/post-parameters.ts";

const sdkVersion = "1.289.0";
const encoding = {
	sdkMethod: "encoding.encodings.create",
	httpVerb: "POST",
	path: "/encoding/encodings",
	family: "encodings",
};
const missing = {
	sdkMethod: "encoding.inputs.create",
	httpVerb: "POST",
	path: "/encoding/inputs",
	family: "inputs",
};
const census = {
	provenance: { sdkVersion },
	endpoints: [encoding, missing, { ...encoding, httpVerb: "GET", sdkMethod: "encoding.encodings.list" }],
};
const inventory = {
	schemaVersion: 1,
	sdkVersion,
	reviewedAt: "2026-11-29",
	operations: [
		{ ...encoding, status: "documented", fields: ["name", "outputs[].outputId", "description", "encoderVersion"] },
		{ ...missing, status: "unavailable", fields: [] },
	],
};

function entry(propertyPath, access = "gui-confirmed", location = "body", sdkMethod = encoding.sdkMethod) {
	return { sdkMethod, access, target: { location, propertyPath } };
}

test("counts each documented POST field once with GUI priority over automatic settings", () => {
	const audit = {
		sdkVersion,
		entries: [
			entry(["name"], "automatic-confirmed"),
			entry(["name"]),
			entry(["name"]),
			entry(["name"], "automatic-confirmed"),
			entry(["outputs", "[]", "outputId"]),
			entry(["description"], "json-only-confirmed"),
			entry(["encoderVersion"], "unconfirmed"),
			entry(["encoderVersion"], "automatic-confirmed"),
			entry(["id"]),
			entry(["description"], "gui-confirmed", "query"),
			entry(["description"], "automatic-confirmed", "query"),
			entry(["name"], "gui-confirmed", "body", "encoding.encodings.list"),
			entry(["accessKey"], "gui-confirmed", "body", missing.sdkMethod),
		],
	};
	const result = buildPostParameterCoverage(census, inventory, audit, sdkVersion);
	assert.deepEqual(result.summary, { postOperations: 2, documentedOperations: 1, writableFields: 4, guiConfirmedFields: 2, automaticConfirmedFields: 1 });
	assert.deepEqual(result.families, [
		{ family: "encodings", postOperations: 1, documentedOperations: 1, writableFields: 4, guiConfirmedFields: 2, automaticConfirmedFields: 1 },
		{ family: "inputs", postOperations: 1, documentedOperations: 0, writableFields: 0, guiConfirmedFields: 0, automaticConfirmedFields: 0 },
	]);
});

test("suppresses a ratio assembled from evidence for a different SDK", () => {
	assert.equal(buildPostParameterCoverage(census, inventory, { sdkVersion, entries: [] }, "1.290.0"), null);
	assert.equal(buildPostParameterCoverage(census, inventory, { sdkVersion: "1.288.0", entries: [] }, sdkVersion), null);
});

test("rejects a duplicate operation, a mismatched path, or an incomplete POST inventory", () => {
	for (const operations of [
		[...inventory.operations, inventory.operations[0]],
		[{ ...inventory.operations[0], path: "/encoding/other" }, inventory.operations[1]],
		[inventory.operations[0]],
	]) {
		assert.throws(() => buildPostParameterCoverage(census, { ...inventory, operations }, { sdkVersion, entries: [] }, sdkVersion), /POST inventory/);
	}
});
