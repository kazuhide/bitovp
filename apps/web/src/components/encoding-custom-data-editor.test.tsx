import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type EncodingCustomData,
	encodingPlanSchema,
	liveChannelPlanSchema,
} from "@bitovp/core";
import { buildPlan, tryImportPresetIntoWizard } from "@bitovp/core/wizard";
import { fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vitest";
import { buildLiveChannelPlan } from "@/app/live/new/build-live-plan";
import { tryImportLiveChannelIntoWizard } from "@/app/live/new/live-plan-to-wizard";
import { renderLocalized } from "@/test/render";
import { EncodingCustomDataEditor } from "./encoding-custom-data-editor";

function EditorFixture() {
	const [value, setValue] = useState<EncodingCustomData>();
	return <EncodingCustomDataEditor value={value} onChange={setValue} />;
}

it("adds, edits and removes a typed custom metadata field", () => {
	renderLocalized(<EditorFixture />);
	fireEvent.click(screen.getByRole("button", { name: "Add field" }));
	fireEvent.change(screen.getByLabelText("Key"), {
		target: { value: "reviewed" },
	});
	fireEvent.change(screen.getByLabelText("Value type"), {
		target: { value: "boolean" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(screen.getByText("false")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Edit reviewed" }));
	fireEvent.change(screen.getByLabelText("Value"), {
		target: { value: "true" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(screen.getByText("true")).toBeVisible();
	fireEvent.click(
		screen.getByRole("button", { name: "Remove field reviewed" }),
	);
	expect(screen.queryByText("reviewed")).toBeNull();
});

it("rejects reserved keys, invalid JSON, and duplicate keys in the editor", () => {
	renderLocalized(<EditorFixture />);
	fireEvent.click(screen.getByRole("button", { name: "Add field" }));
	const key = screen.getByLabelText("Key");
	fireEvent.change(key, { target: { value: "bitovp" } });
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(screen.getByText("This key is reserved.")).toBeVisible();
	fireEvent.change(key, { target: { value: "chapter" } });
	fireEvent.change(screen.getByLabelText("Value type"), {
		target: { value: "json" },
	});
	const value = screen.getByLabelText("Value");
	fireEvent.change(value, { target: { value: "{unclosed" } });
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(screen.getByText("Enter a valid value.")).toBeVisible();
	fireEvent.change(value, { target: { value: '{"index":0}' } });
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(screen.getByText('{"index":0}')).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Add field" }));
	fireEvent.change(screen.getByLabelText("Key"), {
		target: { value: "chapter" },
	});
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	expect(screen.getByText("Keys must be unique.")).toBeVisible();
});

const loadFixture = (name: string) =>
	JSON.parse(
		readFileSync(
			join(__dirname, "../../../../packages/core/src", name),
			"utf8",
		),
	);

const metadata = {
	region: "Osaka",
	reviewed: false,
	cue: 0,
	chapter: { names: ["Opening", null] },
};

it("retains VOD custom metadata when a plan is opened in the form", () => {
	const raw = loadFixture(
		"plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json",
	);
	raw.bitmovin.customData = metadata;
	const result = tryImportPresetIntoWizard(raw);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.reasonKey);
	expect(buildPlan(result.state).bitmovin.customData).toEqual(metadata);
});

it.each([
	[],
	"text",
	null,
	{ bitovp: {} },
	{ "": "empty" },
])("rejects invalid custom metadata in both plan schemas (%j)", (customData) => {
	const vod = loadFixture(
		"plan/__fixtures__/fixed-bitrate-hls-on-aws.plan.json",
	);
	vod.bitmovin.customData = customData;
	expect(encodingPlanSchema.safeParse(vod).success).toBe(false);
	const live = loadFixture("live/__fixtures__/live-rtmp-simple.plan.json");
	live.bitmovin.customData = customData;
	expect(liveChannelPlanSchema.safeParse(live).success).toBe(false);
});

it("retains Live custom metadata when a channel plan is opened in the form", () => {
	const raw = loadFixture("live/__fixtures__/live-rtmp-simple.plan.json");
	raw.bitmovin.customData = metadata;
	const result = tryImportLiveChannelIntoWizard(raw);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.reasonKey);
	expect(
		liveChannelPlanSchema.parse(buildLiveChannelPlan(result.state)).bitmovin
			.customData,
	).toEqual(metadata);
});
