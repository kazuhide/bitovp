import type { EncodingObservation } from "@bitovp/core";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LocaleProvider } from "@/lib/i18n/context";
import { messagesFor } from "@/lib/i18n/messages";
import { renderLocalized } from "@/test/render";
import { EncoderProgress, EncoderSummary } from "./encoder-progress";

const received = "2026-12-15T11:00:00.000Z";
const polled = "2026-12-15T11:00:15.000Z";
const empty: EncodingObservation = {
	registered: true,
	stages: [],
	lastWebhookAt: null,
	lastPollAt: null,
	pollProgress: null,
	manifests: [],
	manifestReadyAt: null,
	inputChangedAt: null,
};
const stage = {
	type: "Encoding",
	status: "RUNNING",
	progress: 0,
	observedAt: received,
} as const;

describe("Encoder progress", () => {
	it.each([
		["en", "Analysis", "Input file analysis"],
		["ja", "解析", "入力ファイルの解析"],
	] as const)("distinguishes both analysis stages in the %s list and detail", (locale, analysisLabel, inputLabel) => {
		const analysis = { ...stage, type: "Analysis", progress: 12 };
		const input = { ...stage, type: "Input file analysis", progress: 75 };
		const view = renderLocalized(
			<EncoderSummary view={{ ...empty, stage: analysis }} />,
			locale,
		);
		expect(screen.getByText(analysisLabel)).toBeVisible();
		view.rerender(<EncoderSummary view={{ ...empty, stage: input }} />);
		expect(screen.getByText(inputLabel)).toBeVisible();
		view.rerender(
			<EncoderProgress
				active
				observation={{ ...empty, stages: [analysis, input] }}
			/>,
		);
		expect(screen.getByText(analysisLabel)).toBeVisible();
		expect(screen.getByText(inputLabel)).toBeVisible();
		expect(
			screen.getByRole("progressbar", { name: analysisLabel }),
		).toHaveValue(12);
		expect(screen.getByRole("progressbar", { name: inputLabel })).toHaveValue(
			75,
		);
	});

	it.each([
		0, 1, 2,
	])("shows exact coverage for %i out of two progress webhooks independently from receipts", (active) => {
		const observation = {
			...empty,
			registered: active === 2,
			progressCoverage: { active, total: 2 },
		};
		const view = renderLocalized(
			<EncoderProgress active observation={observation} />,
		);
		expect(
			screen.getByText(
				`Progress webhooks registered for ${active}/2 encodings`,
			),
		).toBeVisible();
		expect(screen.queryByText("Progress webhook registered")).toBeNull();
		expect(screen.queryByText("Progress webhook unregistered")).toBeNull();
		expect(screen.getByText(/None received/)).toBeVisible();
		view.unmount();
		renderLocalized(<EncoderProgress active observation={observation} />, "ja");
		expect(screen.getByText(`進捗通知の登録 ${active}/2 件`)).toBeVisible();
	});

	it("retains the stage at the minute boundary and keeps older stages on detail", () => {
		const cutoff = "2026-12-15T11:01:00.000Z";
		const view = renderLocalized(
			<EncoderSummary view={{ stage, lastPollAt: cutoff, pollProgress: 43 }} />,
		);
		expect(screen.getByText("0%")).toBeVisible();
		expect(screen.queryByText("Last poll")).toBeNull();
		const later = "2026-12-15T11:02:00.000Z";
		view.rerender(
			<EncoderProgress
				active
				observation={{
					...empty,
					stages: [stage],
					lastPollAt: later,
					pollProgress: 43,
				}}
			/>,
		);
		expect(screen.getByText("0%")).toBeVisible();
		expect(screen.getByText(/Last poll/)).toHaveTextContent("43%");
	});
	it("keeps registration, receipt, per-encoding stages and aggregate Poll separate", () => {
		const view = renderLocalized(
			<EncoderProgress active observation={empty} />,
		);
		expect(screen.getByText("Progress webhook registered")).toBeVisible();
		expect(screen.getByText(/None received/)).toBeVisible();
		expect(screen.queryByRole("progressbar")).toBeNull();
		expect(view.container.querySelector("time")).toBeNull();
		view.rerender(
			<EncoderProgress
				active
				observation={{
					...empty,
					lastWebhookAt: received,
					lastPollAt: polled,
					pollProgress: 43,
					stages: [
						{ ...stage, encodingId: "enc-1" },
						{ ...stage, encodingId: "enc-2", progress: null },
					],
					manifests: [
						{
							manifestId: "manifest-1",
							status: "FINISHED",
							observedAt: received,
						},
						{ manifestId: "manifest-2", status: "ERROR", observedAt: received },
					],
				}}
			/>,
		);
		const items = screen.getAllByRole("listitem");
		expect(
			within(items[0] as HTMLElement).getByRole("progressbar", {
				name: "Encoding enc-1",
			}),
		).toHaveAttribute("value", "0");
		expect(items[1]).toHaveTextContent("enc-2");
		expect(items[1]).not.toHaveTextContent("%");
		expect(items[2]).toHaveTextContent(/manifest-1.*Finished/);
		expect(items[3]).toHaveTextContent(/manifest-2.*Failed/);
		expect(screen.getByText(/Last poll/)).toHaveTextContent("43%");
		expect(screen.getByText(/Last poll/).querySelector("time")).toHaveAttribute(
			"dateTime",
			polled,
		);
		expect(
			screen.getByText(/Last webhook/).querySelector("time"),
		).toHaveAttribute("dateTime", received);
	});

	it("keeps past stages inside history and omits empty historical panels", async () => {
		const view = renderLocalized(
			<EncoderProgress active={false} observation={empty} />,
			"ja",
		);
		expect(view.container).toBeEmptyDOMElement();
		view.rerender(
			<EncoderProgress
				active={false}
				observation={{ ...empty, stages: [stage], lastWebhookAt: received }}
			/>,
		);
		expect(screen.getByText("エンコード")).not.toBeVisible();
		await userEvent.click(screen.getByText("エンコーダーの履歴"));
		expect(screen.getByText("エンコード")).toBeVisible();
		expect(screen.queryByText("進捗通知 登録済み")).toBeNull();
	});

	it("shows the aggregate poll when a stage is over a minute behind", () => {
		renderLocalized(
			<EncoderSummary
				view={{
					stage: { ...stage, progress: 8 },
					lastPollAt: "2026-12-15T11:01:00.001Z",
					pollProgress: 70,
				}}
			/>,
		);
		expect(screen.getByText("Last poll")).toBeVisible();
		expect(screen.getByText(/70%/)).toBeVisible();
		expect(screen.queryByText("8%")).toBeNull();
	});
	it("never manufactures a percentage or substitutes a poll for missing stage progress", () => {
		const value = fc.option(fc.integer({ min: -10, max: 110 }), { nil: null });
		const messages = messagesFor("en");
		fc.assert(
			fc.property(
				fc.boolean(),
				fc.boolean(),
				value,
				value,
				fc.integer({ min: -120_000, max: 180_000 }),
				(hasStage, hasPoll, progress, pollProgress, delay) => {
					const pollAt = new Date(Date.parse(received) + delay).toISOString();
					const html = renderToStaticMarkup(
						<LocaleProvider locale="en" messages={messages}>
							<EncoderSummary
								view={{
									stage: hasStage ? { ...stage, progress } : undefined,
									lastPollAt: hasPoll ? pollAt : null,
									pollProgress,
								}}
							/>
						</LocaleProvider>,
					);
					const showStage = hasStage && (!hasPoll || delay <= 60_000);
					const expected = showStage ? progress : hasPoll ? pollProgress : null;
					expect(html.match(/-?\d+%/g) ?? []).toEqual(
						expected !== null && expected >= 0 && expected <= 100
							? [`${expected}%`]
							: [],
					);
					expect(html.includes("Webhook stage")).toBe(showStage);
					expect(html.includes("Last poll")).toBe(!showStage && hasPoll);
					expect(html.includes(showStage ? received : pollAt)).toBe(
						hasStage || hasPoll,
					);
				},
			),
			{ numRuns: 150 },
		);
	});
});
