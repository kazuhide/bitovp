import assert from "node:assert/strict";
import { test } from "node:test";
import { requestFields, referenceDocument, validatePostInventory } from "./api-coverage-post-schema.mjs";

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
	const markdown = `# Create item\n\n# OpenAPI definition\n\n\`\`\`json\n${JSON.stringify(schema, null, 2)}\n\`\`\`\n`;
	assert.deepEqual(referenceDocument(markdown), schema);
	assert.throws(() => referenceDocument("# Page not found"), /OpenAPI definition/);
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
