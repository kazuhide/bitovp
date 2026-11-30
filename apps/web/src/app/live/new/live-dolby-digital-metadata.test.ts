import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compileLiveChannel, liveChannelPlanSchema } from "@bitovp/core";
import { expect, it } from "vitest";
import { buildLiveChannelPlan } from "./build-live-plan";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";

it.each([
	"DD",
	"DDPLUS",
] as const)("preserves authored %s metadata when reopening a Live channel", (codec) => {
	const raw = JSON.parse(
		readFileSync(
			join(
				__dirname,
				"../../../../../../packages/core/src/live/__fixtures__/live-rtmp-simple.plan.json",
			),
			"utf8",
		),
	);
	const metadata = {
		evolutionFrameworkControl: codec === "DD" ? "DISABLED" : "ENABLED",
		loudnessControl: { mode: "PASSTHROUGH", dialnorm: -25, peakLimit: -2.5 },
		preprocessing: {
			dynamicRangeCompression: {
				lineMode: "FILM_LIGHT",
				rfMode: "MUSIC_STANDARD",
			},
		},
		bitstreamInfo: { surroundMode: "NOT_INDICATED" },
	};
	raw.renditions = raw.renditions.map((row: Record<string, unknown>) =>
		row.codec === "AAC" ? { ...row, codec, ...metadata } : row,
	);
	const plan = liveChannelPlanSchema.parse(raw);
	const imported = tryImportLiveChannelIntoWizard(plan);
	expect(imported.ok).toBe(true);
	if (!imported.ok) throw new Error("Expected editable Live Dolby rendition");
	expect(imported.state.audios[0]?.dolbyDigitalMetadata).toEqual(metadata);
	expect(
		liveChannelPlanSchema.parse(buildLiveChannelPlan(imported.state)),
	).toEqual(plan);
	const operation = compileLiveChannel(plan).find(
		(row) => row.kind === `CREATE_CODEC_${codec}`,
	);
	expect(operation?.payload).toMatchObject(metadata);
});
