import assert from "node:assert/strict";
import { test } from "node:test";
import { requestFields, referenceDocument, resolvePostReference, validatePostInventory } from "./api-coverage-post-schema.mjs";

const ref = name => ({ $ref: `#/components/schemas/${name}` });
const property = { type: "string" };
const object = properties => ({ type: "object", properties });
const path = "/encoding/items/{item_id}";
const reference = "https://developer.bitmovin.com/encoding/reference/postencodingitemsbyitemid";
const sha256 = "a".repeat(64);
const sdkMethod = "encoding.items.create";
const fingerprint = "b".repeat(64);

function document(schema, schemas = {}) {
	return {
		openapi: "3.0.1",
		paths: {
			[path]: {
				post: {
					requestBody: { content: { "application/json": { schema } } },
					responses: { 201: { content: { "application/json": { schema: object({ ownerId: property }) } } } },
				},
			},
		},
		components: { schemas },
	};
}

test("extracts named writable leaves from a matched POST request including inherited objects and arrays", () => {
	const settings = document(ref("Child"), {
		Base: object({
			id: { ...property, readOnly: true },
			name: property,
			readOnlyBranch: { ...object({ value: property }), readOnly: true },
			labels: { type: "array", items: property },
			customData: { type: "object", additionalProperties: true },
			result: { ...property, description: "Response only. The service computes this value." },
			ingestPoint: object({
				id: { ...property, description: "The ID of the created static rtmp ingest point\n" },
				name: property,
			}),
			unrelated: { ...property, description: "URL of read-only storage to use for incoming content." },
		}),
		Child: {
			allOf: [
				ref("Base"),
				object({
					outputs: {
						type: "array",
						items: object({ outputId: property, providerTimestamp: { ...property, readOnly: true } }),
					},
					metrics: object({ startedAt: { ...property, readOnly: true } }),
					serverValue: { allOf: [{ ...property, readOnly: true }, property] },
				}),
			],
		},
	});
	assert.deepEqual(requestFields(settings, path), {
		body: "named",
		fields: ["customData", "ingestPoint.name", "labels", "name", "outputs[].outputId", "unrelated"],
	});
});

test("merges alternative request shapes and counts terminal array and map controls once", () => {
	const request = document({
		type: "array",
		items: {
			oneOf: [
				object({
					value: property,
					name: property,
					shared: { ...property, readOnly: true },
				}),
				object({ shared: property, value: property, map: { additionalProperties: property } }),
			],
		},
	});
	assert.deepEqual(requestFields(request, path), {
		body: "named",
		fields: ["[].map", "[].name", "[].shared", "[].value"],
	});
});

test("counts named unconstrained settings and arrays with unconstrained items", () => {
	const request = document(object({ customData: {}, tags: { type: "array", items: {} } }));
	assert.deepEqual(requestFields(request, path), { body: "named", fields: ["customData", "tags"] });
	assert.deepEqual(requestFields(document({}), path), { body: "unnamed", fields: [] });
});

test("excludes documented no-effect fields but keeps conditional settings and effective ACL permissions", () => {
	const acl = {
		type: "array",
		items: object({
			scope: { ...property, description: "Deprecation notice: The value of this property is not being used. It can be chosen arbitrarily or not set at all" },
			permission: property,
		}),
	};
	const request = document(object({
		acl: { ...acl, description: "Deprecation notice: This property does not have any effect and will not be returned by GET endpoints" },
		outputs: { type: "array", items: object({ acl }) },
		hlsManifestInterval: { ...property, description: "Interval in seconds. This is currently not used, as the master file will always be uploaded." },
		ingestPoints: { ...acl, description: "Note: This is not implemented yet and will be ignored if provided." },
		version: { ...property, description: "Currently not in use" },
		maxLevel: { ...property, description: "Has no effect when autoLevelSetup is disabled." },
	}));
	assert.deepEqual(requestFields(request, path), { body: "named", fields: ["maxLevel", "outputs[].acl[].permission"] });
});

test("distinguishes no body, opaque request data, and invalid request evidence", () => {
	const withoutBody = { openapi: "3.0.1", paths: { [path]: { post: {} } } };
	assert.deepEqual(requestFields(withoutBody, path), { body: "none", fields: [] });
	assert.deepEqual(requestFields(document({ type: "object" }), path), { body: "unnamed", fields: [] });
	assert.deepEqual(requestFields(document({ type: "string" }), path), { body: "unnamed", fields: [] });
	assert.throws(() => requestFields(document(ref("Missing")), path), /Unresolved OpenAPI reference/);
	assert.throws(() => requestFields(document({}), "/encoding/other"), /POST path/);
});

test("handles recursive input shapes and read-only overrides from allOf", () => {
	const request = document(ref("Condition"), {
		Condition: {
			allOf: [
				object({
					source: property,
					name: property,
					children: { type: "array", items: ref("Condition") },
				}),
				object({ source: { readOnly: true } }),
			],
		},
	});
	assert.deepEqual(requestFields(request, path), { body: "named", fields: ["name"] });
});

test("accepts the official Markdown OpenAPI block and rejects a missing definition", () => {
	const schema = document(object({ name: property }));
	for (const width of [3, 4]) {
		const fence = String.fromCharCode(96).repeat(width);
		const markdown = `# Create item\n\n# OpenAPI definition\n\n${fence}json\n${JSON.stringify(schema, null, 2)}\n${fence}\n`;
		assert.deepEqual(referenceDocument(markdown), schema);
	}
	assert.throws(() => referenceDocument("# Page not found"), /OpenAPI definition/);
});

test("tries the next official reference after an incomplete definition", async () => {
	const withNoSchema = document(property);
	delete withNoSchema.paths[path].post.requestBody.content["application/json"].schema;
	const markdown = schema => `# OpenAPI definition\n\n\`\`\`json\n${JSON.stringify(schema)}\n\`\`\`\n`;
	const pages = {
		postencodingitems: "# Reference page without a definition",
		postencodingitemsbyitemid: markdown(withNoSchema),
		livepostencodingitemsbyitemid: markdown(document(object({ name: property }))),
	};
	const operation = { sdkMethod, path, parameters: [{ location: "body" }] };
	const load = async url => pages[url.split("/").pop().replace(".md", "")];
	const resolved = await resolvePostReference(operation, Object.keys(pages), load);
	assert.equal(resolved.status, "documented");
	assert.deepEqual(resolved.fields, ["name"]);
	assert.match(resolved.reference, /livepostencodingitemsbyitemid$/);
	const missing = await resolvePostReference(operation, Object.keys(pages).slice(0, 2), load);
	assert.equal(missing.status, "unavailable");
	assert.equal(missing.reason, "no-request-schema");
	assert.deepEqual(missing.fields, []);
});

test("requires exactly one evidence row per SDK POST and never treats unavailable fields as known", () => {
	const contract = {
		provenance: { sdkVersion: "1.2.3", sdkFingerprint: fingerprint },
		operations: [{ sdkMethod, path, httpVerb: "POST", parameters: [{ location: "body" }] }],
	};
	const row = { sdkMethod, path, reference, sha256, status: "documented", body: "named", fields: ["name"] };
	const inventory = {
		schemaVersion: 1,
		sdkVersion: "1.2.3",
		sdkFingerprint: fingerprint,
		reviewedAt: "2026-11-29",
		operations: [row],
	};
	assert.doesNotThrow(() => validatePostInventory(contract, inventory));
	assert.throws(() => validatePostInventory(contract, { ...inventory, operations: [] }), /denominator/);
	assert.throws(
		() => validatePostInventory(contract, { ...inventory, operations: [{ ...row, status: "unavailable" }] }),
		/unavailable/,
	);
	assert.throws(
		() => validatePostInventory(contract, { ...inventory, operations: [{ ...row, fields: ["name", "name"] }] }),
		/unique/,
	);
});
