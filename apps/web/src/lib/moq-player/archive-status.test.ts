import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type MoqArchiveSave, moqArchiveStatus } from "./archive-status";

const localResults = [
	null,
	"recording",
	"saving",
	"saved",
	"unsupported",
	"empty",
	"failed",
	"unconfirmed",
] as const satisfies readonly (MoqArchiveSave["state"] | null)[];

const evidence = fc.record({
	hasMetadata: fc.boolean(),
	hasBoundUrl: fc.boolean(),
	mediaError: fc.boolean(),
	captureStarted: fc.boolean(),
	local: fc.constantFrom(...localResults),
});

describe("MoQ recording evidence", () => {
	it("only exposes a recording from bound metadata, independent of local receipts", () => {
		fc.assert(
			fc.property(evidence, (input) => {
				const status = moqArchiveStatus(input);
				expect(status === "ready").toBe(
					input.hasMetadata && input.hasBoundUrl && !input.mediaError,
				);
				expect(status === "missing").toBe(
					!input.hasMetadata && !input.captureStarted && input.local === null,
				);
				if (input.hasMetadata)
					expect(status).toBe(
						moqArchiveStatus({
							...input,
							local: null,
							captureStarted: !input.captureStarted,
						}),
					);
				else if (input.local !== null) expect(status).toBe(input.local);
			}),
			{ numRuns: 500 },
		);
	});

	it.runIf(process.env.MOQ_ARCHIVE_LEAN === "1")(
		"agrees with the Lean oracle for every evidence combination",
		() => {
			const file = resolve(
				dirname(fileURLToPath(import.meta.url)),
				"../../../../../verification/lean/MoqPlaybackArchive.lean",
			);
			const cases = JSON.parse(
				execFileSync("lean", ["--run", file], {
					encoding: "utf8",
					timeout: 15_000,
				}),
			) as (Parameters<typeof moqArchiveStatus>[0] & { expected: string })[];
			const seen = new Set<string>();
			for (const { expected, ...input } of cases) {
				expect(moqArchiveStatus(input)).toBe(expected);
				seen.add(JSON.stringify(input));
			}
			expect(seen.size).toBe(2 ** 4 * localResults.length);
			expect(new Set(cases.map(({ local }) => local))).toEqual(
				new Set(localResults),
			);
		},
	);
});
