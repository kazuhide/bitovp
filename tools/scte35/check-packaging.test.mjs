import assert from "node:assert/strict";
import test from "node:test";
import {
	hlsBreaks,
	matchesTiming,
	spliceBoxes,
	verifyCarriers,
} from "./check-packaging.mjs";
import { signals } from "./fixture.mjs";

const sections = signals.map(([, binary]) => binary);
const starts = [sections[0], sections[2], sections[4]];

function box(type, content) {
	const data = Buffer.alloc(content.length + 8);
	data.writeUInt32BE(data.length);
	data.write(type, 4);
	content.copy(data, 8);
	return data;
}

test("read the binary payload of top-level SCTE-35 emsg v1 only", () => {
	const event = (scheme) =>
		box(
			"emsg",
			Buffer.concat([
				Buffer.from([1]),
				Buffer.alloc(23),
				Buffer.from(`${scheme}\0value\0`),
				Buffer.from(sections[1], "base64"),
			]),
		);
	const cue = event("urn:scte:scte35:2013:bin");
	const segment = Buffer.concat([
		box("mdat", cue),
		event("urn:unrelated"),
		cue,
	]);
	assert.deepEqual(spliceBoxes(segment), [sections[1]]);
	assert.throws(() => spliceBoxes(segment.subarray(0, -1)), /size/);
	const malformed = box("emsg", Buffer.from([1]));
	assert.throws(() => spliceBoxes(malformed), /Truncated/);
});

test("measure actual intervals even with zero-length or contradictory declared durations", () => {
	const range = hlsBreaks(
		"#EXTINF:20,\r\n#EXT-X-CUE-OUT:12\r\n#EXT-X-CUE-IN\r\n#EXTINF:24,\r\n#EXT-X-CUE-OUT:12\r\n#EXTINF:4,\r\n#EXT-X-CUE-IN",
	);
	assert.deepEqual(range, [
		[20, 20],
		[44, 48],
	]);
	assert.throws(() => hlsBreaks("#EXT-X-CUE-OUT:12"), /Missing/);
	assert.throws(() => hlsBreaks("#EXT-X-CUE-IN"), /without/);
	assert.throws(() => hlsBreaks("#EXT-X-CUE-OUT\n#EXT-X-CUE-OUT"), /Second/);
	assert.throws(() => hlsBreaks("#EXTINF:NaN,"));
});

test("require both media playlists and check both ends to within 50 ms", () => {
	const good = [
		[20, 32],
		[44, 56],
		[64, 72],
	];
	const testEnd = (end) =>
		matchesTiming([good, [...good.slice(0, 2), [64, end]]]);
	assert(testEnd(72.049));
	assert(!testEnd(72.05));
	assert(!testEnd(71.95));
	assert(!matchesTiming([[[20.06, 32], ...good.slice(1)], good]));
	assert(!matchesTiming([good]));
	assert(!matchesTiming([good, good.slice(1)]));
});

test("match each carrier independently, including missing, duplicated and changed source sections", () => {
	const playlist = starts
		.map(
			(s) =>
				"#EXT-X-DATERANGE:SCTE35-OUT=0x" +
				Buffer.from(s, "base64").toString("hex") +
				"\n#EXT-X-CUE-OUT:0\n#EXT-X-CUE-IN",
		)
		.join("\n");
	const mpd =
		'<EventStream schemeIdUri="urn:scte:scte35:2014:xml+bin">' +
		starts.map((s) => `<Event><Binary>${s}</Binary></Event>`).join("") +
		"</EventStream><Representation/>";
	const positive = {
		playlists: [playlist, playlist],
		mpd,
		boxes: sections.toReversed(),
	};
	assert(!matchesTiming(verifyCarriers(positive, true)));
	assert.throws(
		() =>
			verifyCarriers(
				{
					...positive,
					playlists: [playlist, playlist.replace("0xfc", "0xfd")],
				},
				true,
			),
		/HLS/,
	);
	assert.throws(
		() =>
			verifyCarriers({ ...positive, mpd: mpd.replace(starts[1], "") }, true),
		/DASH/,
	);
	assert.throws(
		() =>
			verifyCarriers(
				{ ...positive, boxes: [sections[1], ...sections.slice(1)] },
				true,
			),
		/emsg/,
	);
	const control = {
		playlists: ["#EXTINF:4,", "#EXTINF:4,"],
		mpd: "<Representation/>",
		boxes: [],
	};
	assert.deepEqual(verifyCarriers(control, false), [[], []]);
	assert.throws(
		() => verifyCarriers({ ...control, boxes: [sections[0]] }, false),
		/emsg/,
	);
});
