import { expect, it } from "vitest";
import { liveEncoderSupports2295 } from "./encoder-version";

it.each([
	["1.999.999", false],
	["2.99.999", false],
	["2.294.99", false],
	["2.295.0", true],
	["2.295.1", true],
	["3.0.0", true],
	["STABLE", undefined],
	["BETA", undefined],
	["2.295", undefined],
	["2.295.0-beta", undefined],
	["2.295.9007199254740992", undefined],
])("checks the 2.295.0 Live feature boundary for %s", (version, support) => {
	expect(liveEncoderSupports2295(version)).toBe(support);
});
