import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const ts = require("typescript");
const vod = "apps/web/src/app/vod/new";

export const formSources = {
	codecs: `${vod}/codec-detail-fields.ts`,
	colors: `${vod}/rendition-editors.tsx`,
	nativeCodecs: "apps/web/src/app/settings/encoding-native/codecs/native-codec-client.tsx",
	filters: `${vod}/media-filter-editor.tsx`,
	vodSections: `${vod}/wizard-sections.tsx`,
	liveStart: "apps/web/src/app/live/new/start-section.tsx",
	filterEndpoints: "packages/core/src/plan/media-filters.ts",
	regions: "apps/web/src/app/settings/infrastructure/infrastructure-fields.ts",
	manifests: `${vod}/manifest-detail-fields.ts`,
};

function declarations(file, readSource) {
	const source = ts.createSourceFile(file, readSource(file), ts.ScriptTarget.Latest);
	const variables = new Map();
	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const { name, initializer } of statement.declarationList.declarations) {
			if (ts.isIdentifier(name) && initializer) variables.set(name.text, initializer);
		}
	}
	const fail = (message) => { throw new Error(`${file}: ${message}`); };
	function literal(node) {
		if (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))) {
			return literal(node.expression);
		}
		if (node && ts.isIdentifier(node)) {
			const value = variables.get(node.text);
			if (!value) fail(`Missing declaration ${node.text}`);
			return literal(value);
		}
		return node;
	}
	function list(node) {
		const value = literal(node);
		if (!value || !ts.isArrayLiteralExpression(value)) fail("Expected an array of form fields");
		return value.elements.flatMap((element) =>
			ts.isSpreadElement(element) ? list(element.expression) : [element],
		);
	}
	function object(node) {
		const value = literal(node);
		if (!value || !ts.isObjectLiteralExpression(value)) fail("Expected a form definition object");
		return new Map(value.properties.map((property) => {
			if (!ts.isPropertyAssignment(property)) fail("Expected a property assignment");
			const { name } = property;
			if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) fail("Expected a literal field name");
			return [name.text, property.initializer];
		}));
	}
	function string(node) {
		const value = literal(node);
		if (!value || !ts.isStringLiteral(value)) fail("Expected a literal field name");
		return value.text;
	}
	function names(node, key) {
		return list(node).map((field) => string(object(field).get(key)));
	}
	function manifestNames(node) {
		return list(node).flatMap((field) => {
			const spec = object(field);
			const name = string(spec.get("name"));
			if (!spec.has("fields")) return [name];
			const type = string(spec.get("type"));
			if (type !== "rows" && type !== "object") fail(`Unknown nested field type ${type}`);
			const prefix = type === "rows" ? `${name}[]` : name;
			return manifestNames(spec.get("fields")).map((child) => `${prefix}.${child}`);
		});
	}
	const get = (name) => variables.get(name) ?? fail(`Missing declaration ${name}`);
	return { get, list, object, string, names, manifestNames };
}

// These tables drive rendering. Keep aliases at the API boundary explicit, for
// example the watermark object path becomes a signed image URL at dispatch.
export function collectGuiPostRequirements(readSource = (file) =>
	readFileSync(new URL(`../${file}`, import.meta.url), "utf8")) {
	const codecs = declarations(formSources.codecs, readSource);
	const colors = declarations(formSources.colors, readSource);
	const nativeCodecs = declarations(formSources.nativeCodecs, readSource);
	const filters = declarations(formSources.filters, readSource);
	const vodSections = declarations(formSources.vodSections, readSource);
	const liveStart = declarations(formSources.liveStart, readSource);
	const endpoints = declarations(formSources.filterEndpoints, readSource);
	const regions = declarations(formSources.regions, readSource);
	const manifests = declarations(formSources.manifests, readSource);
	const filterEndpoints = endpoints.object(endpoints.get("FILTER_ENDPOINTS"));
	const filter = (kind) => `encoding.filters.${endpoints.string(filterEndpoints.get(kind))}.create`;
	const keys = (method, paths) => paths.map((path) => [method, path]);
	const videoCreate = (codec) => `encoding.configurations.video.${codec.toLowerCase()}.create`;
	const colorPaths = ["COLOR_FIELDS", "INPUT_COLOR_FIELDS"].flatMap((name) =>
		colors.names(colors.get(name), "key").map((field) => `colorConfig.${field}`),
	);
	const regionDetails = regions.names(regions.get("REGION_SETTINGS_DETAILS_FIELDS"), "name");
	return [
		...[...codecs.object(codecs.get("CODEC_DETAIL_FIELDS"))].flatMap(([kind, fields]) =>
			keys(videoCreate(kind), codecs.names(fields, "key")),
		),
		...["h264", "h265", "h265v2", "vp9", "av1", "h262", "vp8"].flatMap((codec) =>
			keys(videoCreate(codec), colorPaths),
		),
		...["H262", "VP8"].flatMap((codec) =>
			keys(videoCreate(codec), nativeCodecs.list(nativeCodecs.get(`${codec}_ADVANCED_NUMBERS`))
				.map((field) => nativeCodecs.string(nativeCodecs.list(field)[0]))),
		),
		...[...filters.object(filters.get("fields"))].flatMap(([kind, fields]) =>
			keys(filter(kind), filters.list(fields).map((entry) => {
				const field = filters.string(filters.list(entry)[0]);
				return field === "imagePath" ? "image" : field;
			})),
		),
		...keys(filter("DEINTERLACE"), vodSections.names(vodSections.get("DEINTERLACE_FIELDS"), "key")),
		...["h264", "h265", "h265V2", "vp9", "av1"].flatMap((kind) => {
			const prefix = `perTitle.${kind}Configuration.`;
			const fields = vodSections.names(vodSections.get("PER_TITLE_FIELDS"), "key");
			const fixed = vodSections.names(vodSections.get("PER_TITLE_FIXED_FIELDS"), "key");
			const factors = vodSections.names(vodSections.get("PER_TITLE_CODEC_FACTOR_FIELDS"), "key");
			const common = kind === "h265V2"
				? fields.map((field) => field === "targetQualityCrf" ? "targetQualityQp" : field)
				: fields;
			const rateFactors = kind === "h264" || kind === "h265" ? factors
				: kind === "h265V2" ? factors.filter((field) => field !== "codecBufsizeFactor") : [];
			return keys("encoding.encodings.start", [
				...common.map((field) => prefix + field),
				...fixed.map((field) => `${prefix}fixedResolutionAndBitrateConfiguration.${field}`),
				...rateFactors.map((field) => prefix + field),
			]);
		}),
		...["start", "hd.start"].flatMap((action) =>
			keys(`encoding.encodings.live.${action}`, liveStart
				.names(liveStart.get("AUTO_RESTART_TIMEOUTS"), "key")
				.map((field) => `autoRestartConfiguration.${field}`)),
		),
		...[...regions.object(regions.get("REGION_SETTINGS_FIELDS"))].flatMap(([kind, fields]) =>
			keys(`encoding.infrastructure.${kind}.regions.create`, [...regions.names(fields, "name"), ...regionDetails]),
		),
		...["hls", "dash"].flatMap((kind) => {
			const paths = manifests.manifestNames(manifests.get(`${kind}GlobalFields`));
			return [".create", ".default.create"].flatMap((suffix) =>
				keys(`encoding.manifests.${kind}${suffix}`, paths),
			);
		}),
	];
}
