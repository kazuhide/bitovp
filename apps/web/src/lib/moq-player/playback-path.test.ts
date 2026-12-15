import fc from "fast-check";
import { expect, it } from "vitest";
import { moqPlaybackPath } from "./playback-path";

it("builds the standalone URL for exactly the selected channel and run, without inheriting query or fragment state", () => {
	fc.assert(
		fc.property(fc.uuid(), fc.uuid(), fc.string(), (channel, run, query) => {
			const base = `https://local.test/live?tab=${encodeURIComponent(query)}#old`;
			const path = moqPlaybackPath(channel, run);
			expect(moqPlaybackPath(channel.toUpperCase(), run.toUpperCase())).toBe(
				path,
			);
			expect(new URL(path ?? "", base).href).toBe(
				`https://local.test/live/${channel}/runs/${run}/moq#moq-preview`,
			);
		}),
	);
});

it("omits links for missing or malformed identifiers", () => {
	fc.assert(
		fc.property(
			fc.uuid(),
			fc.constantFrom("", "/", "?", "#", "%", " "),
			fc.string(),
			(id, sep, suffix) => {
				const invalid = sep ? id + sep + suffix : "";
				expect(moqPlaybackPath(id, invalid)).toBeNull();
				expect(moqPlaybackPath(invalid, id)).toBeNull();
			},
		),
	);
});
