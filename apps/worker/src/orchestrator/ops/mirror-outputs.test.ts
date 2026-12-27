import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	type CompiledOperation,
	compileLiveChannel,
	compilePlan,
	encodingPlanSchema,
	liveChannelPlanSchema,
	liveMirrorAccess,
	validateLiveChannel,
} from "@bitovp/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ExecutorContext, executeStep } from "../executor";
import { createBitmovinSdkOps } from "../sdk-ops";
import { destinationOf, MissingRefError } from "./exec-shared";
import { outputs } from "./shared";

afterEach(() => vi.unstubAllGlobals());

it.each([
	["AZURE", undefined, undefined],
	["AZURE", "PUBLIC_READ", undefined],
	["SFTP", undefined, undefined],
	["AKAMAI_NETSTORAGE", undefined, undefined],
	["S3", "PUBLIC_READ", "PUBLIC_READ"],
	["S3_ROLE_BASED", undefined, "PRIVATE"],
	["S3_ROLE_BASED", "PUBLIC_READ", "PUBLIC_READ"],
] as const)("keeps mirrors private with primary %s and declared ACL %s", async (kind, declaredAcl, primaryAcl) => {
	const plan = encodingPlanSchema.parse(
		JSON.parse(
			readFileSync(
				resolve(
					__dirname,
					"../../../../../packages/core/src/plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json",
				),
				"utf8",
			),
		),
	);
	const prior = plan.outputs[0];
	if (!prior) throw new Error("Missing primary fixture");
	plan.outputs = [
		{
			key: "origin",
			kind,
			name: "Primary",
			credentialId: prior.credentialId,
			...(kind === "AZURE"
				? { container: "primary" }
				: kind === "S3" || kind === "S3_ROLE_BASED"
					? { bucket: "primary" }
					: {}),
		},
		{
			kind: "S3_ROLE_BASED",
			key: "mirror",
			name: "Mirror",
			credentialId: prior.credentialId,
			bucket: "private-mirror",
		},
	] as typeof plan.outputs;
	plan.deliveryMirrors = [{ outputKey: "mirror" }];
	for (const { destination } of [...plan.muxings, ...plan.manifests]) {
		if (!destination) continue;
		if (declaredAcl) destination.acl = declaredAcl;
		else delete destination.acl;
	}
	const calls: { kind: string; outputs: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			const target = new URL(url);
			if (
				init.method === "GET" &&
				target.pathname === "/v1/encoding/manifests/hls"
			) {
				return Response.json({
					data: { result: { items: [], totalCount: 0 } },
				});
			}
			expect(init.method).toBe("POST");
			const wire = JSON.parse(String(init.body));
			calls.push({ kind: target.pathname, outputs: wire.outputs });
			return Response.json({ data: { result: { id: "wire-resource" } } });
		}),
	);
	const operations = compilePlan(encodingPlanSchema.parse(plan));
	const sdk = createBitmovinSdkOps({ apiKey: "fixture-only" }, async () => {});
	const context: ExecutorContext = {
		sdk,
		ids: new Map(operations.map(({ step }) => [step, `id-${step}`])),
		resolveCredential: vi.fn(),
		poll: { intervalMs: 1, timeoutMs: 1, sleep: async () => {} },
	};
	for (const opKind of ["CREATE_MUXING_FMP4", "CREATE_MANIFEST_HLS"] as const) {
		const step = operations.find((op) => op.kind === opKind);
		if (!step) throw new Error(`Missing ${opKind} fixture`);
		await executeStep(step, context);
	}
	expect(calls.map(({ kind }) => kind)).toEqual([
		"/v1/encoding/encodings/id-encoding/muxings/fmp4",
		"/v1/encoding/manifests/hls",
	]);
	for (const call of calls) {
		expect(call.outputs).toEqual([
			{
				outputId: "id-output:origin",
				outputPath: expect.any(String),
				...(primaryAcl ? { acl: [{ permission: primaryAcl }] } : {}),
			},
			{
				outputId: "id-output:mirror",
				outputPath: expect.any(String),
				acl: [{ permission: "PRIVATE" }],
			},
		]);
	}
});

/**
 *  — the two halves of the mirror fan-out, tested at their seam:
 * `destinationOf` RESOLVES `refs.mirrorOutputIds` (fail-loud on a missing
 * ref, absent key stays absent), and `outputs` EXPANDS one EncodingOutput
 * per mirror at the SAME path and acl. Everything between the two is
 * signature-identical pass-through, which is the design.
 */

function op(refs: CompiledOperation["refs"]): CompiledOperation {
	return {
		step: "muxing:v",
		kind: "CREATE_MUXING_FMP4",
		payload: { outputPath: "out/video/720p", acl: "PUBLIC_READ" },
		refs,
	} as CompiledOperation;
}

function ctx(ids: Record<string, string>): ExecutorContext {
	return { ids: new Map(Object.entries(ids)) } as ExecutorContext;
}

describe("destinationOf mirror resolution (ledger #115)", () => {
	it("resolves mirrorOutputIds beside the primary", () => {
		const destination = destinationOf(
			op({
				outputId: "output:origin",
				mirrorOutputIds: ["output:m1", "output:m2"],
			}),
			ctx({
				"output:origin": "id-origin",
				"output:m1": "id-m1",
				"output:m2": "id-m2",
			}),
		);
		expect(destination).toMatchObject({
			outputId: "id-origin",
			outputPath: "out/video/720p",
			mirrorOutputIds: ["id-m1", "id-m2"],
		});
	});

	it("a plan without mirrors keeps the pre-#115 shape — no mirrors key at all", () => {
		const destination = destinationOf(
			op({ outputId: "output:origin" }),
			ctx({ "output:origin": "id-origin" }),
		);
		expect(destination).toBeDefined();
		expect(destination && "mirrorOutputIds" in destination).toBe(false);
	});

	it("an unresolvable mirror ref fails LOUD, not silently single-output", () => {
		expect(() =>
			destinationOf(
				op({ outputId: "output:origin", mirrorOutputIds: ["output:ghost"] }),
				ctx({ "output:origin": "id-origin" }),
			),
		).toThrow(MissingRefError);
	});
});

it("matches the reviewed S3 access on the SDK outputs for Live video, audio, DVB, DRM, HLS and DASH", () => {
	const base = liveChannelPlanSchema.parse(
		JSON.parse(
			readFileSync(
				resolve(
					__dirname,
					"../../../../../packages/core/src/live/__fixtures__/live-srt-listener.plan.json",
				),
				"utf8",
			),
		),
	);
	const origin = base.outputs[0];
	const muxing = base.muxings[0];
	if (origin?.kind !== "S3" || !muxing) throw new Error("missing SRT fixture");
	for (const m of [...base.muxings, ...base.liveManifests])
		if (m.destination) m.destination.acl = "PUBLIC_READ";
	const plan = liveChannelPlanSchema.parse({
		...base,
		outputs: [
			...base.outputs,
			{ ...origin, key: "c", bucket: "private-c" },
			{ ...origin, key: "d", bucket: "public-d" },
		],
		deliveryMirrors: [{ outputKey: "d" }, { outputKey: "c", acl: "PRIVATE" }],
		dvbSubtitles: [
			{
				key: "jpn",
				position: 2,
				inputPath: "/",
				language: "ja",
				label: "Japanese",
				packaging: "CHUNKED_TEXT",
				segmentLength: 6,
				destination: {
					outputKey: "origin",
					path: "output/live-srt-listener/subtitles/jpn",
					acl: "PUBLIC_READ",
				},
			},
		],
		drm: [
			{
				key: "protected",
				kind: "CENC",
				kid: "a".repeat(32),
				muxingKey: muxing.key,
				credentialId: "00000000-0000-4000-8000-000000000008",
				destination: {
					outputKey: "origin",
					path: "output/live-srt-listener/encrypted",
					acl: "PUBLIC_READ",
				},
			},
		],
	});
	expect(
		validateLiveChannel(plan).filter((issue) => issue.level === "error"),
	).toEqual([]);
	const ops = compileLiveChannel(plan);
	const expected = liveMirrorAccess(plan, ops);
	expect(expected.requiresConfirmation).toBe(true);
	const writes = ops.filter((op) => op.refs.outputId);
	expect(writes.map((op) => op.step)).toEqual(
		expect.arrayContaining([
			"muxing:v720",
			"muxing:a128",
			"dvb:jpn:muxing",
			"drm:protected",
			"manifest:hls",
			"manifest:dash",
		]),
	);
	for (const op of writes) {
		const wire = JSON.parse(
			JSON.stringify(
				outputs(
					destinationOf(
						op,
						ctx({
							"output:origin": "origin",
							"output:c": "c",
							"output:d": "d",
						}),
					),
				),
			),
		);
		expect(wire).toEqual(
			expected.writes
				.filter((w) => w.step === op.step)
				.map((w) => ({
					outputId: w.key,
					outputPath: w.path,
					acl: [{ permission: w.acl }],
				})),
		);
		expect(wire).toContainEqual(
			expect.objectContaining({
				outputId: "c",
				acl: [{ permission: "PRIVATE" }],
			}),
		);
		expect(wire).toContainEqual(
			expect.objectContaining({
				outputId: "d",
				acl: [{ permission: "PUBLIC_READ" }],
			}),
		);
	}
});

describe("outputs() mirror expansion (ledger #115)", () => {
	it.each([
		"origin",
		"mirror-1",
	])("serializes compiled Live root paths without erasing / or the MSL empty path (%s primary)", (primary) => {
		const plan = liveChannelPlanSchema.parse(
			JSON.parse(
				readFileSync(
					resolve(
						__dirname,
						"../../../../../packages/core/src/live/__fixtures__/live-akamai-msl-storage.plan.json",
					),
					"utf8",
				),
			),
		);
		const mirror = primary === "origin" ? "mirror-1" : "origin";
		plan.deliveryMirrors = [{ outputKey: mirror }];
		for (const manifest of plan.liveManifests)
			manifest.destination = {
				outputKey: primary,
				path: "",
				acl: "PUBLIC_READ",
			};
		const manifests = compileLiveChannel(plan).filter((op) =>
			op.kind.startsWith("CREATE_MANIFEST_"),
		);
		expect(manifests).toHaveLength(2);
		for (const manifest of manifests) {
			const wire = JSON.parse(
				JSON.stringify(
					outputs(
						destinationOf(
							manifest,
							ctx({
								"output:origin": "id-storage",
								"output:mirror-1": "id-msl",
							}),
						),
					),
				),
			);
			expect(wire).toEqual([
				{
					outputId: primary === "origin" ? "id-storage" : "id-msl",
					outputPath: primary === "origin" ? "/" : "",
					acl: [{ permission: "PUBLIC_READ" }],
				},
				{
					outputId: mirror === "origin" ? "id-storage" : "id-msl",
					outputPath: mirror === "origin" ? "/" : "",
					acl: [{ permission: "PUBLIC_READ" }],
				},
			]);
		}
	});

	it("expands primary + one EncodingOutput per mirror, same path and acl", () => {
		const result = outputs({
			outputId: "id-origin",
			outputPath: "out/video/720p",
			acl: "PUBLIC_READ",
			mirrorOutputIds: ["id-m1", "id-m2"],
		});
		expect(result).toHaveLength(3);
		expect(result?.map((o) => o.outputId)).toEqual([
			"id-origin",
			"id-m1",
			"id-m2",
		]);
		for (const entry of result ?? []) {
			expect(entry.outputPath).toBe("out/video/720p");
			expect(entry.acl?.[0]?.permission).toBe("PUBLIC_READ");
		}
	});

	it("no mirrors → exactly one output (the pre-#115 contract)", () => {
		const result = outputs({
			outputId: "id-origin",
			outputPath: "out/video/720p",
		});
		expect(result).toHaveLength(1);
	});
});

describe("per-mirror output paths (ledger #220 — an MSL mirror's manifest form)", () => {
	function manifestOp(
		payload: Record<string, unknown>,
		refs: CompiledOperation["refs"],
	): CompiledOperation {
		return {
			step: "manifest:hls",
			kind: "CREATE_MANIFEST_HLS",
			payload,
			refs,
		} as CompiledOperation;
	}
	const ids = ctx({
		"output:origin": "id-origin",
		"output:m1": "id-m1",
		"output:m2": "id-m2",
	});
	it("rides the payload aligned with the mirror refs and reaches the facade's EncodingOutput per mirror", () => {
		const destination = destinationOf(
			manifestOp(
				{
					outputPath: "output/x",
					mirrorOutputPaths: ["/output/x/", undefined],
				},
				{
					outputId: "output:origin",
					mirrorOutputIds: ["output:m1", "output:m2"],
				},
			),
			ids,
		);
		expect(destination?.mirrorOutputPaths).toEqual(["/output/x/", "output/x"]);
		const wire = outputs(destination) ?? [];
		expect(wire.map((o) => [o.outputId, o.outputPath])).toEqual([
			["id-origin", "output/x"],
			["id-m1", "/output/x/"],
			["id-m2", "output/x"],
		]);
	});
	it("absent, every mirror shares the primary's path (the #115 shape)", () => {
		const destination = destinationOf(
			manifestOp(
				{ outputPath: "output/x" },
				{ outputId: "output:origin", mirrorOutputIds: ["output:m1"] },
			),
			ids,
		);
		expect(destination).not.toHaveProperty("mirrorOutputPaths");
		expect((outputs(destination) ?? []).map((o) => o.outputPath)).toEqual([
			"output/x",
			"output/x",
		]);
	});
});
