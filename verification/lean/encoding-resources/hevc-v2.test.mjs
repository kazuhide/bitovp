import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { test } from "node:test";

// This CI suite installs the web workspace and its dependencies only.
const web = createRequire(
	new URL("../../../apps/web/package.json", import.meta.url),
);
const fc = web("fast-check");
const { require: load } = web("tsx/cjs/api");
const planModule = (name) =>
	load(`../../../packages/core/src/plan/${name}.ts`, import.meta.url);
const { submitEncodingJob } = planModule("submit");
const { curlForStep } = planModule("curl-from-step");
const base = planModule("test-support").loadPlan("fixed-bitrate-hls-on-aws");
const accountId = "00000000-0000-4000-8000-0000000000aa";

function makePlan(r, qp) {
	const encodingKey = r.sibling ? "main" : undefined;
	const hevcV2 = {};
	if (r.useEncoderDefault !== null)
		hevcV2.useEncoderDefault = r.useEncoderDefault;
	if (r.bcfVersion !== null) hevcV2.bcfVersion = r.bcfVersion;
	return {
		...base,
		bitmovin: { ...base.bitmovin, accountId, encoderVersion: r.encoderVersion },
		internal: { hevcV2 },
		generation: { timing: "POST_ENCODING", encodingMode: r.start ?? undefined },
		encodings: r.sibling
			? [{ key: encodingKey, name: "video", encoderVersion: r.sibling }]
			: undefined,
		ingest: base.ingest.map((input) => ({ ...input, encodingKey })),
		renditions: base.renditions.map((row) =>
			row.codec !== "H264"
				? { ...row, encodingKey }
				: {
						key: row.key,
						ingestKey: row.ingestKey,
						encodingKey,
						codec: "H265",
						encodingMode: r.codec ?? undefined,
						...(qp === undefined
							? { height: row.height, bitrate: row.bitrate }
							: { mode: "PER_TITLE_TEMPLATE", height: null, bitrate: null }),
					},
		),
		...(qp === undefined
			? {}
			: {
					perTitle: {
						h265V2Configuration: {
							autoRepresentations: {},
							targetQualityQp: qp,
						},
					},
					muxings: base.muxings.map((m) => ({
						...m,
						destination: {
							...m.destination,
							path: m.streamKey.startsWith("v")
								? `${m.destination.path}/{height}_{bitrate}_{uuid}/`
								: m.destination.path,
						},
					})),
				}),
	};
}

async function check({ request: r, admitted, header }, qp) {
	let log;
	let enqueued = false;
	const result = await submitEncodingJob(makePlan(r, qp), {
		internalHevcV2AccountId: r.authorized ? accountId : undefined,
		validationOptions: {},
		loadAccountDefaults: async () => ({ defaults: {} }),
		recordEgress: async () => {},
		createJob: async ({ stepLog }) => {
			log = stepLog;
			return { id: "fixture" };
		},
		enqueue: async () => {
			enqueued = true;
		},
	});
	if (result.ok !== admitted)
		assert.fail(JSON.stringify({ r, admitted, result }));
	assert.equal(enqueued, admitted);
	assert.equal(log !== undefined, admitted);
	if (!admitted) return;
	const creates = log.filter(
		({ kind }) => kind === "CREATE_ENCODING" || kind === "CREATE_CODEC_H265",
	);
	assert.deepEqual(
		creates.map((e) => e.kind),
		["CREATE_ENCODING", "CREATE_CODEC_H265", "CREATE_CODEC_H265"],
	);
	for (const entry of creates) {
		const { payload } = entry;
		assert.equal(Object.hasOwn(payload, "bcfVersion"), header !== null);
		assert.equal(payload.bcfVersion, header ?? undefined);
		assert.ok(!Object.hasOwn(payload, "useEncoderDefault"));
		const curl = curlForStep({ ...entry, request: { ...payload, refs: {} } });
		assert.equal(curl.ok, true);
		assert.equal(
			curl.command.includes("X-BITMOVIN-BCF-VERSION"),
			header !== null,
		);
		if (header !== null)
			assert.ok(curl.command.includes(`X-BITMOVIN-BCF-VERSION: ${header}`));
		if (entry.kind === "CREATE_ENCODING")
			assert.equal(payload.encoderVersion, r.sibling ?? r.encoderVersion);
		else {
			assert.equal(payload.encodingMode, "SMART_PASS");
			assert.match(curl.command, /\/video\/h265v2/);
		}
	}
	const start = log.find(({ kind }) => kind === "START_ENCODING").payload;
	assert.ok(!Object.hasOwn(start, "encodingMode"));
	assert.equal(start.perTitle?.h265V2Configuration?.targetQualityQp, qp);
}

test("HEVCv2 admission, compiled modes and BCF overrides agree with Lean", async (t) => {
	const cases = JSON.parse(
		execFileSync("lean", ["-DwarningAsError=true", "--run", "HevcV2.lean"], {
			cwd: new URL(".", import.meta.url),
			encoding: "utf8",
		}),
	);
	assert.equal(cases.length, 1728);
	for (const row of cases) await check(row);
	const singles = cases.filter(
		({ request, admitted }) => admitted && request.sibling === null,
	);
	assert.equal(singles.length, 10);
	for (const row of singles) await check(row, 18);
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom(...singles),
			fc.nat(),
			fc.integer({ min: 0, max: 51 }),
			async (row, suffix, qp) => {
				// Substituting another syntactically valid BCF tag preserves its exact value.
				const tag = row.header === null ? null : `v2.325.0-${suffix}-test`;
				await check(
					{ ...row, request: { ...row.request, bcfVersion: tag }, header: tag },
					qp,
				);
			},
		),
		{ seed: 300, numRuns: 100 },
	);
	t.diagnostic(
		`${cases.length} Lean cases, ${singles.length} Per-Title QP 18 and 100 generated Per-Title checks`,
	);
});
