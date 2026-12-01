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
		{ ...encoding, status: "documented", fields: ["name", "outputs[].outputId", "description", "encoderVersion", "customData"] },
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
			entry(["customData"], "automatic-confirmed"),
			entry(["customData"]),
			entry(["customData"]),
			entry(["customData"], "automatic-confirmed"),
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
	assert.deepEqual(result.summary, { postOperations: 2, documentedOperations: 1, writableFields: 3, guiConfirmedFields: 2, automaticConfirmedFields: 1 });
	assert.deepEqual(result.families, [
		{ family: "encodings", postOperations: 1, documentedOperations: 1, writableFields: 3, guiConfirmedFields: 2, automaticConfirmedFields: 1 },
		{ family: "inputs", postOperations: 1, documentedOperations: 0, writableFields: 0, guiConfirmedFields: 0, automaticConfirmedFields: 0 },
	]);
});

test("excludes name and description and retains custom data only for encoding creation", () => {
	const other = { ...missing, status: "documented", fields: ["name", "entries[].description", "description", "customData", "filename"] };
	const audit = {
		sdkVersion,
		entries: [
			entry(["name"]),
			entry(["customData"]),
			entry(["entries", "[]", "description"], "gui-confirmed", "body", missing.sdkMethod),
			entry(["customData"], "automatic-confirmed", "body", missing.sdkMethod),
			entry(["filename"], "automatic-confirmed", "body", missing.sdkMethod),
		],
	};
	const report = buildPostParameterCoverage(census, { ...inventory, operations: [inventory.operations[0], other] }, audit, sdkVersion);
	assert.deepEqual(report.summary, { postOperations: 2, documentedOperations: 2, writableFields: 4, guiConfirmedFields: 1, automaticConfirmedFields: 1 });
	assert.deepEqual(report.families[1], { family: "inputs", postOperations: 1, documentedOperations: 1, writableFields: 1, guiConfirmedFields: 0, automaticConfirmedFields: 1 });
});

test("suppresses a ratio assembled from evidence for a different SDK", () => {
	assert.equal(buildPostParameterCoverage(census, inventory, { sdkVersion, entries: [] }, "1.290.0"), null);
	assert.equal(buildPostParameterCoverage(census, inventory, { sdkVersion: "1.288.0", entries: [] }, sdkVersion), null);
});

test("removes deferred workflows and the forbidden Progressive TS IV from both counts", () => {
	const start = "encoding.encodings.start";
	const cenc = "encoding.encodings.muxings.mp4.drm.cenc.create";
	const aes = "encoding.encodings.muxings.progressiveTs.drm.aes.create";
	const knownFields = [
		["encoding.manifests.smooth.default.create", [], ["clientManifestName", "version"]],
		["encoding.encodings.muxings.fmp4.drm.marlin.create", [], ["kid"]],
		["encoding.encodings.muxings.fmp4.drm.primetime.create", [], ["pssh"]],
		["encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.create", [], ["encodingId", "drmId"]],
		[start, ["encodingMode"], ["trimming.offset", "trimming.duration"]],
		[cenc, ["kid", "playReady.laUrl"], ["marlin", "enablePiffCompatibility"]],
		[aes, ["method"], ["iv"]],
		["encoding.encodings.muxings.ts.drm.aes.create", ["iv"], []],
		["encoding.inputs.sftp.create", [], ["host", "passive"]],
		["encoding.outputs.sftp.create", [], ["password", "passive"]],
		["encoding.outputs.ftp.create", ["host"], []],
		["encoding.manifests.hls.media.subtitles.create", ["uri"], ["drmId"]],
		["encoding.manifests.hls.media.audio.create", ["drmId"], []],
		[
			"encoding.encodings.streams.create",
			["createQualityMetaData", "inputStreams[].inputStreamId"],
			["outputs[].outputId", "outputs[].outputPath", "outputs[].acl[].permission"],
		],
		["encoding.encodings.muxings.progressiveWebm.create", ["manifestType", "outputs[].outputId"], []],
		[
			"encoding.encodings.muxings.progressiveWebm.drm.cenc.create",
			[],
			["key", "outputs[].outputId", "playReady.additionalInformation.wrmHeaderCustomAttributes"],
		],
		["encoding.encodings.muxings.progressiveWebm.drm.speke.create", [], ["kid", "provider.url"]],
		["encoding.encodings.muxings.webm.drm.cenc.create", ["key"], []],
	];
	const endpoints = knownFields.map(([sdkMethod]) => ({
		sdkMethod,
		path: `/${sdkMethod}`,
		httpVerb: "POST",
		family: "encoding",
	}));
	const operations = knownFields.map(([, keep, remove], index) => ({
		...endpoints[index],
		status: "documented",
		fields: [...keep, ...remove],
	}));
	const entries = knownFields.flatMap(([method, keep, remove]) =>
		[...keep, ...remove].map((field) =>
			entry(
				field.split("."),
				field === "outputs[].outputId" ? "automatic-confirmed" : "gui-confirmed",
				"body",
				method,
			),
		),
	);
	const report = buildPostParameterCoverage(
		{ provenance: { sdkVersion }, endpoints },
		{ ...inventory, operations },
		{ sdkVersion, entries },
		sdkVersion,
	);
	assert.deepEqual(report.summary, {
		postOperations: 18,
		documentedOperations: 18,
		writableFields: 13,
		guiConfirmedFields: 12,
		automaticConfirmedFields: 1,
	});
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
