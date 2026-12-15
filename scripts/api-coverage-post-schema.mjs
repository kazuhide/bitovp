/** Writable POST body field inventory from Bitmovin's public OpenAPI reference.
 * --check validates the committed inventory offline. --refresh contacts only the public docs.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readContracts } from "./api-coverage-contract-files.mjs";

const referenceRoot = "https://developer.bitmovin.com/encoding/reference/";
const indexReference = referenceRoot + "postencodingconfigurationsvideoh264";
const data = new URL("../apps/web/src/data/api-coverage/", import.meta.url);
const inventoryFile = new URL("post-request-fields.json", data);
const bodyTypes = new Set(["none", "named", "unnamed"]);
const knownUnavailable = new Set(["no-reference", "no-matching-post", "no-request-schema"]);
const fieldPath = /^(?:\[\]\.)?[A-Za-z_$][\w$-]*(?:\[\])*(?:\.[A-Za-z_$][\w$-]*(?:\[\])*)*$/;
const referenceSlug = /^[a-z0-9-]+$/;
const sha256 = /^[a-f0-9]{64}$/;

function referenced(document, ref) {
	if (typeof ref !== "string" || !ref.startsWith("#/")) throw new Error("External OpenAPI reference");
	let current = document;
	for (const token of ref.slice(2).split("/")) {
		const key = decodeURIComponent(token).replaceAll("~1", "/").replaceAll("~0", "~");
		if (!current || !Object.hasOwn(current, key)) throw new Error("Unresolved OpenAPI reference " + ref);
		current = current[key];
	}
	if (!current || typeof current !== "object") throw new Error("Invalid OpenAPI reference " + ref);
	return current;
}

function joinVariants(left, right) {
	return left.flatMap(prefix => right.map(suffix => [...prefix, ...suffix]));
}

function variants(document, schema, refs) {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
		throw new Error("Invalid OpenAPI schema");
	}
	const { $ref, allOf, oneOf, anyOf, ...own } = schema;
	const part = Object.keys(own).length || !Object.keys(schema).length ? [{ schema: own, refs }] : [];
	let result = [part];
	if ($ref && !refs.has($ref)) {
		result = joinVariants(result, variants(document, referenced(document, $ref), new Set([...refs, $ref])));
	}
	for (const child of allOf ?? []) result = joinVariants(result, variants(document, child, refs));
	for (const alternatives of [oneOf, anyOf]) {
		if (alternatives) result = joinVariants(result, alternatives.flatMap(child => variants(document, child, refs)));
	}
	return result;
}

const ignoredDescriptions = [
	"This property does not have any effect and will not be returned by GET endpoints",
	"The value of this property is not being used. It can be chosen arbitrarily",
	"This is currently not used, as the master file",
	"This is not implemented yet and will be ignored if provided",
];

function unavailableInput(schema) {
	const description = schema.description?.trim() ?? "";
	return schema.readOnly === true ||
		/^(?:\*\*)?(?:this (?:field|property|value) is )?(?:read[- ]only|response[- ]only)(?:\*\*)?(?:[.!:\n]|$)/i.test(description) ||
		description === "Currently not in use" ||
		ignoredDescriptions.some(clause => description.includes(clause)) ||
		// This response-generated ID lacks the annotation in the Redundant RTMP reference.
		description === "The ID of the created static rtmp ingest point";
}

function collect(document, nodes, prefix, terminal, fields) {
	let branches = [[]];
	for (const { schema, refs } of nodes) {
		branches = joinVariants(branches, variants(document, schema, refs));
	}
	for (const branch of branches) {
		if (!branch.length || branch.some(({ schema }) => unavailableInput(schema))) continue;
		const properties = new Map();
		const items = [];
		for (const { schema, refs } of branch) {
			for (const [name, child] of Object.entries(schema.properties ?? {})) {
				const definitions = properties.get(name) ?? [];
				definitions.push({ schema: child, refs });
				properties.set(name, definitions);
			}
			if (schema.items) items.push({ schema: schema.items, refs });
		}
		if (properties.size) {
			for (const [name, definitions] of properties) {
				const path = prefix ? prefix + "." + name : name;
				collect(document, definitions, path, path, fields);
			}
		} else if (items.length) {
			collect(document, items, prefix + "[]", terminal, fields);
		} else if (terminal) {
			fields.add(terminal);
		}
	}
}

export function requestFields(document, path) {
	const operation = document.paths?.[path]?.post;
	if (!operation) throw new Error("OpenAPI POST path does not match " + path);
	if (!operation.requestBody) return { body: "none", fields: [] };
	const body = operation.requestBody.$ref ? referenced(document, operation.requestBody.$ref) : operation.requestBody;
	const media = Object.values(body.content ?? {});
	if (!media.length || media.some(entry => !entry.schema)) throw new Error("Missing OpenAPI POST request schema");
	const fields = new Set();
	for (const { schema } of media) collect(document, [{ schema, refs: new Set() }], "", "", fields);
	return { body: fields.size ? "named" : "unnamed", fields: [...fields].sort() };
}

export function referenceDocument(markdown) {
	const block = /^# OpenAPI definition\r?\n(?:\r?\n)*(`{3,})json[^\S\r\n]*\r?\n([\s\S]*?)\r?\n\1[^\S\r\n]*\r?$/m.exec(markdown);
	if (!block) throw new Error("Missing OpenAPI definition");
	const document = JSON.parse(block[2]);
	if (!/^3\./.test(document.openapi) || !document.paths) throw new Error("Invalid OpenAPI definition");
	return document;
}

function postOperations(contract) {
	return contract.operations.filter(row => row.httpVerb === "POST").sort((a, b) =>
		a.sdkMethod < b.sdkMethod ? -1 : a.sdkMethod > b.sdkMethod ? 1 : 0,
	);
}

function hasSdkBody(operation) {
	return operation.parameters.some(parameter => parameter.location === "body");
}

export function validatePostInventory(contract, inventory) {
	if (
		inventory.schemaVersion !== 1 ||
		inventory.sdkVersion !== contract.provenance.sdkVersion ||
		inventory.sdkFingerprint !== contract.provenance.sdkFingerprint ||
		!/^\d{4}-\d{2}-\d{2}$/.test(inventory.reviewedAt)
	) {
		throw new Error("OpenAPI POST inventory does not match the SDK contract snapshot");
	}
	const expected = postOperations(contract);
	if (!Array.isArray(inventory.operations) || expected.length !== inventory.operations.length) {
		throw new Error("OpenAPI POST operation denominator mismatch");
	}
	for (const [index, operation] of expected.entries()) {
		const row = inventory.operations[index];
		if (row.sdkMethod !== operation.sdkMethod || row.path !== operation.path) {
			throw new Error("OpenAPI POST operation denominator mismatch at " + operation.sdkMethod);
		}
		if (
			!Array.isArray(row.fields) ||
			row.fields.some((field, i) => typeof field !== "string" || !fieldPath.test(field) || (i > 0 && row.fields[i - 1] >= field))
		) {
			throw new Error("OpenAPI POST fields must be unique, sorted paths for " + operation.sdkMethod);
		}
		const validReference = typeof row.reference === "string" &&
			row.reference.startsWith(referenceRoot) &&
			referenceSlug.test(row.reference.slice(referenceRoot.length)) &&
			sha256.test(row.sha256 ?? "");
		if (row.status === "documented") {
			if (
				!validReference || !bodyTypes.has(row.body) ||
				(row.body === "named") !== (row.fields.length > 0) ||
				(row.body === "none" && hasSdkBody(operation)) ||
				row.reason !== undefined
			) throw new Error("Invalid documented OpenAPI POST reference for " + operation.sdkMethod);
		} else if (row.status === "unavailable") {
			if (
				row.fields.length || row.body !== undefined || !knownUnavailable.has(row.reason) ||
				(row.reason === "no-reference" ? row.reference !== undefined || row.sha256 !== undefined : !validReference)
			) throw new Error("Invalid unavailable OpenAPI POST reference for " + operation.sdkMethod);
		} else {
			throw new Error("Invalid OpenAPI POST evidence status for " + operation.sdkMethod);
		}
	}
}

const slugWord = value => value.toLowerCase().replaceAll(/[^a-z0-9]/g, "");

function defaultSlug(path) {
	const parameters = [...path.matchAll(/\{([^}]+)\}/g)].map(match => slugWord(match[1]));
	const route = slugWord(path.replaceAll(/\{[^}]+\}/g, ""));
	return "post" + route + (parameters.length ? "by" + parameters.join("and") : "");
}

// These publication slugs differ from the operation path. The OpenAPI path must still match.
const aliases = {
	postencodingconfigurationsaudiodolbydigital: "postencodingconfigurationsaudiodd",
	postencodingconfigurationsaudiodolbydigitalplus: "postencodingconfigurationsaudioddplus",
	postencodingencodingsinputstreamscaptionscea608byencodingid: "postencodingencodingsinputstreamscea608byencodingid",
	postencodingencodingsinputstreamscaptionscea708byencodingid: "postencodingencodingsinputstreamscea708byencodingid",
	postencodingencodingsinputstreamssidecardolbyvisionmetadataingestbyencodingid: "postencodingencodingsinputstreamsdolbyvisionmetadataingestbyencodingid",
	postencodingencodingsinputstreamssubtitlesdvbsubtitlebyencodingid: "postencodingencodingsinputstreamsdvbsubtitlebyencodingid",
	postencodingencodingslivechannelstartbyencodingid: "livepostencodingencodingslive247channelstartbyencodingid",
	postencodingencodingslivehdstartbyencodingid: "livepostencodingencodingslivechannelstartbyencodingid",
	postencodingencodingsliveinsertablecontentbyencodingid: "livepostencodingencodingsinsertablecontentbyencodingid",
	postencodingencodingsliveinsertablecontentschedulebyencodingidandcontentid: "livepostencodingencodingsscheduledinsertablecontentbyencodingid",
	postencodingencodingsliveinsertablecontentstopbyencodingid: "livepostencodingencodingsstopinsertedcontent",
	postencodingencodingsliveresetlivemanifesttimeshiftbyencodingid: "livepostencodingencodingsresetlivemanifesttimeshiftbyencodingid",
	postencodingencodingslivescte35cuebyencodingid: "livepostencodingencodingsscte35cuebyencodingid",
	postencodingencodingsmuxingsfmp4drmspekebyencodingidandmuxingid: "postencodingencodingsmuxingsfmp4spekebyencodingidandmuxingid",
	postencodingencodingsmuxingsmp4drmspekebyencodingidandmuxingid: "postencodingencodingsmuxingsmp4spekebyencodingidandmuxingid",
	postencodingencodingsmuxingsprogressivetsdrmfairplaybyencodingidandmuxingid: "postencodingencodingsmuxingstsdrmfairplaybyencodingidandmuxingid-1",
	postencodingencodingsmuxingsprogressivetsdrmspekebyencodingidandmuxingid: "postencodingencodingsmuxingsprogressivetsspekebyencodingidandmuxingid",
	postencodingencodingsmuxingsprogressivetsid3frameidbyencodingidandmuxingid: "postencodingencodingsmuxingsprogressivetstsmuxingid3frameidbyencodingidandmuxingid",
	postencodingencodingsmuxingsprogressivetsid3plaintextbyencodingidandmuxingid: "postencodingencodingsmuxingsprogressivetstsmuxingid3plaintextbyencodingidandmuxingid",
	postencodingencodingsmuxingsprogressivetsid3rawbyencodingidandmuxingid: "postencodingencodingsmuxingsprogressivetstsmuxingid3rawbyencodingidandmuxingid",
	postencodingencodingsmuxingsprogressivewebmdrmspekebyencodingidandmuxingid: "postencodingencodingsmuxingsprogressivewebmspekebyencodingidandmuxingid",
	postencodingencodingsmuxingswebmdrmcencbyencodingidandmuxingid: "postencodingencodingsmuxingswebmdrmcencbyencodingidandwebm",
	postencodingencodingsmuxingswebmdrmspekebyencodingidandmuxingid: "postencodingencodingsmuxingswebmspekebyencodingidandmuxingid",
	postencodingencodingsstreamsburninsubtitlesassabyencodingidandstreamid: "postencodingencodingsstreamssubtitlesassabyencodingidandstreamid",
	postencodingencodingsstreamsburninsubtitlesdvbsubbyencodingidandstreamid: "postencodingencodingsstreamssubtitlesdvbsubbyencodingidandstreamid",
	postencodingencodingsstreamsburninsubtitlessrtbyencodingidandstreamid: "postencodingencodingsstreamssubtitlessrtsubbyencodingidandstreamid",
	postencodingencodingsstreamshdrdolbyvisionbyencodingidandstreamid: "postencodingencodingsstreamsdolbyvisionhdrmetadatabyencodingidandstreamid",
	postencodingencodingsstreamsqcpsnrbyencodingidandstreamid: "activatepsnrstreamqualitymetrics",
	postencodingencodingsstreamswatermarkingnexguardfilemarkerbyencodingidandstreamid: "postencodingencodingsstreamsnexguardfilemarkerbyencodingidandstreamid",
	postencodinginfrastructurestaticips: "postencodinginfrastructurestaticip",
	postencodinglivestandbypoolsactionsacquireencodingbypoolid: "livepostencodinglivestandbypoolsactionsacquireencoding",
	postencodinglivestandbypoolsactionsdeleteerrorencodingsbypoolid: "livepostlivestandbypoolsactionsdeleteerrorencodings",
	postencodinglivestreamkeysactionsunassign: "livepostencodinglivestreamkeysactionsstreamkeyunassign",
	postencodingmanifestshlsmediacustomtagsbymanifestidandmediaid: "postencodingmanifestshlsmediacustomtagbymanifestidandmediaid",
	postencodingmanifestshlsstreamscustomtagsbymanifestidandstreamid: "postencodingmanifestshlsstreamscustomtagbymanifestidandstreamid",
};

async function fetchReference(address) {
	const response = await fetch(address, { signal: AbortSignal.timeout(30_000) });
	if (!response.ok) throw new Error("Official API reference returned " + response.status + " for " + address);
	return response.text();
}

export async function resolvePostReference(operation, candidates, load = fetchReference) {
	const { sdkMethod, path } = operation;
	let unavailable = { sdkMethod, path, status: "unavailable", reason: "no-reference", fields: [] };
	for (const candidate of candidates) {
		const reference = referenceRoot + candidate;
		const markdown = await load(reference + ".md");
		const source = { sdkMethod, path, reference, sha256: createHash("sha256").update(markdown).digest("hex") };
		let reason = "no-request-schema";
		try {
			const document = referenceDocument(markdown);
			if (!document.paths[path]?.post) {
				reason = "no-matching-post";
			} else {
				const body = requestFields(document, path);
				if (body.body !== "none" || !hasSdkBody(operation)) {
					return { ...source, status: "documented", ...body };
				}
			}
		} catch {
			// A successful docs response can still have an unusable operation schema.
		}
		unavailable = { ...source, status: "unavailable", reason, fields: [] };
	}
	return unavailable;
}

async function refresh(contract) {
	const index = await fetchReference(indexReference);
	const slugs = new Set([...index.matchAll(/"slug":"([a-z0-9-]+)"/g)].map(match => match[1]));
	if (!slugs.has("postencodingconfigurationsvideoh264")) throw new Error("Missing public reference index");
	const operations = postOperations(contract);
	const rows = new Array(operations.length);
	let cursor = 0;
	async function next() {
		while (cursor < operations.length) {
			const at = cursor++;
			const operation = operations[at];
			const slug = defaultSlug(operation.path);
			const candidates = [...new Set([aliases[slug], slug, "live" + slug])].filter(value => slugs.has(value));
			rows[at] = await resolvePostReference(operation, candidates);
		}
	}
	await Promise.all(Array.from({ length: 8 }, next));
	return {
		schemaVersion: 1,
		sdkVersion: contract.provenance.sdkVersion,
		sdkFingerprint: contract.provenance.sdkFingerprint,
		reviewedAt: new Date().toISOString().slice(0, 10),
		operations: rows,
	};
}

async function main(mode) {
	if (mode !== "--check" && mode !== "--refresh") throw new Error("Use --check or --refresh");
	const contract = readContracts(fileURLToPath(new URL("contracts.json", data)));
	const inventory = mode === "--refresh" ? await refresh(contract) : JSON.parse(readFileSync(inventoryFile, "utf8"));
	validatePostInventory(contract, inventory);
	if (mode === "--refresh") {
		const require = createRequire(import.meta.url);
		const biome = require.resolve("@biomejs/biome/bin/biome");
		const formatted = execFileSync(process.execPath, [biome, "format", "--stdin-file-path=post-request-fields.json"], {
			encoding: "utf8",
			input: JSON.stringify(inventory),
			maxBuffer: 1024 * 1024,
		});
		writeFileSync(inventoryFile, formatted);
	}
	const documented = inventory.operations.filter(row => row.status === "documented");
	console.log(JSON.stringify({
		sdkVersion: inventory.sdkVersion,
		postOperations: inventory.operations.length,
		documentedOperations: documented.length,
		namedBodyOperations: documented.filter(row => row.body === "named").length,
		unnamedBodyOperations: documented.filter(row => row.body === "unnamed").length,
		writableFields: documented.reduce((total, row) => total + row.fields.length, 0),
	}));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main(process.argv[2]);
}
