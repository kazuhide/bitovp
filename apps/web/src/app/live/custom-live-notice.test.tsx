import {
	type LiveChannelPlan,
	liveChannelPlanSchema,
	resolveLiveEncodingOption,
} from "@bitovp/core";
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { messagesFor, translate } from "@/lib/i18n";
import { renderLocalized, renderWithQuery } from "@/test/render";
import { ChannelLifecycleActions } from "./[id]/channel-actions";
import { CustomLiveNotice } from "./custom-live-notice";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "./new/build-live-plan";

function compatiblePlan(): LiveChannelPlan {
	return liveChannelPlanSchema.parse(
		buildLiveChannelPlan({
			...DEFAULT_LIVE_WIZARD_STATE,
			name: "HD notice test",
			accountId: "00000000-0000-4000-8000-000000000001",
			inputKind: "RTMP",
			output: {
				...DEFAULT_LIVE_WIZARD_STATE.output,
				credentialId: "00000000-0000-4000-8000-000000000002",
				bucket: "test-output",
				basePath: "test/hd-notice",
			},
			start: {
				...DEFAULT_LIVE_WIZARD_STATE.start,
				streamKey: "syntheticTestKey",
			},
		}),
	);
}

function firstVideo(plan: LiveChannelPlan) {
	const video = plan.renditions.find((r) => r.codec === "H264");
	if (video?.codec !== "H264") throw new Error("H264 fixture missing");
	return video;
}

describe.each([
	"en",
	"ja",
] as const)("Custom Live notice (%s), real policy and catalogue", (locale) => {
	const messages = messagesFor(locale);
	const title = messages.liveWizard.customLiveNotice;
	it("shows the 24/7 limits and billing notice instead of the automatic tier", () => {
		const plan = compatiblePlan();
		plan.start.encodingOption = "CHANNEL";
		firstVideo(plan).rate = 60;
		renderLocalized(<CustomLiveNotice plan={plan} />, locale);
		expect(
			screen.getByRole("note", { name: messages.liveWizard.liveChannel }),
		).toHaveTextContent(messages.liveWizard.channelNotice);
		expect(screen.queryByText(title)).toBeNull();
	});
	it.each([
		"ZIXI",
		"HLS",
	] as const)("explains unconfirmed HD input %s using the real policy", (kind) => {
		const plan = compatiblePlan();
		plan.liveInput =
			kind === "ZIXI"
				? {
						key: plan.liveInput.key,
						kind,
						name: "Test Zixi",
						host: "example.invalid",
						port: 2088,
						stream: "test",
						credentialId: "00000000-0000-4000-8000-000000000001",
					}
				: {
						key: plan.liveInput.key,
						kind,
						name: "Test HLS",
						url: "https://example.invalid/master.m3u8",
					};
		expect(resolveLiveEncodingOption(plan)).toEqual({
			encodingOption: "CUSTOM",
			reasons: [{ code: "INPUT_PROTOCOL", actual: kind }],
		});
		renderLocalized(<CustomLiveNotice plan={plan} />, locale);
		const note = screen.getByRole("note", { name: title });
		expect(note).toHaveTextContent(kind);
		expect(note).toHaveTextContent(
			locale === "ja"
				? "対応を確認できる入力は RTMP・冗長 RTMP・SRT"
				: "inputs are RTMP, redundant RTMP and SRT",
		);
	});

	it.each([
		undefined,
		"AUTO",
		"HD",
		"CUSTOM",
	] as const)("keeps compatible settings quiet with a saved %s tier", (option) => {
		const plan = compatiblePlan();
		if (option === undefined) delete plan.start.encodingOption;
		else plan.start.encodingOption = option;
		expect(resolveLiveEncodingOption(plan)).toEqual({
			encodingOption: "HD",
			reasons: [],
		});
		const { container } = renderLocalized(
			<CustomLiveNotice plan={plan} />,
			locale,
		);
		expect(container).toBeEmptyDOMElement();
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	it.each([
		60, 61,
	])("explains the Custom selection for %sfps before starting", (rate) => {
		const plan = compatiblePlan();
		firstVideo(plan).rate = rate;
		expect(resolveLiveEncodingOption(plan)).toMatchObject({
			encodingOption: "CUSTOM",
			reasons: [{ code: "VIDEO_FRAME_RATE", actual: rate, limit: 30 }],
		});
		renderLocalized(<CustomLiveNotice plan={plan} />, locale);
		const note = screen.getByRole("note", { name: title });
		expect(note).toHaveTextContent(
			translate(messages, "liveWizard.customFps", { actual: rate, limit: 30 }),
		);
		expect(note).toHaveTextContent(messages.liveWizard.customLiveExplanation);
		expect(within(note).getAllByRole("listitem")).toHaveLength(1);
	});

	it("names HEVC as the reason instead of claiming an HD-compatible source", () => {
		const raw = compatiblePlan();
		const plan = liveChannelPlanSchema.parse({
			...raw,
			renditions: raw.renditions.map((r) => {
				if (r.codec !== "H264") return r;
				const { width: _h264OnlyWidth, ...video } = r;
				return { ...video, codec: "H265" };
			}),
		});
		expect(resolveLiveEncodingOption(plan).encodingOption).toBe("CUSTOM");
		renderLocalized(<CustomLiveNotice plan={plan} />, locale);
		expect(screen.getByRole("note", { name: title })).toHaveTextContent(
			translate(messages, "liveWizard.customCodec", { actual: "H265" }),
		);
	});

	it.each([
		undefined,
		"AUTO",
		"HD",
		"CUSTOM",
	] as const)("shows each missing frame rate before starting a saved %s tier", (option) => {
		const plan = compatiblePlan();
		if (option === undefined) delete plan.start.encodingOption;
		else plan.start.encodingOption = option;
		const video = firstVideo(plan);
		delete video.rate;
		plan.renditions.push({ ...video, key: "v360", width: 640, height: 360 });
		renderLocalized(<CustomLiveNotice plan={plan} />, locale);
		const note = screen.getByRole("note", { name: title });
		expect(note).toHaveTextContent(messages.liveWizard.customLiveExplanation);
		expect(
			within(note)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(
			[video.key, "v360"].map(
				(key) => `${key}: ${messages.liveWizard.customMissingFps}`,
			),
		);
	});

	it("shows the 24/7 notice before launching a saved channel", () => {
		const plan = compatiblePlan();
		plan.start.encodingOption = "CHANNEL";
		renderWithQuery(
			<ChannelLifecycleActions
				channelId="00000000-0000-4000-8000-000000000003"
				hasEncoding={false}
				status="CREATED"
				plan={plan}
			/>,
			locale,
		);
		expect(
			screen.getByRole("note", { name: messages.liveWizard.liveChannel }),
		).toHaveTextContent(messages.liveWizard.channelNotice);
	});

	it("keeps lifecycle controls free of the Custom Live configuration notice", () => {
		const plan = compatiblePlan();
		firstVideo(plan).rate = 60;
		const props = {
			channelId: "00000000-0000-4000-8000-000000000003",
			hasEncoding: false,
			plan,
		};
		const view = renderWithQuery(
			<ChannelLifecycleActions {...props} status="CREATED" />,
			locale,
		);
		expect(
			screen.getByRole("button", { name: messages.live.start }),
		).toBeInTheDocument();
		expect(screen.queryByRole("note", { name: title })).toBeNull();
		view.rerender(
			<ChannelLifecycleActions {...props} hasEncoding status="RUNNING" />,
		);
		expect(screen.queryByRole("note", { name: title })).toBeNull();
	});
});
