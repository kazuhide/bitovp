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

	it("never manufactures a percentage or substitutes a poll for missing stage progress", () => {
		const value = fc.option(fc.integer({ min: -10, max: 110 }), { nil: null });
		const messages = messagesFor("en");
		fc.assert(
			fc.property(
				fc.boolean(),
				fc.boolean(),
				value,
				value,
				(hasStage, hasPoll, progress, pollProgress) => {
					const html = renderToStaticMarkup(
						<LocaleProvider locale="en" messages={messages}>
							<EncoderSummary
								view={{
									stage: hasStage ? { ...stage, progress } : undefined,
									lastPollAt: hasPoll ? polled : null,
									pollProgress,
								}}
							/>
						</LocaleProvider>,
					);
					const expected = hasStage ? progress : hasPoll ? pollProgress : null;
					expect(html.match(/-?\d+%/g) ?? []).toEqual(
						expected !== null && expected >= 0 && expected <= 100
							? [`${expected}%`]
							: [],
					);
					expect(html.includes(received)).toBe(hasStage);
					expect(html.includes(polled)).toBe(!hasStage && hasPoll);
				},
			),
			{ numRuns: 150 },
		);
	});
});
