import { textFilterSchema } from "@bitovp/core";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	mergeWizardDraft,
	readWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { renderWithQuery as render } from "@/test/render";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardFilter,
} from "./build-plan";
import { editFilter } from "./filter-editing";
import { MediaFilterEditor, newFilter } from "./media-filter-editor";

describe("media filter editor", () => {
	it("edits shared resource details and keeps them when switching filter models", async () => {
		const onChange = vi.fn();
		const filter = {
			...newFilter("filter1", "TEXT"),
			name: "Programme filter",
			description: "Delivery version",
		};
		render(
			<MediaFilterEditor
				idBase="filter"
				filter={filter}
				inputFiles={[]}
				onChange={onChange}
			/>,
		);
		expect(screen.queryByLabelText("Name")).toBeNull();
		await userEvent.click(screen.getByText("Resource details"));
		fireEvent.change(await screen.findByLabelText("Name"), {
			target: { value: "Published filter" },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			...filter,
			name: "Published filter",
		});
		fireEvent.change(screen.getByLabelText("Description"), {
			target: { value: "" },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			...filter,
			description: undefined,
		});
		fireEvent.change(screen.getByLabelText("Filter type"), {
			target: { value: "DEINTERLACE" },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			key: "filter1",
			name: "Programme filter",
			description: "Delivery version",
		});
	});
	it.each([
		"DENOISE_HQDN3D",
		"UNSHARP",
	] as const)("authors %s and keeps explanations in tooltips", (kind) => {
		const onChange = vi.fn();
		render(
			<MediaFilterEditor
				idBase="new-filter"
				filter={newFilter("f", kind)}
				inputFiles={[]}
				onChange={onChange}
			/>,
		);
		const label = kind === "UNSHARP" ? "Luma strength" : "Spatial luma";
		fireEvent.change(screen.getByLabelText(label), { target: { value: "0" } });
		expect(onChange).toHaveBeenLastCalledWith({
			key: "f",
			kind,
			[kind === "UNSHARP" ? "lumaEffectStrength" : "lumaSpatial"]: 0,
		});
	});
	it("uses enum selectors and switches type without retaining incompatible parameters", () => {
		const onChange = vi.fn();
		render(
			<MediaFilterEditor
				idBase="filter"
				filter={newFilter("filter1", "TEXT")}
				inputFiles={[]}
				onChange={onChange}
			/>,
		);
		expect(screen.getByLabelText("Font").tagName).toBe("SELECT");
		fireEvent.change(screen.getByLabelText("Filter type"), {
			target: { value: "ROTATE" },
		});
		expect(onChange).toHaveBeenCalledWith({
			key: "filter1",
			kind: "ROTATE",
			rotation: 90,
		});
	});
	it("keeps numeric zero and omission distinct", () => {
		const onChange = vi.fn();
		render(
			<MediaFilterEditor
				idBase="filter"
				filter={newFilter("volume", "AUDIO_VOLUME")}
				inputFiles={[]}
				onChange={onChange}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Volume"), {
			target: { value: "0" },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			key: "volume",
			kind: "AUDIO_VOLUME",
			volume: 0,
			unit: "PERCENT",
		});
		fireEvent.change(screen.getByLabelText("Sample format"), {
			target: { value: "FLT" },
		});
		expect(onChange).toHaveBeenLastCalledWith({
			key: "volume",
			kind: "AUDIO_VOLUME",
			volume: 100,
			unit: "PERCENT",
			format: "FLT",
		});
	});
	it("changes one of two filters sharing a copied logo without replacing the other image", () => {
		const form = structuredClone(DEFAULT_WIZARD_STATE);
		const media = form.inputFiles[0];
		if (!media) throw new Error("missing input");
		const image = {
			...media,
			key: "logo",
			purpose: "FILTER_IMAGE" as const,
			path: "old.png",
		};
		form.inputFiles.push(image);
		const previous: WizardFilter = {
			key: "left",
			kind: "WATERMARK",
			inputKey: image.key,
			imagePath: image.path,
		};
		form.filters = [previous, { ...previous, key: "right" }];
		const next = editFilter(form, 0, { ...previous, imagePath: "new.png" });
		expect(next.filters).toMatchObject([
			{ inputKey: "logo-2", imagePath: "new.png" },
			{ inputKey: "logo", imagePath: "old.png" },
		]);
		expect(
			next.inputFiles?.filter((f) => f.purpose === "FILTER_IMAGE"),
		).toMatchObject([
			{ key: "logo", path: "old.png" },
			{ key: "logo-2", path: "new.png" },
		]);
	});
	it.each([
		["WATERMARK", "other-logo"],
		["WATERMARK", "media"],
		["ENHANCED_WATERMARK", "other-logo"],
		["ENHANCED_WATERMARK", "media"],
	] as const)("moves the same %s logo to the storage selected via %s", (kind, target) => {
		const form = structuredClone(DEFAULT_WIZARD_STATE);
		const first = form.inputFiles[0];
		if (!first) throw new Error("missing media");
		const media = {
			...first,
			key: "media",
			inputKey: "media",
			bucket: "second",
			path: "picture.mp4",
		};
		const logo = {
			...media,
			key: "old-logo",
			bucket: "first",
			purpose: "FILTER_IMAGE" as const,
			path: "original.png",
		};
		const other = {
			...logo,
			key: "other-logo",
			bucket: "second",
			path: "other.png",
		};
		form.inputFiles =
			target === "media" ? [media, logo, other] : [other, media, logo];
		const prior = {
			kind,
			key: "first",
			inputKey: target === "media" ? media.key : logo.key,
			imagePath: logo.path,
		};
		form.filters = [
			prior,
			{ ...prior, key: "second", inputKey: other.key, imagePath: other.path },
		];
		const onChange = (next: WizardFilter, selected?: boolean) =>
			Object.assign(
				form,
				editFilter(form, 0, next, { storageSelected: selected }),
			);
		render(
			<MediaFilterEditor
				idBase="logo"
				filter={prior}
				inputFiles={form.inputFiles}
				onChange={onChange}
			/>,
		);
		fireEvent.change(screen.getByLabelText("Image input storage"), {
			target: { value: target },
		});
		const plan = buildPlan(form);
		const results = plan.filters?.map(
			(f) =>
				(f.kind === "WATERMARK" || f.kind === "ENHANCED_WATERMARK") && [
					f.imagePath,
					plan.inputs.find((input) => input.key === f.inputKey),
				],
		);
		expect(results).toMatchObject([
			["original.png", { bucket: "second" }],
			["other.png", { bucket: "second" }],
		]);
	});
	it("selects credential-backed storage references and preserves a missing selection", () => {
		const onChange = vi.fn();
		render(
			<MediaFilterEditor
				idBase="filter"
				filter={{
					key: "image",
					kind: "WATERMARK",
					inputKey: "missing",
					imagePath: "logo.png",
				}}
				inputFiles={[
					{
						key: "file",
						inputKey: "storage",
						kind: "S3",
						bucket: "bucket",
						path: "video.mp4",
						credentialId: "credential",
					},
				]}
				onChange={onChange}
			/>,
		);
		expect(screen.getByLabelText("Image input storage")).toHaveValue("missing");
		fireEvent.change(screen.getByLabelText("Image input storage"), {
			target: { value: "file" },
		});
		expect(onChange).toHaveBeenLastCalledWith(
			expect.objectContaining({ inputKey: "file", imagePath: "logo.png" }),
			true,
		);
	});
});

it("authors timecode, rational FPS, and relative font size using the VOD Text controls", async () => {
	function Editor() {
		const [filter, setFilter] = useState(newFilter("burn-in", "TEXT"));
		return (
			<MediaFilterEditor
				idBase="text"
				filter={filter}
				inputFiles={[]}
				onChange={setFilter}
			/>
		);
	}
	render(<Editor />);
	expect(screen.getByRole("textbox", { name: "Text" })).toHaveValue("Text");
	await userEvent.selectOptions(
		screen.getByLabelText("Overlay content"),
		"timecode",
	);
	expect(screen.queryByRole("textbox", { name: "Text" })).toBeNull();
	fireEvent.change(screen.getByLabelText("Start timecode"), {
		target: { value: "00:01:00;02" },
	});
	fireEvent.change(screen.getByLabelText("Timecode frame rate (fps)"), {
		target: { value: "30000/1001" },
	});
	await userEvent.selectOptions(
		screen.getByLabelText("Font sizing"),
		"relative",
	);
	expect(
		screen.queryByRole("spinbutton", { name: "Font size (px)" }),
	).toBeNull();
	fireEvent.change(screen.getByLabelText("Font size expression"), {
		target: { value: "h/16" },
	});
	expect(screen.getByLabelText("Start timecode")).toHaveValue("00:01:00;02");
	expect(screen.getByLabelText("Timecode frame rate (fps)")).toHaveValue(
		"30000/1001",
	);
	expect(screen.getByLabelText("Font size expression")).toHaveValue("h/16");
	await userEvent.selectOptions(
		screen.getByLabelText("Overlay content"),
		"text",
	);
	expect(screen.queryByLabelText("Timecode frame rate (fps)")).toBeNull();
	expect(screen.getByRole("textbox", { name: "Text" })).toHaveValue("Text");
});

it("restores a conditional font size expression in the mounted VOD Text editor", async () => {
	const key = "conditional-font-size";
	const expression = "if(gte(h,1080),48,24)";
	let authored = newFilter("clock", "TEXT");
	function Editor() {
		const [filter, setFilter] = useState(authored);
		return (
			<MediaFilterEditor
				idBase="text"
				filter={filter}
				inputFiles={[]}
				onChange={(next) => {
					authored = next;
					setFilter(next);
				}}
			/>
		);
	}
	const view = render(<Editor />);
	await userEvent.selectOptions(
		screen.getByLabelText("Overlay content"),
		"timecode",
	);
	await userEvent.selectOptions(
		screen.getByLabelText("Font sizing"),
		"relative",
	);
	fireEvent.change(screen.getByLabelText("Font size expression"), {
		target: { value: expression },
	});
	writeWizardDraft(
		key,
		"vod",
		{ ...DEFAULT_WIZARD_STATE, filters: [authored] },
		2,
	);
	view.unmount();

	const draft = readWizardDraft(key, "vod");
	if (!draft) throw new Error("Expected the TextFilter draft");
	const restored = mergeWizardDraft(DEFAULT_WIZARD_STATE, draft.value, "vod")
		.filters?.[0];
	if (!restored) throw new Error("Expected the TextFilter");
	render(
		<MediaFilterEditor
			idBase="text"
			filter={restored}
			inputFiles={[]}
			onChange={vi.fn()}
		/>,
	);
	expect(screen.getByLabelText("Font size expression")).toHaveValue(expression);
	expect(textFilterSchema.parse(restored).fontSizeExpression).toBe(expression);
});

it("selects a recorded prepared input rate in the TextFilter through its rate control", async () => {
	const onChange = vi.fn();
	const filter = {
		key: "source",
		kind: "TEXT",
		timecode: "00:00:00:00",
		x: "5",
		y: "5",
	} as const;
	render(
		<MediaFilterEditor
			idBase="text"
			filter={filter}
			inputFiles={[]}
			onChange={onChange}
			sourceFrameRate={{ num: 24000, den: 1001, kind: "prepared" }}
		/>,
	);
	await userEvent.click(
		screen.getByRole("button", { name: "Use prepared input FPS (24000/1001)" }),
	);
	expect(onChange).toHaveBeenLastCalledWith({ ...filter, rate: "24000/1001" });
});
