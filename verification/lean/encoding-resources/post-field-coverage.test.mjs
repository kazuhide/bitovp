import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildPostParameterCoverage } from "../../../apps/web/src/lib/api-coverage/post-parameters.ts";
import { collectGuiPostRequirements, formSources } from "../../../scripts/api-coverage-form-controls.mjs";

const repository = new URL("../../../", import.meta.url);
const readSource = (path) => readFileSync(new URL(path, repository), "utf8");
const readData = (name) => JSON.parse(readSource(`apps/web/src/data/api-coverage/${name}.json`));
const normalize = (parts) => parts.join(".").replaceAll(".[]", "[]");
const isKey = (entry, [method, path]) =>
	entry.target.location === "body" &&
	entry.sdkMethod === method &&
	normalize(entry.target.propertyPath) === path;

const customData = ["encoding.encodings.create", "customData"];
const parity = ["encoding.filters.deinterlace.create", "parity"];
const regionDescription = ["encoding.infrastructure.aws.regions.create", "description"];
const channelNumber = ["encoding.filters.audioMix.create", "audioMixChannels[].channelNumber"];
const streamOutputs = ["outputId", "outputPath", "acl[].permission"].map((field) =>
	["encoding.encodings.streams.create", `outputs[].${field}`],
);
const remainingCodecControls = [
	...["dolbyDigital", "dolbyDigitalPlus"].map((codec) =>
		[`encoding.configurations.audio.${codec}.create`, "evolutionFrameworkControl"]),
	...["ottLoudnessMode", "lkfsValue", "syncInterval"].map((field) => ["encoding.configurations.audio.dtsx.create", field]),
	...["encodingMode", "pixelFormat"].map((field) => ["encoding.configurations.video.h262.create", field]),
	["encoding.configurations.video.mjpeg.create", "pixelFormat"],
	...[
		"arnrMaxFrames", "arnrStrength", "arnrType", "encodingMode", "noiseSensitivity",
		"pixelFormat", "sampleAspectRatioDenominator", "sampleAspectRatioNumerator", "sharpness", "staticThresh",
	].map((field) => ["encoding.configurations.video.vp8.create", field]),
];
const deliveryControls = [
	...remainingCodecControls,
	["encoding.encodings.streams.create", "inputStreams[].selectionMode"],
	["encoding.encodings.streams.watermarking.nexguardFileMarker.create", "payload"],
	["encoding.encodings.live.insertableContent.schedule.create", "contentId"],
	...["bytes", "frame", "positionMode", "time"].map((field) =>
		["encoding.encodings.muxings.progressiveTs.id3.raw.create", field]),
	...["keyFileUri", "method", "outputs[].acl[].permission", "outputs[].outputPath"].map((field) =>
		["encoding.encodings.muxings.progressiveTs.drm.aes.create", field]),
	...["segmentLength", "segmentNaming", "outputs[].acl[].permission", "outputs[].outputPath"].map((field) =>
		["encoding.encodings.muxings.segmentedRaw.create", field]),
	...["fmp4", "mp4"].flatMap((format) => [
		...["kid", "outputs[].acl[].permission", "outputs[].outputPath"].map((field) =>
			[`encoding.encodings.muxings.${format}.drm.clearkey.create`, field]),
		...["keySeed", "additionalInformation.wrmHeaderCustomAttributes"].map((field) =>
			[`encoding.encodings.muxings.${format}.drm.playready.create`, field]),
	]),
	...["fmp4", "mp4", "webm"].map((format) =>
		[`encoding.encodings.muxings.${format}.drm.cenc.create`, "playReady.additionalInformation.wrmHeaderCustomAttributes"]),
	["encoding.encodings.muxings.fmp4.create", "minimumSegmentLength"],
	["encoding.encodings.muxings.fmp4.create", "initSegmentNameTemplate"],
	["encoding.encodings.muxings.fmp4.create", "ptsAlignMode"],
	["encoding.encodings.muxings.fmp4.create", "writeDurationPerSample"],
	["encoding.encodings.muxings.ts.create", "streamConditionsMode"],
	["encoding.encodings.muxings.mp4.create", "streamConditionsMode"],
	["encoding.encodings.muxings.mxf.create", "filename"],
	["encoding.encodings.muxings.broadcastTs.create", "configuration.transport.initialProgramClockReference"],
	["encoding.encodings.muxings.broadcastTs.create", "configuration.transport.initialPresentationTimeStamp"],
	["encoding.encodings.muxings.broadcastTs.create", "configuration.audioStreams[].language"],
	["encoding.encodings.muxings.broadcastTs.create", "configuration.subtitleStreams[].packetIdentifier"],
	["encoding.encodings.muxings.text.create", "startOffset"],
	["encoding.encodings.muxings.chunkedText.create", "segmentNamingTemplate"],
	["encoding.encodings.muxings.mp3.create", "outputs[].outputPath"],
	["encoding.encodings.muxings.packedAudio.create", "segmentLength"],
	["encoding.encodings.reprioritize", "priority"],
	["encoding.encodings.streams.create", "decodingErrorMode"],
	["encoding.encodings.streams.create", "createQualityMetaData"],
	["encoding.encodings.streams.create", "metadata.language"],
	["encoding.encodings.streams.create", "metadata.label"],
	["encoding.encodings.streams.create", "metadata.labelLanguage"],
	["encoding.encodings.inputStreams.audioMix.create", "audioMixChannels[].sourceChannels[].gain"],
	["encoding.encodings.inputStreams.captions.cea708.create", "channel"],
	["encoding.encodings.inputStreams.subtitles.dvbSubtitle.create", "position"],
	["encoding.encodings.streams.captions.cea.scc.create", "smpteTimecodeFlavor"],
	["encoding.encodings.streams.captions.cea.srt.create", "ccChannel"],
	["encoding.configurations.subtitles.webvtt.create", "cueIdentifierPolicy"],
	["encoding.manifests.hls.streams.create", "audio"],
	["encoding.manifests.hls.streams.create", "subtitles"],
	["encoding.manifests.hls.streams.iframe.create", "filename"],
	...["width", "interval", "aspectMode"].map((field) => ["encoding.encodings.streams.thumbnails.create", field]),
	...["aspectMode", "jpegConfig.quality"].map((field) => ["encoding.encodings.streams.sprites.create", field]),
	["encoding.encodings.muxings.ts.drm.aes.create", "keyFileUri"],
	...["fmp4", "packedAudio"].flatMap((muxing) =>
		["method", "iv", "keyFileUri", "outputs[].outputPath", "outputs[].acl[].permission"].map((field) =>
			[`encoding.encodings.muxings.${muxing}.drm.aes.create`, field])),
	["encoding.encodings.muxings.mp4.create", "minimumFragmentDuration"],
	...["manifestType", "segmentLength"].map((field) =>
		["encoding.encodings.muxings.progressiveWebm.create", field]),
	...["initSegmentNameTemplate", "segmentNamingTemplate"].map((field) =>
		["encoding.encodings.muxings.webm.create", field]),
	...["audio", "image", "subtitle", "video"].map((type) =>
		[`encoding.manifests.dash.periods.adaptationsets.${type}.create`, "labels[].id"]),
	["encoding.manifests.dash.periods.adaptationsets.representations.mp4.create", "dependencyId"],
	["encoding.manifests.dash.periods.adaptationsets.representations.fmp4.drm.create", "drmId"],
	["encoding.encodings.streams.create", "metadata.switchingSetId"],
	["encoding.encodings.scte35Triggers.create", "base64EncodedMetadata"],
	["encoding.encodings.reschedule", "infrastructureId"],
	["encoding.encodings.live.resetLiveManifestTimeshift.create", "shiftProgressiveMuxingStartPosition"],
	...["timecode", "rate", "fontSizeExpression"].map((field) =>
		["encoding.filters.text.create", field]),
	...["mp2", "mp3", "vorbis"].map((codec) =>
		[`encoding.configurations.audio.${codec}.create`, "channelLayout"]),
	["encoding.encodings.muxings.fmp4.drm.widevine.create", "pssh"],
	["encoding.encodings.muxings.mp4.drm.playready.create", "laUrl"],
	["encoding.configurations.audio.dolbyAtmos.create", "preprocessing.dynamicRangeCompression.lineMode"],
	["encoding.configurations.video.h262.create", "sampleAspectRatioNumerator"],
	["encoding.configurations.video.vp8.create", "crf"],
	...["inputs", "outputs"].flatMap((kind) => [
		[`encoding.${kind}.s3.create`, "cloudRegion"],
		[`encoding.${kind}.azure.create`, "servicePrincipal.tenantId"],
		[`encoding.${kind}.s3RoleBased.create`, "externalId"],
		[`encoding.${kind}.genericS3.create`, "accessStyle"],
		[`encoding.${kind}.genericS3.create`, "signingRegion"],
	]),
	...["dolbyDigital", "dolbyDigitalPlus"].flatMap((codec) => [
		[`encoding.configurations.audio.${codec}.create`, "loudnessControl.peakLimit"],
		[`encoding.configurations.audio.${codec}.create`, "preprocessing.dynamicRangeCompression.lineMode"],
		[`encoding.configurations.audio.${codec}.create`, "preprocessing.dynamicRangeCompression.rfMode"],
	]),
];
const generatedGuards = [
	...["chunkedText", "cmaf", "fmp4", "mp3", "packedAudio", "progressiveWav", "segmentedRaw", "text", "webm"].map(
		(kind) => [`encoding.encodings.muxings.${kind}.create`, "streamConditionsMode"],
	),
	...["s3", "s3RoleBased"].map((kind) => [`encoding.outputs.${kind}.create`, "signatureVersion"]),
	...["key", "outputs[].outputId"].map((field) =>
		["encoding.encodings.muxings.progressiveTs.drm.aes.create", field]),
	...["streams[].streamId", "outputs[].outputId"].map((field) => ["encoding.encodings.muxings.segmentedRaw.create", field]),
	...["fmp4", "mp4"].flatMap((format) =>
		["key", "outputs[].outputId"].map((field) => [`encoding.encodings.muxings.${format}.drm.clearkey.create`, field])),
	channelNumber,
	["encoding.encodings.streams.burnInSubtitles.dvbsub.create", "inputStreamId"],
	["encoding.encodings.muxings.broadcastTs.create", "configuration.subtitleStreams[].streamId"],
	["encoding.manifests.dash.default.create", "encodingId"],
	["encoding.manifests.hls.default.create", "encodingId"],
	...["fmp4", "packedAudio"].flatMap((muxing) =>
		["key", "outputs[].outputId"].map((field) =>
			[`encoding.encodings.muxings.${muxing}.drm.aes.create`, field])),
	["encoding.manifests.dash.start", "manifestGenerator"],
	["encoding.manifests.hls.start", "manifestGenerator"],
	...["dash", "hls"].flatMap((kind) =>
		["outputs[].outputId", "customData"].map((field) =>
			[`encoding.manifests.${kind}.default.create`, field])),
];

function bodyKeys(entries, access) {
	return entries
		.filter((entry) => entry.access === access && entry.target.location === "body")
		.map(({ sdkMethod, target }) => [sdkMethod, normalize(target.propertyPath)]);
}

function census(operations, entries, requiredGui = [], requiredAutomatic = []) {
	return {
		writable: operations.flatMap(({ sdkMethod, fields }) =>
			fields.map((field) => [sdkMethod, field]),
		),
		gui: bodyKeys(entries, "gui-confirmed"),
		automatic: bodyKeys(entries, "automatic-confirmed"),
		requiredGui,
		requiredAutomatic,
	};
}

test("Lean checks form coverage, generated fields, and each API family total", (t) => {
	const source = readData("current");
	const inventory = readData("post-request-fields");
	const audit = readData("implementation-audit");
	const coverage = buildPostParameterCoverage(source, inventory, audit, inventory.sdkVersion);
	assert.ok(coverage);
	const requirements = [...collectGuiPostRequirements(), customData, ...deliveryControls];
	const complete = census(inventory.operations, audit.entries, requirements, generatedGuards);
	const omittedGui = census(inventory.operations, audit.entries.filter((entry) =>
		!isKey(entry, parity) && !isKey(entry, regionDescription)
	), requirements, generatedGuards);
	const omittedAutomatic = census(inventory.operations, audit.entries.filter((entry) => !isKey(entry, channelNumber)), requirements, generatedGuards);
	const overlap = { ...complete, automatic: [...complete.automatic, customData] };
	const excludedRequirements = {
		...complete,
		requiredGui: [...requirements, ...streamOutputs],
		requiredAutomatic: [...generatedGuards, ...streamOutputs],
	};
	const syntheticField = ["encoding.filters.deinterlace.create", "addedByFixture"];
	const addedControl = collectGuiPostRequirements((path) =>
		path === formSources.vodSections
			? readSource(path).replace("key: \"parity\"", "key: \"addedByFixture\"")
			: readSource(path),
	);
	assert.ok(addedControl.some((key) => JSON.stringify(key) === JSON.stringify(syntheticField)));
	// Model a writable API field that gained a GUI control without an audit row.
	const added = {
		...complete,
		writable: [...complete.writable, syntheticField],
		requiredGui: addedControl,
	};
	const families = new Map(source.endpoints.map((row) => [row.sdkMethod, row.family]));
	const familyInputs = coverage.families.map(({ family }) =>
		census(
			inventory.operations.filter(({ sdkMethod }) => families.get(sdkMethod) === family),
			audit.entries.filter(({ sdkMethod }) => families.get(sdkMethod) === family),
		),
	);
	const [actual, missingForm, missingAutomatic, both, excluded, missingAdded, ...familyResults] = JSON.parse(
		execFileSync("lean", ["-DwarningAsError=true", "--run", "PostFieldCoverage.lean"], {
			cwd: new URL(".", import.meta.url),
			input: JSON.stringify([complete, omittedGui, omittedAutomatic, overlap, excludedRequirements, added, ...familyInputs]),
			encoding: "utf8",
		}),
	);
	const expected = (counts) => ({
		writable: counts.writableFields,
		gui: counts.guiConfirmedFields,
		automatic: counts.automaticConfirmedFields,
		missingGui: [],
		missingAutomatic: [],
	});
	assert.deepEqual(actual, expected(coverage.summary));
	assert.deepEqual(missingForm.missingGui, [parity]);
	assert.deepEqual(missingAutomatic.missingAutomatic, [channelNumber]);
	assert.deepEqual(both, actual);
	assert.deepEqual(excluded, actual);
	assert.deepEqual(missingAdded.missingGui, [syntheticField]);
	assert.deepEqual(familyResults, coverage.families.map(expected));
	t.diagnostic(`${requirements.length} GUI and ${generatedGuards.length} automatic field claims checked across ${familyResults.length} API families`);
});
