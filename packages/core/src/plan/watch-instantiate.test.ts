import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { providersForIoKind } from "../credentials/io-kind-providers";
import { compilePlan } from "./compiler";
import { encodingPlanSchema, planInputSchema } from "./schema";
import {
	instantiateWatchPlan,
	isWatchSubstitutableInputKind,
	renderWatchOutputPrefix,
	watchReplayDestinations,
	watchRuleGraphCycleIssues,
	watchSelfIntersectionIssues,
	watchTemplateIssues,
} from "./watch-instantiate";

/**
 *  PR2 — instantiation over a REAL golden preset body (the
 * ladder-panel lesson): substitution targets, the structural destination
 * rebase (every outputKey+path shape in the plan, not an enumerated
 * list), template rendering, and the exactly-one-input refusal.
 */

const TEMPLATE = JSON.parse(
	readFileSync(
		join(
			__dirname,
			"__fixtures__/fixed-bitrate-dash-hls-streamcondition-on-aws.plan.json",
		),
		"utf8",
	),
) as Record<string, unknown> & {
	bitmovin: Record<string, unknown>;
	inputs: unknown[];
};
// Presets carry account-less bodies; instantiation must survive that and
// the submit pipeline later refuses account-less plans on its own.
const ACCOUNT_ID = "00000000-0000-4000-8000-0000000000ab";
TEMPLATE.bitmovin = { ...TEMPLATE.bitmovin, accountId: ACCOUNT_ID };

const RULE = {
	name: "mezzanine-drop",
	bucket: "customer-hot-folder",
	prefix: "drops/",
	credentialId: "00000000-0000-4000-8000-0000000000cd",
	outputPrefixTemplate: "watch/{rule}/{date}/{basename}-{uuid}",
	labels: ["mezz"],
};
const NOW = new Date("2026-08-13T12:00:00Z");
const UUID = "0f0f0f0f";

function instantiate(objectKey = "drops/show-101.mp4") {
	return instantiateWatchPlan({
		presetBody: TEMPLATE,
		objectKey,
		rule: RULE,
		now: NOW,
		uuid: UUID,
	});
}

describe("renderWatchOutputPrefix", () => {
	it("renders every documented token", () => {
		expect(
			renderWatchOutputPrefix("out/{rule}/{date}/{basename}.{ext}/{uuid}", {
				objectKey: "a/b/Show.Episode.MXF",
				ruleName: "r1",
				now: NOW,
				uuid: "u-1",
			}),
		).toBe("out/r1/2026-08-13/Show.Episode.mxf/u-1");
	});

	it("an extensionless key keeps its whole name and an empty ext", () => {
		expect(
			renderWatchOutputPrefix("{basename}/{ext}", {
				objectKey: "raw/master",
				ruleName: "r",
				now: NOW,
				uuid: "u",
			}),
		).toBe("master");
	});
});

describe("instantiateWatchPlan", () => {
	it.each([
		["AC3", "PLAN_RETIRED_AUDIO_CODEC"],
		["EAC3", "PLAN_RETIRED_AUDIO_CODEC"],
		["SFTP", "PLAN_RETIRED_OUTPUT"],
		["VOD_HIGH_SPEED", "NOT_A_PLAN"],
	] as const)("rejects %s both before saving and before binding a discovered file", (option, code) => {
		const plan = encodingPlanSchema.parse(TEMPLATE);
		if (option === "SFTP") {
			plan.outputs = [
				{
					key: "origin",
					kind: "SFTP",
					credentialId: RULE.credentialId,
					name: "Legacy output",
				},
			];
		} else if (option === "VOD_HIGH_SPEED") {
			const first = plan.renditions[0];
			if (!first) throw new Error("Missing H264 rendition");
			Object.assign(first, { presetConfiguration: option });
		} else {
			for (const rendition of plan.renditions)
				if (rendition.codec === "AAC")
					Object.assign(rendition, { codec: option });
		}
		expect(watchTemplateIssues(plan)).toMatchObject([{ code }]);
		expect(
			instantiateWatchPlan({
				presetBody: plan,
				objectKey: "drops/new.mov",
				rule: RULE,
				now: NOW,
				uuid: UUID,
			}),
		).toMatchObject({ ok: false, issues: [{ code }] });
	});

	it("refuses fixed HDR10+ video and JSON when a watch discovery only replaces ingest", () => {
		const template = {
			...TEMPLATE,
			hdr10PlusStreams: [
				{
					key: "sidecar",
					inputKey: "main",
					videoInputPath: "old.mov",
					metadataInputPath: "old.json",
				},
			],
		};
		expect(watchTemplateIssues(template)).toMatchObject([
			{ code: "HDR10_PLUS_SIDECAR" },
		]);
		expect(
			instantiateWatchPlan({
				presetBody: template,
				objectKey: "new.mov",
				rule: RULE,
				now: NOW,
				uuid: UUID,
			}),
		).toMatchObject({ ok: false, issues: [{ code: "HDR10_PLUS_SIDECAR" }] });
	});
	it("substitutes the input, every ingest path, the name and the labels", () => {
		const result = instantiate();
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.plan.inputs[0]).toMatchObject({
			bucket: "customer-hot-folder",
			credentialId: RULE.credentialId,
		});
		for (const stream of result.plan.ingest) {
			expect(stream.inputPath).toBe("drops/show-101.mp4");
		}
		expect(result.plan.name).toBe("show-101.mp4");
		expect(result.plan.bitmovin.labels).toEqual([
			"mezz",
			"watch:mezzanine-drop",
		]);
	});

	it("REBASES every destination path under the rendered prefix — structurally", () => {
		const result = instantiate();
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		const prefix = `watch/mezzanine-drop/2026-08-13/show-101-${UUID}`;
		expect(result.outputPrefix).toBe(prefix);
		// Walk the INSTANTIATED plan the same structural way and demand
		// every destination now starts with the prefix — zero exceptions,
		// so a site the rebase missed fails here by construction.
		const destinations: string[] = [];
		const walk = (node: unknown) => {
			if (Array.isArray(node)) {
				for (const item of node) {
					walk(item);
				}
				return;
			}
			if (typeof node !== "object" || node === null) {
				return;
			}
			const record = node as Record<string, unknown>;
			if (
				typeof record.outputKey === "string" &&
				typeof record.path === "string"
			) {
				destinations.push(record.path);
			}
			for (const value of Object.values(record)) {
				walk(value);
			}
		};
		walk(result.plan);
		expect(destinations.length).toBeGreaterThan(2);
		for (const path of destinations) {
			expect(path.startsWith(`${prefix}/`)).toBe(true);
		}
	});

	it("the instantiated plan COMPILES — substitution cannot mint a dud", () => {
		const result = instantiate();
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(compilePlan(result.plan).length).toBeGreaterThan(5);
		}
	});

	it("a changed object key changes ONLY the expected fields", () => {
		const a = instantiate("drops/a.mp4");
		const b = instantiate("drops/b.mp4");
		if (!(a.ok && b.ok)) {
			throw new Error("both must instantiate");
		}
		expect(a.plan.name).toBe("a.mp4");
		expect(b.plan.name).toBe("b.mp4");
		expect(a.plan.ingest[0]?.inputPath).toBe("drops/a.mp4");
		expect(b.plan.ingest[0]?.inputPath).toBe("drops/b.mp4");
	});

	it("refuses a multi-input template (no unambiguous substitution target)", () => {
		const twoInputs = {
			...TEMPLATE,
			inputs: [
				...(TEMPLATE.inputs as object[]),
				{
					key: "second",
					kind: "S3",
					credentialId: RULE.credentialId,
					bucket: "other",
				},
			],
		};
		const issues = watchTemplateIssues(twoInputs);
		expect(issues).toHaveLength(1);
		expect(issues[0]).toMatchObject({ code: "INPUT_COUNT" });
		const result = instantiateWatchPlan({
			presetBody: twoInputs,
			objectKey: "x.mp4",
			rule: RULE,
			now: NOW,
			uuid: UUID,
		});
		expect(result.ok).toBe(false);
	});

	it("refuses a non-plan body", () => {
		expect(watchTemplateIssues({ nope: 1 })).toMatchObject([
			{ code: "NOT_A_PLAN" },
		]);
	});
});

/**
 * a rule whose preset writes back into the folder
 * it watches. The sweep enumerates the watched prefix recursively, so the
 * encoder's own outputs are discovered as new sources and encoded again; the
 * uniquifying token in outputPrefixTemplate means each generation gets a fresh
 * prefix, so nothing overwrites and the loop multiplies instead of converging.
 * Every generation is billable and nothing bounded the total.
 */
describe("watchSelfIntersectionIssues", () => {
	const outBucket = (plan: Record<string, unknown>, patch: object) => ({
		...plan,
		outputs: (plan.outputs as Record<string, unknown>[]).map((o) => ({
			...o,
			...patch,
		})),
	});

	it("refuses outputs that land in the watched bucket under the watched prefix", () => {
		const rule = {
			credentialId: RULE.credentialId,
			bucket: RULE.bucket,
			prefix: "drops",
			outputPrefixTemplate: "drops/out/{basename}-{uuid}",
		};
		const preset = outBucket(TEMPLATE, {
			credentialId: RULE.credentialId,
			bucket: RULE.bucket,
		});
		const issues = watchSelfIntersectionIssues(preset, rule);
		expect(issues.length).toBeGreaterThan(0);
		expect(issues[0]).toMatchObject({ code: "SELF_INTERSECTION" });
	});

	const azureTemplate = {
		...TEMPLATE,
		inputs: [
			{
				key: "main",
				kind: "AZURE",
				container: "source",
				credentialId: RULE.credentialId,
			},
		],
		outputs: [
			{
				key: "origin",
				kind: "AZURE",
				container: RULE.bucket,
				credentialId: ACCOUNT_ID,
			},
		],
	};
	const azureRule = {
		...RULE,
		prefix: "in",
		outputPrefixTemplate: "in-out/{uuid}",
		azureAccountName: "sourceacct",
	};

	it("does not substitute a watch account for a different pinned Azure input", () => {
		const presetBody = {
			...azureTemplate,
			inputs: [
				{ ...azureTemplate.inputs[0], expectedAccountName: "lockedacct" },
			],
		};
		const rule = {
			...azureRule,
			azureOutputAccounts: new Map([[ACCOUNT_ID, "deliveryacct"]]),
		};
		expect(watchSelfIntersectionIssues(presetBody, rule)).toMatchObject([
			{ code: "CREDENTIAL_PROVIDER" },
		]);
		expect(
			instantiateWatchPlan({
				presetBody,
				rule,
				objectKey: "input.mp4",
				now: NOW,
				uuid: UUID,
			}),
		).toMatchObject({
			ok: false,
			issues: [{ code: "CREDENTIAL_PROVIDER" }],
		});
	});

	it("refuses a rebased audio/video delivery colliding with its video-only QC file", () => {
		const av = {
			key: "av",
			kind: "MP4",
			streamKey: "v360",
			additionalStreamKeys: ["a128"],
			destination: { outputKey: "origin", path: "media/qc" },
			filename: "v360.mp4",
		};
		const presetBody = {
			...TEMPLATE,
			muxings: [av],
			manifests: [],
			qc: { vmaf: true, mirrorPath: "media" },
		};
		const request = {
			presetBody,
			rule: RULE,
			objectKey: "drops/source.mp4",
			now: NOW,
			uuid: UUID,
		};
		const issue = {
			code: "OUTPUT_PATH",
			message: expect.stringContaining("media/qc/v360.mp4"),
		};
		expect(watchSelfIntersectionIssues(presetBody, RULE)).toEqual([issue]);
		expect(instantiateWatchPlan(request)).toMatchObject({
			ok: false,
			issues: [issue],
		});
		expect(
			instantiateWatchPlan({
				...request,
				presetBody: {
					...presetBody,
					muxings: [{ ...av, filename: "delivery.mp4" }],
				},
			}),
		).toMatchObject({ ok: true });
		expect(av.filename).toBe("v360.mp4");
		expect(presetBody.qc.mirrorPath).toBe("media");
	});

	it("compares separately saved Azure outputs by the account bound to each rule", () => {
		const otherId = "00000000-0000-4000-8000-0000000000ef";
		const presetBody = {
			...azureTemplate,
			outputs: [
				...azureTemplate.outputs,
				{ ...azureTemplate.outputs[0], key: "alias", credentialId: otherId },
			],
			muxings: [
				{
					key: "hd",
					kind: "MP4",
					streamKey: "v540",
					filename: "hd.mp4",
					destination: { outputKey: "origin", path: "media" },
				},
				{
					key: "sd",
					kind: "MP4",
					streamKey: "v360",
					filename: "v540.mp4",
					destination: { outputKey: "alias", path: "media/qc" },
				},
			],
			manifests: [],
			qc: { vmaf: true },
		};
		for (const account of ["deliveryacct", "otheracct"]) {
			const rule = {
				...azureRule,
				azureOutputAccounts: new Map([
					[ACCOUNT_ID, "deliveryacct"],
					[otherId, account],
				]),
			};
			const ok = account === "otheracct";
			expect(watchSelfIntersectionIssues(presetBody, rule)).toMatchObject(
				ok ? [] : [{ code: "OUTPUT_PATH" }],
			);
			expect(
				instantiateWatchPlan({
					presetBody,
					rule,
					objectKey: "in/test.mp4",
					now: NOW,
					uuid: UUID,
				}),
			).toMatchObject({ ok });
		}
	});

	it.each([
		["media", "delivery.mp4", "test"],
		["video/movie{cut}", "master.mp4", "test"],
		["video", "master{cut}.mp4", "test"],
		["video", "master.mp4", "clip{cut}"],
		["video", "master.mp4", "clip{height}"],
	])("checks Azure delivery aliases at save and dispatch for %s/%s with source %s", (path, filename, basename) => {
		const otherId = "00000000-0000-4000-8000-0000000000ef";
		const presetBody = {
			...azureTemplate,
			outputs: [
				...azureTemplate.outputs,
				{ ...azureTemplate.outputs[0], key: "copy", credentialId: otherId },
			],
			muxings: ["origin", "copy"].map((outputKey, i) => ({
				key: outputKey,
				kind: "MP4",
				streamKey: i ? "v360" : "v540",
				filename,
				destination: { outputKey, path },
			})),
			manifests: [],
		};
		for (const account of ["deliveryacct", "otheracct"]) {
			const rule = {
				...azureRule,
				outputPrefixTemplate: "out/{basename}-{uuid}",
				azureOutputAccounts: new Map([
					[ACCOUNT_ID, "deliveryacct"],
					[otherId, account],
				]),
			};
			const ok = account === "otheracct";
			expect(watchSelfIntersectionIssues(presetBody, rule)).toMatchObject(
				ok ? [] : [{ code: "OUTPUT_PATH" }],
			);
			expect(
				instantiateWatchPlan({
					presetBody,
					rule,
					objectKey: `in/${basename}.mp4`,
					now: NOW,
					uuid: UUID,
				}),
			).toMatchObject({ ok });
		}
	});

	it.each([
		["defaults", {}, false],
		["init only", { segmentNaming: "other_%number%.m4s" }, false],
		["segments only", { initSegmentName: "other.mp4" }, false],
		[
			"separate files",
			{ initSegmentName: "other.mp4", segmentNaming: "other_%number%.m4s" },
			true,
		],
	] as const)("checks ordinary Azure FMP4 aliases at rule save and dispatch (%s)", (_case, overrides, separate) => {
		const other = "00000000-0000-4000-8000-0000000000ef";
		const presetBody = {
			...azureTemplate,
			outputs: [
				...azureTemplate.outputs,
				{ ...azureTemplate.outputs[0], key: "copy", credentialId: other },
			],
			muxings: ["origin", "copy"].map((outputKey, index) => ({
				key: outputKey,
				kind: "FMP4",
				streamKey: index ? "v540" : "v360",
				destination: { outputKey, path: index ? "media/" : "media" },
				...(index ? overrides : {}),
			})),
			manifests: [],
		};
		for (const account of ["deliveryacct", "otheracct"]) {
			const rule = {
				...azureRule,
				outputPrefixTemplate: "out/{basename}-{uuid}",
				azureOutputAccounts: new Map([
					[ACCOUNT_ID, "deliveryacct"],
					[other, account],
				]),
			};
			const ok = separate || account === "otheracct";
			expect(watchSelfIntersectionIssues(presetBody, rule)).toMatchObject(
				ok ? [] : [{ code: "OUTPUT_PATH" }],
			);
			for (const objectKey of ["in/movie.mp4", "in/movie{height}.mp4"])
				expect(
					instantiateWatchPlan({
						presetBody,
						rule,
						objectKey,
						now: NOW,
						uuid: UUID,
					}),
				).toMatchObject({ ok });
		}
	});

	it("keeps literal braces from the uploaded name and refuses encoder variables in a Per-Title prefix", () => {
		const rule = { ...RULE, outputPrefixTemplate: "out/{basename}-{uuid}" };
		const source = encodingPlanSchema.parse(TEMPLATE);
		const standard = { ...source, qc: { vmaf: true, mirrorPath: "analysis" } };
		const perTitle = {
			...standard,
			renditions: source.renditions.map((r) =>
				r.key === "v360"
					? {
							...r,
							mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
							height: 360,
							bitrate: null,
						}
					: r,
			),
			muxings: [
				{
					key: "video-mux",
					kind: "FMP4",
					streamKey: "v360",
					destination: {
						outputKey: "origin",
						path: "media/{height}/{bitrate}",
					},
				},
			],
			manifests: [],
			perTitle: {
				h264Configuration: { minBitrate: 100000, maxBitrate: 200000 },
			},
			qc: { vmaf: true, mirrorPath: "analysis/{height}/{bitrate}" },
		};
		const fromKey = (presetBody: unknown, basename: string) =>
			instantiateWatchPlan({
				presetBody,
				rule,
				objectKey: `drops/${basename}.mp4`,
				now: NOW,
				uuid: UUID,
			});
		const issue = { code: "OUTPUT_PATH", reason: "PER_TITLE_VARIABLE" };
		for (const variable of ["{height}", "{width}", "{bitrate}", "{uuid}"]) {
			expect(fromKey(standard, `movie${variable}`)).toMatchObject({
				ok: true,
				outputPrefix: `out/movie${variable}-${UUID}`,
			});
			expect(fromKey(perTitle, `movie${variable}`)).toMatchObject({
				ok: false,
				issues: [issue],
			});
		}
		expect(
			watchSelfIntersectionIssues(perTitle, {
				...rule,
				outputPrefixTemplate: "out/{height}-{uuid}",
			}),
		).toMatchObject([issue]);
		expect(watchSelfIntersectionIssues(perTitle, rule)).toEqual([]);
		expect(fromKey(perTitle, "movie{cut}")).toMatchObject({
			ok: true,
			plan: {
				qc: {
					mirrorPath: `out/movie{cut}-${UUID}/analysis/{height}/{bitrate}`,
				},
			},
		});
	});

	it("rejects a generated Per-Title, AI or BIF overwrite before a watched encode can dispatch", () => {
		const destination = { outputKey: "origin", path: "analysis/qc" };
		const source = encodingPlanSchema.parse(TEMPLATE);
		const plan = { ...source, qc: { vmaf: true, mirrorPath: "analysis" } };
		const perTitle = {
			renditions: source.renditions.map((r) =>
				r.key === "v360"
					? {
							...r,
							mode: "PER_TITLE_TEMPLATE_FIXED_RESOLUTION",
							height: 360,
							bitrate: null,
						}
					: r,
			),
			muxings: [
				{
					key: "video-mux",
					kind: "FMP4",
					streamKey: "v360",
					initSegmentName: "v360.mp4",
					destination: {
						outputKey: "origin",
						path: "media/{height}p/{bitrate}/qc",
					},
				},
			],
			manifests: [],
			perTitle: {
				h264Configuration: { minBitrate: 100000, maxBitrate: 200000 },
			},
			qc: { vmaf: true, mirrorPath: "media/360p/{bitrate}" },
		};
		for (const extra of [
			{
				aiSceneAnalysis: {
					assetDescription: { filename: "v360.mp4", destination },
				},
			},
			{
				supplements: [
					{
						key: "scrub",
						kind: "BIF",
						renditionKey: "v360",
						width: 240,
						distance: 3,
						filename: "v360.mp4",
						destination,
					},
				],
			},
			perTitle,
		]) {
			const presetBody = { ...plan, ...extra };
			const issues = [
				{ code: "OUTPUT_PATH", message: expect.stringContaining("v360.mp4") },
			];
			expect(watchSelfIntersectionIssues(presetBody, RULE)).toMatchObject(
				issues,
			);
			expect(
				instantiateWatchPlan({
					presetBody,
					rule: RULE,
					objectKey: "drops/source.mp4",
					now: NOW,
					uuid: UUID,
				}),
			).toMatchObject({ ok: false, issues });
		}
	});

	it("matches the raw Azure listing prefix for both rule creation and rendered output", () => {
		for (const azureOutputAccounts of [
			new Map<string, string>(),
			new Map([[ACCOUNT_ID, "sourceacct"]]),
		]) {
			const rule = { ...azureRule, azureOutputAccounts };
			expect(watchSelfIntersectionIssues(azureTemplate, rule)).toMatchObject([
				{ code: "SELF_INTERSECTION" },
			]);
			expect(
				instantiateWatchPlan({
					presetBody: azureTemplate,
					rule,
					objectKey: "input.mp4",
					now: NOW,
					uuid: UUID,
				}),
			).toMatchObject({ ok: false, issues: [{ code: "SELF_INTERSECTION" }] });
			expect(
				watchSelfIntersectionIssues(azureTemplate, {
					...rule,
					prefix: "in/",
				}).map((issue) => issue.code),
			).toEqual(azureOutputAccounts.size ? [] : ["CREDENTIAL_PROVIDER"]);
		}
	});

	it("rebases explicit QC paths before a watched Azure container can see a mirror", () => {
		const presetBody = {
			...azureTemplate,
			qc: { vmaf: true, mirrorPath: "in" },
		};
		const rule = {
			...azureRule,
			prefix: "in/",
			outputPrefixTemplate: "out/{uuid}",
			azureOutputAccounts: new Map([[ACCOUNT_ID, "sourceacct"]]),
		};
		expect(watchSelfIntersectionIssues(presetBody, rule)).toEqual([]);
		for (const uuid of ["first", "second"]) {
			const result = instantiateWatchPlan({
				presetBody,
				rule,
				objectKey: "in/video.mp4",
				now: NOW,
				uuid,
			});
			if (!result.ok) throw new Error(JSON.stringify(result.issues));
			const ops = compilePlan(result.plan);
			const mirrors = ops.filter((op) => op.step.startsWith("qc-muxing:"));
			expect(mirrors.length).toBeGreaterThan(0);
			for (const op of mirrors)
				expect(op.payload.outputPath).toBe(`out/${uuid}/in/qc/`);
			for (const op of ops) {
				if (typeof op.payload.outputPath === "string")
					expect(op.payload.outputPath.startsWith(`out/${uuid}/`)).toBe(true);
			}
		}
	});

	it("requires the current Azure account for every output even with a GCS input", () => {
		const presetBody = {
			...TEMPLATE,
			inputs: [
				{
					key: "main",
					kind: "GCS_SERVICE_ACCOUNT",
					credentialId: RULE.credentialId,
					bucket: "incoming",
				},
			],
			outputs: [
				...(TEMPLATE.outputs as unknown[]),
				{ ...azureTemplate.outputs[0], key: "mirror" },
			],
			deliveryMirrors: [{ outputKey: "mirror" }],
		};
		const request = {
			presetBody,
			rule: RULE,
			objectKey: "drops/upload.mp4",
			now: NOW,
			uuid: UUID,
		};
		expect(instantiateWatchPlan(request)).toMatchObject({
			ok: false,
			issues: [{ code: "CREDENTIAL_PROVIDER" }],
		});
		const rule = {
			...RULE,
			azureOutputAccounts: new Map([[ACCOUNT_ID, "deliveryacct"]]),
		};
		const result = instantiateWatchPlan({ ...request, rule });
		if (!result.ok) throw new Error(JSON.stringify(result.issues));
		expect(compilePlan(result.plan)).toContainEqual(
			expect.objectContaining({
				kind: "CREATE_OUTPUT_AZURE",
				payload: expect.objectContaining({
					expectedAccountName: "deliveryacct",
				}),
			}),
		);
		expect(
			instantiateWatchPlan({
				...request,
				presetBody: result.plan,
				rule: {
					...rule,
					azureOutputAccounts: new Map([[ACCOUNT_ID, "replacement"]]),
				},
			}),
		).toMatchObject({ ok: false, issues: [{ code: "CREDENTIAL_PROVIDER" }] });
	});

	it("allows distinct Azure accounts only with their names bound to both compiled operations", () => {
		const rule = {
			...azureRule,
			azureOutputAccounts: new Map([[ACCOUNT_ID, "deliveryacct"]]),
		};
		expect(watchSelfIntersectionIssues(azureTemplate, rule)).toEqual([]);
		const instantiated = instantiateWatchPlan({
			presetBody: azureTemplate,
			rule,
			objectKey: "input.mp4",
			now: NOW,
			uuid: UUID,
		});
		expect(instantiated.ok).toBe(true);
		if (!instantiated.ok) return;
		expect(instantiated.plan.inputs).toMatchObject([
			{ expectedAccountName: "sourceacct" },
		]);
		expect(instantiated.plan.outputs).toMatchObject([
			{ expectedAccountName: "deliveryacct" },
		]);
		const operations = compilePlan(instantiated.plan);
		expect(operations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "CREATE_INPUT_AZURE",
					payload: expect.objectContaining({
						expectedAccountName: "sourceacct",
					}),
				}),
				expect.objectContaining({
					kind: "CREATE_OUTPUT_AZURE",
					payload: expect.objectContaining({
						expectedAccountName: "deliveryacct",
					}),
				}),
			]),
		);
	});

	it("keeps equal names on distinct cloud providers independent", () => {
		const published = outBucket(TEMPLATE, { bucket: RULE.bucket });
		for (const presetBody of [
			{ ...TEMPLATE, outputs: azureTemplate.outputs },
			{ ...azureTemplate, outputs: published.outputs },
			{
				...TEMPLATE,
				outputs: [
					{
						key: "origin",
						kind: "GCS_SERVICE_ACCOUNT",
						credentialId: ACCOUNT_ID,
						bucket: RULE.bucket,
					},
				],
			},
		]) {
			const rule = {
				...azureRule,
				outputPrefixTemplate: "in/{uuid}",
				azureOutputAccounts: new Map([[ACCOUNT_ID, "deliveryacct"]]),
			};
			expect(watchSelfIntersectionIssues(presetBody, rule)).toEqual([]);
			expect(
				instantiateWatchPlan({
					presetBody,
					rule,
					objectKey: "in/input.mp4",
					now: NOW,
					uuid: UUID,
				}).ok,
			).toBe(true);
		}
	});

	it("refuses when the WATCHED prefix sits under the output head — the token tail can render into it", () => {
		// rule prefix `out/x/`, template `out/{basename}/` → `out/x/…` is a
		// reachable rendering, so this direction is an overlap too.
		const issues = watchSelfIntersectionIssues(
			outBucket(TEMPLATE, {
				credentialId: RULE.credentialId,
				bucket: RULE.bucket,
			}),
			{
				credentialId: RULE.credentialId,
				bucket: RULE.bucket,
				prefix: "out/x",
				outputPrefixTemplate: "out/{basename}-{uuid}",
			},
		);
		expect(issues[0]).toMatchObject({ code: "SELF_INTERSECTION" });
	});

	it("checks a template token inside a path segment and the actual rendered prefix", () => {
		const preset = outBucket(TEMPLATE, {
			credentialId: RULE.credentialId,
			bucket: RULE.bucket,
		});
		const rule = {
			...RULE,
			prefix: "intake/",
			outputPrefixTemplate: "in{basename}/{uuid}",
		};
		expect(watchSelfIntersectionIssues(preset, rule)).toMatchObject([
			{ code: "SELF_INTERSECTION" },
		]);
		const build = (objectKey: string) =>
			instantiateWatchPlan({
				presetBody: preset,
				objectKey,
				rule,
				now: NOW,
				uuid: UUID,
			});
		expect(build("intake/take.mp4")).toMatchObject({
			ok: false,
			issues: [{ code: "SELF_INTERSECTION" }],
		});
		expect(build("intake/other.mp4")).toMatchObject({
			ok: true,
			outputPrefix: `inother/${UUID}`,
		});
	});

	it("refuses an empty watched prefix against any output in the same bucket", () => {
		// prefix "" watches the WHOLE bucket, so any output into it loops.
		const issues = watchSelfIntersectionIssues(
			outBucket(TEMPLATE, {
				credentialId: RULE.credentialId,
				bucket: RULE.bucket,
			}),
			{
				credentialId: RULE.credentialId,
				bucket: RULE.bucket,
				prefix: "",
				outputPrefixTemplate: "anywhere/{uuid}",
			},
		);
		expect(issues[0]).toMatchObject({ code: "SELF_INTERSECTION" });
	});

	it("REFUSES the same bucket under a different credential — one bucket, two keys", () => {
		/**
		 * This case shipped ALLOWED, pinned by the test below reasoning "a
		 * different account". Review-299 refuted it: S3/GCS/GenericS3 bucket
		 * names are GLOBALLY unique, so the same name is the same bucket whoever
		 * opens it, and two credential rows on one bucket is ordinary practice —
		 * a read-only scan credential beside a write credential, a key rotation,
		 * two IAM users. There is no different account here, only a different key
		 * to the same door, and the loop runs exactly the same through it.
		 */
		const issues = watchSelfIntersectionIssues(
			outBucket(TEMPLATE, {
				credentialId: "00000000-0000-4000-8000-00000000beef",
				bucket: RULE.bucket,
			}),
			{
				credentialId: RULE.credentialId,
				bucket: RULE.bucket,
				prefix: "",
				outputPrefixTemplate: "anywhere/{uuid}",
			},
		);
		expect(issues[0]).toMatchObject({ code: "SELF_INTERSECTION" });
	});

	it("allows a different bucket and a disjoint prefix", () => {
		const base = {
			credentialId: RULE.credentialId,
			bucket: RULE.bucket,
			prefix: "incoming",
			outputPrefixTemplate: "outgoing/{basename}-{uuid}",
		};
		// Disjoint prefix in the SAME bucket is fine — this is the normal
		// hot-folder layout and must not be refused.
		expect(
			watchSelfIntersectionIssues(
				outBucket(TEMPLATE, {
					credentialId: RULE.credentialId,
					bucket: RULE.bucket,
				}),
				base,
			),
		).toEqual([]);
		// Same prefix, DIFFERENT bucket.
		expect(
			watchSelfIntersectionIssues(
				outBucket(TEMPLATE, {
					credentialId: RULE.credentialId,
					bucket: "somewhere-else",
				}),
				{ ...base, outputPrefixTemplate: "incoming/{uuid}" },
			),
		).toEqual([]);
		// A different bucket under a different credential is still fine — the
		// credential is not what makes it safe, the bucket name is.
		expect(
			watchSelfIntersectionIssues(
				outBucket(TEMPLATE, {
					credentialId: "00000000-0000-4000-8000-00000000beef",
					bucket: "somewhere-else",
				}),
				{ ...base, outputPrefixTemplate: "incoming/{uuid}" },
			),
		).toEqual([]);
	});

	it("distinguishes S3 literal scan prefixes from folder prefixes for sibling names", () => {
		const presetBody = outBucket(TEMPLATE, {
			credentialId: RULE.credentialId,
			bucket: RULE.bucket,
		});
		const rule = {
			...RULE,
			prefix: "out",
			outputPrefixTemplate: "outtakes/{uuid}",
		};
		expect(watchSelfIntersectionIssues(presetBody, rule)).toMatchObject([
			{ code: "SELF_INTERSECTION" },
		]);
		expect(
			instantiateWatchPlan({
				presetBody,
				rule,
				objectKey: "out/a.mp4",
				now: NOW,
				uuid: UUID,
			}),
		).toMatchObject({ ok: false, issues: [{ code: "SELF_INTERSECTION" }] });
		expect(
			watchSelfIntersectionIssues(presetBody, { ...rule, prefix: "out/" }),
		).toEqual([]);
	});

	it("leaves NOT_A_PLAN to watchTemplateIssues rather than double-reporting", () => {
		expect(
			watchSelfIntersectionIssues(
				{ nope: 1 },
				{
					credentialId: RULE.credentialId,
					bucket: RULE.bucket,
					prefix: "",
					outputPrefixTemplate: "{uuid}",
				},
			),
		).toEqual([]);
	});
});

/**
 * Audit AA972-WATCH-001. A rule could be saved whose template input kind
 * substitution cannot target, or whose credential cannot back that kind.
 * Nothing said so at folder-configuration time: the object was claimed
 * (STABLE → SUBMITTED) and then failed, per object, with the reason buried in
 * an instantiate error or a worker credential mapping.
 */
describe("watch template compatibility", () => {
	const KINDS = [
		"S3",
		"S3_ROLE_BASED",
		"HTTPS",
		"AKAMAI_NETSTORAGE",
		"AZURE",
		"GENERIC_S3",
		"GCS",
		"GCS_SERVICE_ACCOUNT",
	];

	/** Swap the template's sole input for one of `kind`, keeping it parseable. */
	function templateWithInput(kind: string): Record<string, unknown> {
		const base = {
			key: (TEMPLATE.inputs[0] as { key: string }).key,
			kind,
			name: "probe",
		};
		const shaped: Record<string, unknown> =
			kind === "HTTPS"
				? { ...base, host: "example.com" }
				: kind === "AKAMAI_NETSTORAGE"
					? { ...base, credentialId: RULE.credentialId }
					: kind === "AZURE"
						? { ...base, credentialId: RULE.credentialId, container: "c" }
						: { ...base, credentialId: RULE.credentialId, bucket: "b" };
		return { ...TEMPLATE, inputs: [shaped] };
	}

	it("agrees with what substitution can ACTUALLY produce", () => {
		/**
		 * Two instruments, and the second must NOT route through the first.
		 *
		 * The original compared the probe against `instantiateWatchPlan`, which
		 * calls `watchTemplateIssues`, which calls the probe — so
		 * `byReality ⊆ byProbe` held by construction and only false-ACCEPTS were
		 * detectable. Review proved it: mutating the probe to reject S3 and then
		 * neutralising the literal pin below left this assertion passing.
		 *
		 * The reality arm now replicates what substitution does to the input —
		 * spread the template's own input, overwrite `bucket` and
		 * `credentialId`, parse against `planInputSchema` — without consulting
		 * the guard at all, so a false-REJECT diverges too.
		 */
		const byProbe: string[] = [];
		const byReality: string[] = [];
		for (const kind of KINDS) {
			if (isWatchSubstitutableInputKind(kind)) {
				byProbe.push(kind);
			}
			const template = templateWithInput(kind);
			const soleInput = (template.inputs as Record<string, unknown>[])[0];
			const substituted = {
				...soleInput,
				...(kind === "AZURE"
					? { container: RULE.bucket }
					: { bucket: RULE.bucket }),
				credentialId: RULE.credentialId,
			};
			if (planInputSchema.safeParse(substituted).success) {
				byReality.push(kind);
			}
		}
		expect(byProbe).toEqual([
			"S3",
			"S3_ROLE_BASED",
			"AZURE",
			"GENERIC_S3",
			"GCS",
			"GCS_SERVICE_ACCOUNT",
		]);
		expect(byReality).toEqual(byProbe);
	});

	it("and the end-to-end path agrees with both", () => {
		// Kept separate so the comparison above stays independent: this one DOES
		// go through the guard, and catches a substitution that breaks for a
		// reason the input shape alone cannot express.
		const ok = KINDS.filter(
			(kind) =>
				instantiateWatchPlan({
					presetBody: templateWithInput(kind),
					objectKey: "drops/a.mp4",
					rule: { ...RULE, azureAccountName: "sourceacct" },
					now: NOW,
					uuid: UUID,
				}).ok,
		);
		expect(ok).toEqual([
			"S3",
			"AZURE",
			"GENERIC_S3",
			"GCS",
			"GCS_SERVICE_ACCOUNT",
		]);
	});

	it("refuses the two kinds substitution cannot target, at SAVE time", () => {
		for (const kind of ["HTTPS", "AKAMAI_NETSTORAGE"]) {
			const issues = watchTemplateIssues(templateWithInput(kind));
			expect(issues.map((i) => i.code)).toContain("INPUT_KIND");
		}
	});

	it("refuses a role-only input folder because the watch worker cannot list it", () => {
		const issues = watchTemplateIssues(templateWithInput("S3_ROLE_BASED"), {
			credentialProvider: "AWS_S3_ROLE_BASED",
		});
		expect(issues).toEqual([
			{
				code: "INPUT_KIND",
				message: expect.stringContaining("storage browser can list"),
			},
		]);
	});

	it("refuses a credential whose provider cannot back the input kind", () => {
		const issues = watchTemplateIssues(templateWithInput("S3"), {
			credentialProvider: "AZURE_BLOB",
		});
		expect(issues.map((i) => i.code)).toEqual(["CREDENTIAL_PROVIDER"]);
		expect(issues[0]?.message).toContain("AWS_S3");
	});

	it("accepts each substitutable kind with each provider that CAN back it", () => {
		// The accept side, over the whole cross product — a guard that refused
		// everything would pass the two arms above.
		for (const kind of [
			"S3",
			"AZURE",
			"GENERIC_S3",
			"GCS",
			"GCS_SERVICE_ACCOUNT",
		]) {
			for (const provider of providersForIoKind(kind) ?? []) {
				expect(
					watchTemplateIssues(templateWithInput(kind), {
						credentialProvider: provider,
					}),
				).toEqual([]);
			}
		}
	});

	it("says nothing about the provider when the caller could not resolve one", () => {
		// Same rule the deployment profile's provider half follows: an unknown
		// capability must not manufacture a refusal.
		expect(watchTemplateIssues(templateWithInput("S3"))).toEqual([]);
	});
});

it("rebases co-located embedded captions and rejects independent caption or verified-copy inputs", () => {
	const p = encodingPlanSchema.parse(TEMPLATE);
	const ingest = p.ingest[0];
	if (!ingest) throw Error("expected a media track");
	const caption = {
		key: "cc",
		kind: "CEA608" as const,
		channel: "CC1" as const,
		inputKey: ingest.inputKey,
		inputPath: ingest.inputPath,
	};
	p.captionStreams = [caption];
	const result = instantiateWatchPlan({
		presetBody: p,
		objectKey: "new/video.ts",
		rule: RULE,
		now: NOW,
		uuid: UUID,
	});
	expect(result.ok).toBe(true);
	if (result.ok)
		expect(result.plan.captionStreams[0]?.inputPath).toBe("new/video.ts");
	expect(
		watchTemplateIssues({
			...p,
			captionStreams: [{ ...caption, inputPath: "another.ts" }],
		}),
	).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ code: "CAPTION_SOURCE" }),
		]),
	);
	const pinned = {
		key: "copy",
		name: "Copied sound",
		codec: "AUDIO_PASSTHROUGH",
		ingestKey: ingest.key,
		sourceCodec: "AAC",
		inspectionId: ACCOUNT_ID,
	};
	expect(watchTemplateIssues({ ...p, renditions: [pinned] })).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ code: "VERIFIED_AUDIO_SOURCE" }),
		]),
	);
});

describe("watch template containment", () => {
	const template = encodingPlanSchema.parse(TEMPLATE);
	const original = template.ingest[0]?.inputPath;
	const fixed = { inputKey: "main", inputPath: "sidecar.vtt" };
	const rule = {
		...RULE,
		azureAccountName: "sourceacct",
		outputPrefixTemplate: "out/{uuid}",
	};
	const preset = {
		...template,
		inputs: [
			{
				key: "main",
				kind: "AZURE",
				credentialId: RULE.credentialId,
				container: "inbox",
			},
		],
	};
	const check = (body: unknown) =>
		instantiateWatchPlan({
			presetBody: body,
			rule,
			objectKey: "drops/new.mp4",
			now: NOW,
			uuid: UUID,
		});
	it.each([
		[
			"Dolby Vision",
			{
				ingest: template.ingest.slice(1),
				dolbyStreams: [
					{
						kind: "VISION",
						key: "video",
						inputKey: "main",
						videoInputPath: original,
					},
				],
			},
		],
		["sidecar", { fileStreams: [{ key: "cc", ...fixed, fileType: "WEBVTT" }] }],
		[
			"separate audio",
			{
				ingest: [
					template.ingest[0],
					{ ...template.ingest[1], inputPath: "audio.mov" },
				],
			},
		],
		[
			"nested burn-in",
			{
				renditions: [
					{
						...template.renditions[0],
						burnInSrt: { ...fixed, characterEncoding: "ASCII" },
					},
				],
			},
		],
		[
			"watermark",
			{
				filters: [
					{
						kind: "WATERMARK",
						key: "logo",
						inputKey: "main",
						imagePath: "logo.png",
					},
				],
			},
		],
		[
			"supplement",
			{
				supplements: [
					{
						kind: "SIDECAR",
						key: "cc",
						...fixed,
						destination: { outputKey: "origin", path: "cc" },
					},
				],
			},
		],
		[
			"prepared timeline",
			{
				inputTimelinePreparation: {
					taskId: ACCOUNT_ID,
					requestHash: "0".repeat(64),
				},
			},
		],
	] as const)("refuses an unsupported %s source on save and before submission", (_site, over) => {
		const body = { ...preset, ...over };
		expect(watchTemplateIssues(body)).toMatchObject([
			{ code: "UNSUPPORTED_SOURCE" },
		]);
		expect(check(body)).toMatchObject({
			ok: false,
			issues: [{ code: "UNSUPPORTED_SOURCE" }],
		});
	});
	it.each([
		{ qc: { vmaf: true, mirrorPath: "../../drops" } },
		{ qc: { vmaf: true, mirrorPath: "%2e%2e/drops" } },
		{
			manifests: [
				{
					...template.manifests[0],
					destination: { outputKey: "origin", path: "../../drops" },
				},
			],
		},
		{
			muxings: [
				{ ...template.muxings[0], segmentNaming: "../../drops/video.mp4" },
			],
		},
		{
			aiSceneAnalysis: {
				assetDescription: {
					filename: "../../drops/description.json",
					destination: { outputKey: "origin", path: "analysis" },
				},
			},
		},
	])("rejects output paths that can escape the per-object directory", (over) => {
		const body = { ...preset, ...over };
		expect(watchTemplateIssues(body)).toMatchObject([{ code: "OUTPUT_PATH" }]);
		expect(check(body)).toMatchObject({
			ok: false,
			issues: [{ code: "OUTPUT_PATH" }],
		});
	});
	it("rejects unsafe literal and rendered path segments without interpreting custom metadata", () => {
		expect(
			watchSelfIntersectionIssues(preset, {
				...rule,
				outputPrefixTemplate: "out/../drops/{uuid}",
			}),
		).toMatchObject([{ code: "OUTPUT_PATH" }]);
		expect(
			instantiateWatchPlan({
				presetBody: preset,
				rule: { ...rule, outputPrefixTemplate: "out/{basename}" },
				objectKey: "drops/...mp4",
				now: NOW,
				uuid: UUID,
			}),
		).toMatchObject({ ok: false, issues: [{ code: "OUTPUT_PATH" }] });
		const customData = {
			inputKey: "somewhere",
			filename: "../sidecar",
			outputKey: "origin",
			path: "../evidence",
		};
		const result = check({
			...preset,
			bitmovin: { ...template.bitmovin, customData },
		});
		if (!result.ok) throw new Error(JSON.stringify(result.issues));
		expect(result.plan.bitmovin.customData).toEqual(customData);
	});
});

describe("registered watch output locations", () => {
	const override = {
		outputCredentialId: ACCOUNT_ID,
		outputCredential: { provider: "AWS_S3" },
		outputBucket: "delivery-bucket",
		outputBasePrefix: "library/assets",
	};
	it("preserves output keys while rebasing all paths under the selected bucket and prefix", () => {
		const result = instantiateWatchPlan({
			presetBody: TEMPLATE,
			rule: { ...RULE, ...override },
			objectKey: "drops/clip.mp4",
			now: NOW,
			uuid: UUID,
		});
		if (!result.ok) throw new Error(JSON.stringify(result));
		expect(result.outputPrefix).toBe(
			"library/assets/watch/mezzanine-drop/2026-08-13/clip-" + UUID,
		);
		expect(result.plan.outputs).toMatchObject([
			{
				key: "origin",
				kind: "S3",
				credentialId: ACCOUNT_ID,
				bucket: "delivery-bucket",
			},
		]);
		expect(
			watchSelfIntersectionIssues(TEMPLATE, {
				...RULE,
				...override,
				outputBucket: RULE.bucket,
				outputBasePrefix: "drops",
			}),
		).toContainEqual(expect.objectContaining({ code: "SELF_INTERSECTION" }));
	});
	it("detects loops of any length across credentials and permits disjoint prefixes", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 8 }),
				fc.boolean(),
				fc.boolean(),
				(n, closed, reverse) => {
					const graph = Array.from({ length: n }, (_, i) => ({
						...RULE,
						...override,
						id: String(i),
						bucket: "source-" + i,
						presetBody: TEMPLATE,
						outputBucket: "source-" + ((i + 1) % n),
						outputBasePrefix: i + 1 === n && !closed ? "deliver/" : "drops/",
					}));
					expect(
						watchRuleGraphCycleIssues(reverse ? graph.reverse() : graph)
							.length > 0,
					).toBe(closed);
				},
			),
			{ numRuns: 24 },
		);
	});
});

it("reviews only resolved destination identifiers for both inherited and overridden outputs", () => {
	const { outputs } = encodingPlanSchema.parse(TEMPLATE);
	const primary = outputs[0];
	if (!primary || !("bucket" in primary))
		throw new Error("Expected S3 fixture");
	const inherited = watchReplayDestinations(TEMPLATE, RULE);
	expect(inherited?.[0]).toEqual({
		key: primary.key,
		kind: primary.kind,
		credentialId: primary.credentialId,
		bucket: primary.bucket,
		prefixTemplate: RULE.outputPrefixTemplate,
	});
	expect(
		watchReplayDestinations(TEMPLATE, {
			...RULE,
			outputCredentialId: RULE.credentialId,
			outputBucket: "other",
			outputBasePrefix: "remote/",
			outputCredential: { provider: "AWS_S3" },
		})?.[0],
	).toMatchObject({
		bucket: "other",
		credentialId: RULE.credentialId,
		prefixTemplate: "remote/" + RULE.outputPrefixTemplate,
	});
	expect(
		watchReplayDestinations(TEMPLATE, { ...RULE, outputBucket: "other" }),
	).toBeNull();
});

it("will not approve a mirror whose destination can be redirected by a credential edit", () => {
	const { outputs } = encodingPlanSchema.parse(TEMPLATE);
	const base = { key: "mirror", credentialId: RULE.credentialId };
	const azure = { ...base, kind: "AZURE", container: "same-container" };
	for (const mirror of [
		azure,
		{ ...base, kind: "GENERIC_S3", bucket: "same-name" },
		{ ...base, kind: "AKAMAI_NETSTORAGE" },
	]) {
		const template = { ...TEMPLATE, outputs: [...outputs, mirror] };
		expect(encodingPlanSchema.safeParse(template).success).toBe(true);
		expect(watchReplayDestinations(template, RULE)).toBeNull();
		expect(
			watchReplayDestinations(template, {
				...RULE,
				outputBucket: "fixed-container",
				outputCredentialId: RULE.credentialId,
				outputCredential: { provider: "AZURE_BLOB" },
				outputAzureAccountName: "pinnedaccount",
			})?.at(-1),
		).toMatchObject({
			container: "fixed-container",
			expectedAccountName: "pinnedaccount",
		});
	}
	expect(
		watchReplayDestinations(
			{
				...TEMPLATE,
				outputs: [
					...outputs,
					{ ...azure, expectedAccountName: "pinnedaccount" },
				],
			},
			RULE,
		)?.at(-1),
	).toMatchObject({
		container: azure.container,
		expectedAccountName: "pinnedaccount",
	});
});
