import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	type MoqArchiveSave,
	moqArchiveStatus,
} from "../src/lib/moq-player/archive-status";

const states = {
	recording: true,
	saving: true,
	saved: true,
	unsupported: true,
	empty: true,
	failed: true,
	unconfirmed: true,
} satisfies Record<MoqArchiveSave["state"], true>;
const localResults = Object.keys(states) as MoqArchiveSave["state"][];
const evidence = z.strictObject({
	hasMetadata: z.boolean(),
	hasBoundUrl: z.boolean(),
	mediaError: z.boolean(),
	captureStarted: z.boolean(),
	local: z.enum(localResults).nullable(),
	expected: z.string(),
});
const file = fileURLToPath(
	new URL(
		"../../../verification/lean/MoqPlaybackArchive.lean",
		import.meta.url,
	),
);
const count = 2 ** 4 * (localResults.length + 1);
const cases = z
	.array(evidence)
	.length(count)
	.parse(
		JSON.parse(
			execFileSync("lean", ["--run", file], {
				encoding: "utf8",
				timeout: 60000,
			}),
		),
	);
const seen = new Set<string>();
for (const { expected, ...input } of cases) {
	assert.equal(moqArchiveStatus(input), expected, JSON.stringify(input));
	seen.add(JSON.stringify(input));
}
assert.equal(seen.size, count);
console.log(
	"MoQ recording status agrees with Lean on %d distinct inputs",
	count,
);
