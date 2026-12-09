import { readFileSync } from "node:fs";
import { join } from "node:path";
import { liveChannelPlanSchema } from "@bitovp/core";
import { expect, it } from "vitest";
import { buildLiveChannelPlan } from "./build-live-plan";
import { importedRequestPlan } from "./imported-request-plan";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";

function fixture() {
	const raw = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	const form = tryImportLiveChannelIntoWizard(raw);
	if (!form.ok) throw new Error(form.reasonKey);
	return { raw, before: buildLiveChannelPlan(form.state) };
}

it("keeps each raw muxing's defaults with its key across reorder, deletion, edit and insertion", () => {
	const { raw, before } = fixture();
	const after = structuredClone(before);
	const [first, second, third] = after.muxings;
	if (!first || !second || !third || second.kind !== "FMP4")
		throw new Error("Expected fMP4 muxings");
	raw.muxings[0].initSegmentName = "init.mp4";
	delete raw.muxings[1].initSegmentName;
	const added = { ...third, key: "new-container" };
	after.muxings = [{ ...second, segmentLength: 5 }, added, first];
	const expected = [
		{ ...raw.muxings[1], segmentLength: 5 },
		added,
		raw.muxings[0],
	];
	expect(
		importedRequestPlan(raw, before, after, liveChannelPlanSchema.parse(after))
			?.muxings,
	).toEqual(expected);
});

it("emits the form's new resource variant without the old codec or container fields", () => {
	const { raw, before } = fixture();
	const after = structuredClone(before);
	const first = after.muxings[0];
	if (first?.kind !== "FMP4") throw new Error("Expected fMP4 muxing");
	const replacement = {
		key: first.key,
		kind: "TS" as const,
		streamKey: first.streamKey,
		segmentLength: 6,
		destination: first.destination,
	};
	after.muxings[0] = replacement;
	const result = importedRequestPlan(
		raw,
		before,
		after,
		liveChannelPlanSchema.parse(after),
	);
	expect(result?.muxings).toEqual([replacement, ...raw.muxings.slice(1)]);
});

it("rejects a reconstructed request whose parsed plan differs from the reviewed plan", () => {
	const { raw, before } = fixture();
	expect(
		importedRequestPlan(
			raw,
			before,
			before,
			liveChannelPlanSchema.parse({ ...before, name: "Another channel" }),
		),
	).toBeUndefined();
});
