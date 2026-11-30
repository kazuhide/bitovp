import { expect, it } from "vitest";
import { vodDestinationPath } from "./vod-destination-path";

it.each([
	["bitrate", "300000", "600000"],
	["height", "360", "720"],
	["width", "640", "1280"],
	["uuid", "9f2c1b47", "8e21c4b0"],
])("binds repeated Per-Title %s fields to the same value", (field, same, different) => {
	const directory = vodDestinationPath(`job/{${field}}/part-{${field}}/`, true);
	const own = `job/${same}/part-${same}/`;
	expect(directory.prefix).toBe("job/");
	expect(directory.directoryOf(`${own}clip.mp4`)).toBe(own);
	expect(
		directory.directoryOf(`job/${same}/part-${different}/clip.mp4`),
	).toBeUndefined();
});

it("keeps distinct Per-Title dimensions independent and directory literals intact", () => {
	const { directoryOf } = vodDestinationPath(
		"job/{rand_chars:4}/{height}p_{width}/{bitrate}/",
		true,
	);
	const own = "job/{rand_chars:4}/360p_640/300000/";
	expect(directoryOf(`${own}clip.mp4`)).toBe(own);
	expect(directoryOf("job/Ab12/360p_640/300000/clip.mp4")).toBeUndefined();
});

it("keeps literal path tokens fixed outside Per-Title and retains its unexpanded-path diagnostic", () => {
	const own = "job/{bitrate}/{bitrate}/";
	const literal = vodDestinationPath(own, false);
	const perTitle = vodDestinationPath(own, true);
	expect(literal.directoryOf(`${own}clip.mp4`)).toBe(own);
	expect(literal.directoryOf("job/300000/300000/clip.mp4")).toBeUndefined();
	expect(perTitle.directoryOf(`${own}clip.mp4`)).toBeUndefined();
	expect(perTitle.directoryOf(`${own}clip.mp4`, true)).toBe(own);
});
