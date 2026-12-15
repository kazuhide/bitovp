import {
	compileLiveChannel,
	compileLiveRunStepLog,
	effectiveLivePlanForRun,
	liveChannelPlanSchema,
} from "@bitovp/core";
import fc from "fast-check";
import { expect, it } from "vitest";
import { relaySourcePrefix } from "@/lib/live-delivery";
import { buildLiveChannelPlan } from "./build-live-plan";
import { evaluateLiveWizardState } from "./live-plan-preview";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import {
	LIVE_PRESETS,
	type LivePreset,
	newLiveState,
	relayLayoutSupported,
	relayPrefixState,
	validRelayBucket,
	validRelayPrefix,
} from "./live-presets";

const prefix = fc
	.array(fc.hexaString({ minLength: 1, maxLength: 20 }), {
		minLength: 1,
		maxLength: 6,
	})
	.map((path) => path.join("/"));
function channel(preset: LivePreset | undefined) {
	const state = newLiveState(preset, "live/sample");
	expect(state.output.credentialId).toBe("");
	expect(state.accountId).toBe("");
	expect(state.start.streamKey).toBe("");
	state.accountId = "00000000-0000-4000-8000-000000000001";
	state.output.credentialId = "00000000-0000-4000-8000-000000000002";
	state.output.bucket = "sample-bucket";
	if (state.inputKind === "RTMP") state.start.streamKey = "demo";
	return state;
}

it.each([
	undefined,
	...LIVE_PRESETS,
])("preserves compiled %s delivery through edits and copy", (preset) => {
	fc.assert(
		fc.property(
			prefix,
			fc.integer({ min: 500_000, max: 3_000_000 }),
			(folder, bitrate) => {
				const base = channel(preset);
				const state =
					preset === "mediapackage-v1" ? relayPrefixState(base, folder) : base;
				state.name = `配信 ${folder}`;
				for (const row of state.videos)
					row.bitrate = bitrate + (row.height ?? 0);
				const evaluated = evaluateLiveWizardState(state);
				if (!evaluated.ok) throw new Error(evaluated.zodMessage);
				expect(
					evaluated.issues.filter((issue) => issue.level === "error"),
				).toEqual([]);
				const copied = tryImportLiveChannelIntoWizard(evaluated.plan);
				if (!copied.ok) throw new Error(copied.reasonKey);
				const plan = liveChannelPlanSchema.parse(
					buildLiveChannelPlan(copied.state),
				);
				expect(plan).toEqual(evaluated.plan);
				expect(compileLiveChannel(plan)).toEqual(evaluated.ops);
				if (preset === "mediapackage-v1") {
					expect(relayLayoutSupported(copied.state)).toBe(true);
					expect(plan.muxings[0]?.destination?.path).toBe(`${folder}/`);
					expect(plan.liveManifests[0]?.destination.path).toBe(folder);
					expect(plan.muxings[0]?.destination?.acl).not.toBe("PUBLIC_READ");
				}
				if (preset === "cmaf-abr")
					expect(
						plan.muxings.every((row) => row.destination?.path === "/"),
					).toBe(true);
			},
		),
		{ numRuns: 32, seed: 20261215 },
	);
});

it("moves the v1 master and TS segments together to an isolated run prefix", () => {
	fc.assert(
		fc.property(
			prefix,
			fc.uuid(),
			fc.integer({ min: 2, max: 100_000 }),
			(folder, runId, seq) => {
				const state = relayPrefixState(channel("mediapackage-v1"), folder);
				const input = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
				const { entries, outputPrefix } = compileLiveRunStepLog(input, {
					seq,
					runId,
				});
				const plan = effectiveLivePlanForRun(input, {
					seq,
					id: runId,
					outputPrefix,
				});
				if (!plan) throw new Error("Unable to restore v1 run paths");
				expect(relaySourcePrefix(input)).toBe(folder);
				expect(relaySourcePrefix(input, { seq, id: runId, outputPrefix })).toBe(
					outputPrefix,
				);
				expect(
					relaySourcePrefix(input, {
						seq,
						id: runId,
						outputPrefix: "mismatch",
					}),
				).toBeNull();
				expect(
					entries.find((entry) => entry.kind === "CREATE_MUXING_TS")?.payload
						.outputPath,
				).toBe(outputPrefix);
				expect(
					entries.find((entry) => entry.kind === "CREATE_MANIFEST_HLS")?.payload
						.outputPath,
				).toBe(outputPrefix);
				expect(outputPrefix).toBe(`${folder}/runs/${seq}-${runId.slice(0, 8)}`);
				expect(validRelayPrefix(outputPrefix)).toBe(true);
				expect(plan.liveManifests[0]?.destination.path).toBe(outputPrefix);
				expect(plan.muxings[0]?.destination?.path).toBe(outputPrefix);
				expect(
					compileLiveChannel(plan).find(
						(op) => op.kind === "CREATE_HLS_STREAM_INFO",
					)?.payload.segmentPath,
				).toBe("");
			},
		),
		{ numRuns: 64, seed: 20261215 },
	);
});

it("accepts only bounded relative prefixes with safe path components", () => {
	fc.assert(
		fc.property(
			prefix,
			fc.constantFrom(".", "..", "", "_x", "-x", "a b", "a?b", "a\\b", "a%b"),
			(base, part) => {
				expect(validRelayPrefix(base)).toBe(true);
				expect(validRelayPrefix(`${base}/${part}`)).toBe(false);
			},
		),
		{ seed: 20261215 },
	);
	expect(validRelayPrefix("x".repeat(775))).toBe(true);
	expect(validRelayPrefix("x".repeat(776))).toBe(false);
});

it("keeps every dedicated v2 track on the origin root when airing again", () => {
	const input = liveChannelPlanSchema.parse(
		buildLiveChannelPlan(channel("cmaf-abr")),
	);
	fc.assert(
		fc.property(
			fc.uuid(),
			fc.integer({ min: 2, max: 100_000 }),
			(runId, seq) => {
				const { entries, outputPrefix } = compileLiveRunStepLog(input, {
					seq,
					runId,
				});
				expect(outputPrefix).toBe("");
				expect(
					entries
						.filter((entry) => entry.kind === "CREATE_MUXING_CMAF")
						.map((entry) => entry.payload.outputPath),
				).toEqual(["/", "/", "/"]);
				expect(
					effectiveLivePlanForRun(input, { seq, id: runId, outputPrefix }),
				).toEqual(input);
			},
		),
		{ numRuns: 48, seed: 20261215 },
	);
});

it("accepts relay source bucket names only within the endpoint contract", () => {
	expect(validRelayBucket("relay.us-west-1")).toBe(true);
	expect(validRelayBucket("a".repeat(63))).toBe(true);
	for (const bucket of [
		"ab",
		"-live",
		"relay-",
		"relay/dir",
		"Bad_Name",
		"a".repeat(64),
	]) {
		expect(validRelayBucket(bucket)).toBe(false);
	}
});
