import { describe, expect, it } from "vitest";
import {
	joinOutputName,
	liveOutputName,
	renameLiveOutputBase,
	renameOutputBase,
	splitLiveOutputFolder,
	splitOutputFolder,
} from "./output-path";

describe("joinOutputName", () => {
	it("joins folder and name with a single slash", () => {
		expect(joinOutputName("output", "chan")).toBe("output/chan");
	});
	it("trims a trailing slash on the folder and stray slashes on the name", () => {
		expect(joinOutputName("output/", "chan")).toBe("output/chan");
		expect(joinOutputName("output", "/chan/")).toBe("output/chan");
	});
	it("degrades to just one side when the other is empty", () => {
		expect(joinOutputName("", "chan")).toBe("chan");
		expect(joinOutputName("output", "")).toBe("output");
		expect(joinOutputName("", "")).toBe("");
	});
});

describe("splitOutputFolder", () => {
	it("recovers the folder when the base ends with /name", () => {
		expect(splitOutputFolder("output/chan", "chan")).toBe("output");
		expect(splitOutputFolder("a/b/chan", "chan")).toBe("a/b");
	});
	it("returns an empty folder when the base IS the name", () => {
		expect(splitOutputFolder("chan", "chan")).toBe("");
	});
	it("returns null when the base does not follow the name-suffix pattern", () => {
		// Imported/hand-set paths whose tail is not the name → caller shows base as-is.
		expect(
			splitOutputFolder(
				"output/live-rtmp-simple",
				"Live RTMP Channel (live-rtmp-simple)",
			),
		).toBeNull();
		expect(splitOutputFolder("output/channel", "chan")).toBeNull();
	});
	it("treats an empty name as 'no suffix' and returns the whole base", () => {
		expect(splitOutputFolder("output/x", "")).toBe("output/x");
	});
});

describe("renameOutputBase", () => {
	it("re-namespaces a base that follows the folder/oldName shape", () => {
		expect(renameOutputBase("output/old", "old", "new")).toBe("output/new");
		expect(renameOutputBase("old", "old", "new")).toBe("new");
	});
	it("leaves a hand-set / divergent base untouched", () => {
		expect(renameOutputBase("output/custom", "old", "new")).toBe(
			"output/custom",
		);
	});
});

describe("join/split round-trip", () => {
	it("split inverts join for sane folder/name pairs", () => {
		for (const [folder, name] of [
			["output", "chan"],
			["a/b/c", "my-channel"],
			["", "solo"],
		] as const) {
			expect(splitOutputFolder(joinOutputName(folder, name), name)).toBe(
				folder,
			);
		}
	});
});

it("renames copied manifest bases with a trailing slash", () => {
	expect(splitOutputFolder("exports/source/", "source")).toBe("exports");
	expect(renameOutputBase("exports/source/", "source", "new")).toBe(
		"exports/new/",
	);
	expect(renameOutputBase("source/", "source", "new")).toBe("new/");
	expect(renameOutputBase("exports/custom/", "source", "new")).toBe(
		"exports/custom/",
	);
});

describe("live output folder names", () => {
	it("keeps existing safe names and produces a single segment for other names", () => {
		expect(liveOutputName("")).toBe("");
		expect(liveOutputName("Main_720.v2-backup")).toBe("Main_720.v2-backup");
		expect(liveOutputName("Émission • édition")).toMatch(
			/^emission-edition~[a-f0-9]{16}$/,
		);
		for (const raw of ["../?a#b\\c", "..", "ニュース", " ", "Line\n"])
			expect(liveOutputName(raw)).toMatch(/^[a-z0-9-]+~[a-f0-9]{16}$/);
	});

	it("distinguishes names that normalize to the same readable segment", () => {
		const names = [
			"grafana-live",
			"Grafana Live",
			"Grafana • Live",
			"ニュース",
			"速報",
			"放送😀",
			"放送😁",
		];
		const segments = names.map(liveOutputName);
		expect(new Set(segments).size).toBe(names.length);
		expect(liveOutputName("Grafana Live")).toBe(segments[1]);
	});

	it("recognizes older drafts and only renames matching generated paths", () => {
		const name = "Old • event";
		const newName = "次の配信";
		const legacy = `events/${name}/`;
		const generated = `events/${liveOutputName(name)}/`;
		for (const path of [legacy, generated]) {
			expect(splitLiveOutputFolder(path, name)).toBe("events");
			expect(renameLiveOutputBase(path, name, name)).toBe(path);
			expect(renameLiveOutputBase(path, name, newName)).toBe(
				`events/${liveOutputName(newName)}/`,
			);
		}
		const custom = "events/旧版 • source/";
		expect(splitLiveOutputFolder(custom, name)).toBeNull();
		expect(renameLiveOutputBase(custom, name, newName)).toBe(custom);
	});
});
