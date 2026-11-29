import { progressiveTsMuxingSchema } from "@bitovp/core";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { renderLocalized } from "@/test/render";
import type { WizardMuxing } from "./build-plan";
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
