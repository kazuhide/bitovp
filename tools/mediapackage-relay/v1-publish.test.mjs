import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { createHlsPublisher } from "./v1-publish.mjs";

const master = "channel.m3u8";
const packet = Buffer.alloc(188 * 2, 0x47);
const variant =
	'#EXT-X-STREAM-INF:BANDWIDTH=600000,CODECS="avc1.64000d,mp4a.40.2",RESOLUTION=320x180,CLOSED-CAPTIONS=NONE';
function media(prefix, start = 0, count = 2, closed = false) {
	const lines = [
		"#EXTM3U",
		"#EXT-X-VERSION:6",
		"#EXT-X-TARGETDURATION:6",
		`#EXT-X-MEDIA-SEQUENCE:${start}`,
		"#EXT-X-INDEPENDENT-SEGMENTS",
	];
	for (let i = 0; i < count; i++) {
		lines.push("#EXTINF:6.000000,", `${prefix}-${start + i}.ts`);
	}
	if (closed) lines.push("#EXT-X-ENDLIST");
	return `${lines.join("\r\n")}\r\n`;
}
async function directory(t) {
	const dir = await mkdtemp(join(tmpdir(), "v1-publish-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}
function fixture(stateFile, tracks = ["video"]) {
	const source = new Map([
		[
			master,
			["#EXTM3U", ...tracks.flatMap((name) => [variant, `${name}.m3u8`])].join(
				"\n",
			),
		],
	]);
	for (const track of tracks) source.set(`${track}.m3u8`, media(track));
	const sent = [];
	const reads = [];
	const options = {
		identity: "private run identity",
		stateFile,
		read: async (name) => {
			reads.push(name);
			if (source.has(name)) return Buffer.from(source.get(name));
			if (name.endsWith(".ts")) return packet;
			throw new Error("missing source");
		},
		put: async (name, body, type) => {
			sent.push(name);
			assert.equal(
				type,
				name.endsWith(".ts") ? "video/mp2t" : "application/vnd.apple.mpegurl",
			);
			assert.deepEqual(
				body,
				source.has(name) ? Buffer.from(source.get(name)) : packet,
			);
		},
	};
	return {
		source,
		sent,
		reads,
		options,
		start: (extra = {}) => createHlsPublisher({ ...options, ...extra }),
	};
}

test("two variants publish dependencies first, reuse confirmed TS across restarts, catch up and finalize", async (t) => {
	const file = join(await directory(t), "state");
	const { source, sent, reads, start } = fixture(file, ["a", "b"]);
	const live = start();
	assert.deepEqual(await live.sync(), { segments: 4, playlists: 3 });
	assert.deepEqual(sent, [
		"a-0.ts",
		"a-1.ts",
		"b-0.ts",
		"b-1.ts",
		"a.m3u8",
		"b.m3u8",
		master,
	]);
	assert.equal((await stat(file)).mode & 0o777, 0o600);
	assert.ok(!(await readFile(file, "utf8")).includes("private run identity"));
	sent.length = 0;
	reads.length = 0;
	assert.deepEqual(await start().sync(), { segments: 0, playlists: 0 });
	assert.deepEqual(reads, [master, "a.m3u8", "b.m3u8"]);
	source.set("b.m3u8", media("b", 1));
	assert.deepEqual(await live.sync(), { segments: 1, playlists: 1 });
	assert.deepEqual(sent, ["b-2.ts", "b.m3u8"]);
	source.set("a.m3u8", media("a", 50, 2, true));
	source.set("b.m3u8", media("b", 51, 2, true));
	assert.deepEqual(await start().sync(), {
		segments: 4,
		playlists: 2,
		ended: true,
	});
	source.set("a.m3u8", media("a", 52));
	await assert.rejects(start().sync(), /Conflicting/);
});

test("invalid graphs fail before a single TS is sent", async (t) => {
	const { source, sent, start } = fixture(join(await directory(t), "state"), [
		"video",
		"late",
	]);
	const parent = source.get(master);
	for (const bad of [
		"#EXTM3U",
		`${parent}\n${variant}`,
		parent.replace(variant, '#EXT-X-I-FRAME-STREAM-INF:URI="x"'),
		parent.replace("video.m3u8", "channel.m3u8"),
		parent.replace("video.m3u8", "late.m3u8"),
		parent.replace("video.m3u8", "sub/child.m3u8"),
		parent.replace("avc1", "mp4a"),
		`${parent}\n#EXT-X-MEDIA:TYPE=AUDIO,URI="external"`,
		`${parent}\n#EXT-X-SESSION-KEY:METHOD=AES-128`,
		`\ufeff${parent}`,
		Buffer.alloc(300000),
		Buffer.from([0xff]),
	]) {
		source.set(master, bad);
		await assert.rejects(start().sync());
	}
	source.set(master, parent);
	const good = media("late");
	for (const bad of [
		media("video"),
		media("late", 0, 0),
		media("late", 0, 257),
		media("late", Number.MAX_SAFE_INTEGER),
		good.replace("late-1.ts", "late-0.ts"),
		good.replace("late-1.ts", "video-1.ts"),
		good.replace("late-1.ts", "late-1.m4s"),
		good.replace("#EXTINF:6", "#EXTINF:9"),
		good.replace("#EXT-X-TARGETDURATION:6", ""),
		good.replace("#EXT-X-MEDIA-SEQUENCE:0", ""),
		good.replace("#EXTINF:6.000000,", ""),
		good.replace("#EXTINF", "#EXT-X-ENDLIST\n#EXTINF"),
		`${good}#EXTINF:1,`,
		`${good}#EXT-X-MAP:URI="init.mp4"`,
		`${good}#EXT-X-BYTERANGE:1`,
		`${good}#EXT-X-KEY:METHOD=AES-128`,
		`${good}#EXT-X-PART:DURATION=0.5,URI="third.ts"`,
	]) {
		source.set("late.m3u8", bad);
		await assert.rejects(start().sync());
	}
	assert.deepEqual(sent, []);
});

test("PBT never follows external or ambiguous names, even in an otherwise valid graph", async (t) => {
	const { source, sent, reads, start } = fixture(
		join(await directory(t), "state"),
	);
	await fc.assert(
		fc.asyncProperty(
			fc.string({ maxLength: 24 }),
			fc.constantFrom("/", "\\", "?", "#", "%", ":", "{", " ", "\u0000"),
			async (value, separator) => {
				reads.length = 0;
				source.set(
					"video.m3u8",
					media("video").replace(
						"video-0.ts",
						() => `seg${separator}${value}-0.ts`,
					),
				);
				await assert.rejects(start().sync());
				assert.deepEqual(reads, [master, "video.m3u8"]);
				assert.deepEqual(sent, []);
			},
		),
		{ seed: 41102, numRuns: 120 },
	);
});

test("PBT every failed PUT blocks dependent publication and recovers after restart", async (t) => {
	const dir = await directory(t);
	let id = 0;
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 6 }),
			fc.integer({ min: 1, max: 4 }),
			fc.nat(),
			async (count, variants, index) => {
				const tracks = Array.from({ length: variants }, (_, i) => `video${i}`);
				const { source, sent, start } = fixture(
					join(dir, String(++id)),
					tracks,
				);
				for (const name of tracks)
					source.set(`${name}.m3u8`, media(name, 2, count));
				const segments = tracks.flatMap((name) =>
					Array.from({ length: count }, (_, i) => `${name}-${i + 2}.ts`),
				);
				const playlists = [...tracks.map((name) => `${name}.m3u8`), master];
				const order = [...segments, ...playlists];
				const stop = index % order.length;
				await assert.rejects(
					start({
						put: async (name) => {
							sent.push(name);
							if (sent.length === stop + 1)
								throw new Error("unknown PUT outcome");
						},
					}).sync(),
					/unknown PUT outcome/,
				);
				assert.deepEqual(sent, order.slice(0, stop + 1));
				sent.length = 0;
				await start().sync();
				assert.deepEqual(sent, stop < segments.length ? order : playlists);
				assert.deepEqual(await start().sync(), { segments: 0, playlists: 0 });
			},
		),
		{ numRuns: 50, seed: 137 },
	);
});

test("PBT a restarted publisher rejects either edge going backwards, even after a timed-out playlist PUT", async (t) => {
	const dir = await directory(t);
	let id = 0;
	const startIndex = fc.integer({ min: 10, max: 10000 });
	const width = fc.integer({ min: 1, max: 7 });
	await fc.assert(
		fc.asyncProperty(
			startIndex,
			width,
			fc.integer({ min: -8, max: 8 }),
			width,
			fc.boolean(),
			async (index, count, shift, size, uncertain) => {
				const { sent, source, start } = fixture(join(dir, String(++id)));
				source.set("video.m3u8", media("video", index, count));
				if (uncertain)
					await assert.rejects(
						start({
							put: async (name) => {
								if (name === "video.m3u8") throw new Error("timeout");
							},
						}).sync(),
						/timeout/,
					);
				else await start().sync();
				source.set("video.m3u8", media("video", index + shift, size));
				sent.length = 0;
				if (shift < 0 || shift + size < count) {
					await assert.rejects(start().sync(), /Conflicting/);
					assert.deepEqual(sent, []);
				} else {
					await start().sync();
					const expected = Array.from(
						{ length: size },
						(_, i) => index + shift + i,
					)
						.filter((n) => n >= index + count)
						.map((n) => `video-${n}.ts`);
					assert.deepEqual(
						sent.filter((name) => name.endsWith(".ts")),
						expected,
					);
				}
			},
		),
		{ numRuns: 60, seed: 8101 },
	);
});

test("rejects malformed TS, missing dependencies, changed overlap and a stale child even when another child advances", async (t) => {
	const { source, start, sent } = fixture(join(await directory(t), "state"), [
		"a",
		"b",
	]);
	for (const invalid of [
		Buffer.alloc(0),
		Buffer.alloc(187),
		Buffer.alloc(188),
		Buffer.concat([packet, Buffer.alloc(188)]),
	]) {
		source.set("a-0.ts", invalid);
		await assert.rejects(start().sync());
		assert.deepEqual(sent, []);
	}
	source.delete("a-0.ts");
	source.delete("b.m3u8");
	await assert.rejects(start().sync(), /missing source/);
	assert.deepEqual(sent, []);
	source.set("b.m3u8", media("b", 2));
	await start().sync();
	sent.length = 0;
	source.set("a.m3u8", media("a", 3));
	for (const bad of [
		media("b", 1),
		media("b", 3).replace("b-3.ts", "b-03.ts"),
		media("b", 3).replace("6.000000", "5.000000"),
		media("b", 3).replace("b-3.ts", "b-0.ts").replace("b-4.ts", "b-1.ts"),
	]) {
		source.set("b.m3u8", bad);
		await assert.rejects(start().sync(), /Conflicting/);
		assert.deepEqual(sent, []);
	}
});

test("no concurrent polls, changed master, wrong run, corrupt or missing checkpoint", async (t) => {
	const file = join(await directory(t), "state");
	const { source, start, sent } = fixture(file);
	const live = start();
	const first = live.sync();
	await assert.rejects(live.sync(), /in progress/);
	await first;
	sent.length = 0;
	await assert.rejects(start({ identity: "other" }).sync(), /checkpoint/);
	source.set(master, source.get(master).replace("600000", "700000"));
	await assert.rejects(start().sync(), /Changed/);
	await writeFile(file, '{"state":{}}');
	await assert.rejects(start().sync(), /checkpoint/);
	await rm(file);
	await assert.rejects(live.sync(), /checkpoint/);
	await assert.rejects(start().sync(), /checkpoint/);
	assert.deepEqual(sent, []);
});

test("shutdown stops after the active object and a new process resumes pending publication", async (t) => {
	const { start, sent, options } = fixture(join(await directory(t), "state"));
	const controller = new AbortController();
	const live = start({
		put: async (...args) => {
			await options.put(...args);
			if (args[0] === "video.m3u8") controller.abort();
		},
	});
	await assert.rejects(live.sync({ signal: controller.signal }), {
		name: "AbortError",
	});
	assert.deepEqual(sent, ["video-0.ts", "video-1.ts", "video.m3u8"]);
	sent.length = 0;
	await start().sync();
	assert.deepEqual(sent, ["video.m3u8", master]);
});

test("preserves FFmpeg program dates and discontinuity sequence for overlapping segments", async (t) => {
	const { start, sent, source } = fixture(join(await directory(t), "state"));
	const date = "#EXT-X-PROGRAM-DATE-TIME:2026-12-15T21:25:05.722+0900\n";
	source.set(
		"video.m3u8",
		media("video").replace(
			"video-1.ts",
			`#EXT-X-DISCONTINUITY\n${date}video-1.ts`,
		),
	);
	await start().sync();
	sent.length = 0;
	const next = media("video", 1)
		.replace("#EXTINF", "#EXT-X-DISCONTINUITY-SEQUENCE:1\n#EXTINF")
		.replace("video-1.ts", `${date}video-1.ts`);
	for (const bad of [
		next.replace("SEQUENCE:1\n#EXTINF", "SEQUENCE:0\n#EXTINF"),
		next.replace(".722+", ".723+"),
	]) {
		source.set("video.m3u8", bad);
		await assert.rejects(start().sync(), /Conflicting v1 segment/);
	}
	source.set("video.m3u8", next);
	await start().sync();
	assert.deepEqual(sent, ["video-2.ts", "video.m3u8"]);
});

test("a restart across disjoint windows cannot roll back a discontinuity", async (t) => {
	const { start, source, sent } = fixture(join(await directory(t), "state"));
	source.set(
		"video.m3u8",
		media("video", 10).replace(
			"video-11.ts",
			"#EXT-X-DISCONTINUITY\nvideo-11.ts",
		),
	);
	await start().sync();
	sent.length = 0;
	source.set("video.m3u8", media("video", 12));
	await assert.rejects(start().sync(), /Conflicting/);
	assert.deepEqual(sent, []);
	source.set(
		"video.m3u8",
		media("video", 12).replace(
			"#EXTINF",
			"#EXT-X-DISCONTINUITY-SEQUENCE:1\n#EXTINF",
		),
	);
	await start().sync();
	assert.deepEqual(sent, ["video-12.ts", "video-13.ts", "video.m3u8"]);
});
