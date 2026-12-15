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

	it("gives saved metadata precedence over every local recorder state", () => {
		for (const local of localResults) {
			for (const captureStarted of [true, false]) {
				const saved = { local, captureStarted, hasMetadata: true };
				for (const mediaError of [true, false]) {
					expect(
						moqArchiveStatus({ ...saved, hasBoundUrl: false, mediaError }),
					).toBe("unavailable");
					expect(
						moqArchiveStatus({ ...saved, hasBoundUrl: true, mediaError }),
					).toBe(mediaError ? "playbackFailed" : "ready");
				}
			}
		}
	});
});
