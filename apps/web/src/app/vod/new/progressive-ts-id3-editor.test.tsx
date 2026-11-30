import { progressiveTsMuxingSchema } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import {
	readWizardDraft,
	restoreVodWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { renderLocalized } from "@/test/render";
import { DEFAULT_WIZARD_STATE, type WizardMuxing } from "./build-plan";
import { editFile, FILE_OUTPUT_DEFAULT_STATE } from "./file-output";
import { FileOutputSection } from "./file-output-section";
import { ProgressiveTsId3Editor } from "./progressive-ts-id3-editor";
import { copyRendition } from "./rendition-copy";

const raw = {
	key: "existing",
	format: "RAW",
	positionMode: "TIME",
	time: 3,
	bytes: "SUQzAwAAAAAAAA==",
} as const;

it("authors validated text and frame ID tags while preserving an imported raw packet", async () => {
	const changed = vi.fn();
	function Fixture() {
		const [value, setValue] = useState<WizardMuxing["id3Tags"]>([raw]);
		return (
			<ProgressiveTsId3Editor
				idBase="id3"
				value={value}
				onChange={(next) => {
					setValue(next);
					changed(next);
				}}
			/>
		);
	}
	const user = userEvent.setup();
	renderLocalized(<Fixture />);
	expect(screen.queryByRole("button", { name: "Add text tag" })).toBeNull();
	await user.click(screen.getByText("Timed ID3 tags"));
	expect(
		await screen.findByRole("group", { name: "Imported ID3 packet" }),
	).toHaveTextContent("3 s");
	await user.click(screen.getByRole("button", { name: "Add text tag" }));
	const textTag = within(screen.getByRole("group", { name: "Text tag" }));
	fireEvent.change(textTag.getByLabelText("Frame ID"), {
		target: { value: "tit2" },
	});
	fireEvent.change(textTag.getByLabelText("Text"), {
		target: { value: "Programme" },
	});
	fireEvent.change(textTag.getByLabelText("Time (seconds)"), {
		target: { value: "1.25" },
	});
	await user.click(screen.getByRole("button", { name: "Add frame ID tag" }));
	const frameTag = within(screen.getByRole("group", { name: "Frame ID tag" }));
	await user.selectOptions(frameTag.getByLabelText("Position by"), "FRAME");
	fireEvent.change(frameTag.getByLabelText("Frame ID"), {
		target: { value: "TXXX" },
	});
	fireEvent.change(frameTag.getByLabelText("Frame bytes (Base64)"), {
		target: { value: "bad!" },
	});
	const schema = progressiveTsMuxingSchema.shape.id3Tags;
	expect(schema.safeParse(changed.mock.lastCall?.[0]).success).toBe(false);
	fireEvent.change(frameTag.getByLabelText("Frame bytes (Base64)"), {
		target: { value: "Zml4dHVyZQ==" },
	});
	const saved = schema.parse(changed.mock.lastCall?.[0]);
	expect(saved).toEqual([
		raw,
		{
			key: "id3-2",
			format: "PLAIN_TEXT",
			frameId: "TIT2",
			positionMode: "TIME",
			time: 1.25,
			text: "Programme",
		},
		{
			key: "id3-3",
			format: "FRAME_ID",
			frameId: "TXXX",
			positionMode: "FRAME",
			frame: 0,
			bytes: "Zml4dHVyZQ==",
		},
	]);
});

it("authors RAW ID3 bytes and switches between seconds and frames", async () => {
	const changed = vi.fn();
	function Fixture() {
		const [value, setValue] = useState<WizardMuxing["id3Tags"]>();
		return (
			<ProgressiveTsId3Editor
				idBase="raw"
				value={value}
				onChange={(next) => {
					setValue(next);
					changed(next);
				}}
			/>
		);
	}
	renderLocalized(<Fixture />);
	const user = userEvent.setup();
	await user.click(screen.getByText("Timed ID3 tags"));
	await user.click(
		await screen.findByRole("button", { name: "Add raw ID3 tag" }),
	);
	const packet = within(screen.getByRole("group", { name: "Raw ID3 packet" }));
	expect(packet.queryByLabelText("Frame ID")).toBeNull();
	fireEvent.change(packet.getByLabelText("ID3 tag bytes (Base64)"), {
		target: { value: "SUQzAwAAAAAAAA==" },
	});
	fireEvent.change(packet.getByLabelText("Time (seconds)"), {
		target: { value: "1.25" },
	});
	expect(changed.mock.lastCall?.[0]).toEqual([
		{
			key: "id3-1",
			format: "RAW",
			rawBytesAuthored: true,
			positionMode: "TIME",
			time: 1.25,
			bytes: "SUQzAwAAAAAAAA==",
		},
	]);
	await user.selectOptions(packet.getByLabelText("Position by"), "FRAME");
	fireEvent.change(packet.getByLabelText("Frame number"), {
		target: { value: "24" },
	});
	expect(changed.mock.lastCall?.[0]).toEqual([
		{
			key: "id3-1",
			format: "RAW",
			rawBytesAuthored: true,
			positionMode: "FRAME",
			frame: 24,
			bytes: "SUQzAwAAAAAAAA==",
		},
	]);
});

it("restores authored RAW ID3 placement without bytes or stale imported packets", () => {
	const base = structuredClone(DEFAULT_WIZARD_STATE);
	const video = base.videos[0];
	if (!video) throw new Error("Expected a video rendition");
	const removed = { ...raw, key: "id3-1", bytes: "SUQzBAAAAAAAAA==" };
	video.muxing = {
		kind: "PROGRESSIVE_TS",
		filename: "programme.ts",
		rawId3SourceMuxingKey: "v360",
		id3Tags: [removed, raw],
	};
	const authored = [
		{
			key: "id3-1",
			format: "RAW",
			rawBytesAuthored: true,
			positionMode: "TIME",
			time: 1.5,
			bytes: "SUQzAwAAAAAAAQ==",
		},
		{
			key: "id3-2",
			format: "RAW",
			rawBytesAuthored: true,
			positionMode: "FRAME",
			frame: 42,
			bytes: "SUQzAwAAAAAAAg==",
		},
	] as const;
	const edited = {
		...base,
		videos: [
			{ ...video, muxing: { ...video.muxing, id3Tags: [...authored, raw] } },
		],
	};
	const key = "authored-raw-id3-placement";
	try {
		const serialized = writeWizardDraft(key, "vod", edited, 4);
		expect(serialized).toBeDefined();
		for (const { bytes } of [...authored, raw, removed])
			expect(serialized).not.toContain(bytes);
		const draft = readWizardDraft(key, "vod");
		if (!draft) throw new Error("Expected a saved RAW ID3 draft");
		const restored = restoreVodWizardDraft(base, draft);
		expect(restored.videos[0]?.muxing?.id3Tags).toEqual([
			...authored.map((tag) => ({ ...tag, bytes: "" })),
			raw,
		]);
	} finally {
		localStorage.removeItem(key);
	}
});

it("applies file editor metadata changes and keeps copies independently editable", () => {
	const state = structuredClone(FILE_OUTPUT_DEFAULT_STATE);
	const edited = {
		...state,
		...editFile(state, 0, { kind: "PROGRESSIVE_TS", id3Tags: [raw] }),
	};
	const video = edited.videos[0];
	if (!video) throw new Error("Expected a file rendition");
	expect(video.muxing?.id3Tags).toEqual([raw]);
	const copied = copyRendition(video, "copy");
	expect(copied.muxing?.id3Tags).toEqual([raw]);
	expect(copied.muxing?.id3Tags).not.toBe(video.muxing?.id3Tags);
	const cleared = editFile(edited, 0, { id3Tags: undefined });
	expect(cleared.videos[0]?.muxing?.id3Tags).toBeUndefined();
	expect(video.muxing?.id3Tags).toEqual([raw]);
});

it.each([
	["PROGRESSIVE_TS", true],
	["BROADCAST_TS", false],
	["MP4", false],
] as const)("renders the timed ID3 editor for eligible files only (%s)", (kind, visible) => {
	const state = structuredClone(FILE_OUTPUT_DEFAULT_STATE);
	const file = state.videos[0];
	if (!file) throw new Error("Expected a file rendition");
	file.muxing = { ...file.muxing, kind };
	renderLocalized(<FileOutputSection state={state} onPatch={vi.fn()} />);
	expect(screen.queryByText("Timed ID3 tags") !== null).toBe(visible);
});
