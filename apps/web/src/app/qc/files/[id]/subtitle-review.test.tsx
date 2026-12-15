import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import { LocalTranslationButton } from "./local-translation";
import { SubtitleReview } from "./subtitle-review";
import { useSubtitleTrack } from "./subtitle-track";

const api = vi.fn();
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
const id = "20000000-0000-4000-8000-000000000002";
const seek = vi.fn();
function Review({ scope = id }: { scope?: string }) {
	const file = useSubtitleTrack(scope, 12000, id);
	return (
		<SubtitleReview file={file} cursor={0} timelineMs={12000} seek={seek} />
	);
}
const input = (name: string) =>
	screen.getByLabelText(name, { selector: "input" });
const track =
	"1\n00:00:01,500 --> 00:00:03,000\nおはよう\n\n2\n00:00:04,000 --> 00:00:05,000\nまたね";
const speech = [
	{
		start: 1,
		end: 2.4,
		text: "Good morning",
		translation: "おはよう",
		confidence: 0.92,
	},
	{ start: 4, end: 5, text: "See you", translation: "またね", confidence: 0.8 },
];
const data = (value: unknown) =>
	new File([JSON.stringify({ segments: value })], "voice.json");
const file = () => new File([track], "captions.srt");
const entries = () =>
	api.mock.calls.filter(([url]) => url !== "/api/auth/session");

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("fetch", api);
	api.mockImplementation(async (url: string) =>
		Response.json(
			url === "/api/auth/session"
				? OPERATOR_SESSION
				: {
						status: "COMPLETE",
						model: "test-local",
						translations: speech.map((row, i) => ({
							number: i + 1,
							translation: row.translation,
						})),
					},
		),
	);
});

it("uses keyboard controls and independently seeks speech and subtitle edges without calling a translation service", async () => {
	const user = userEvent.setup();
	const view = renderWithQuery(<Review />);
	await user.upload(input("External subtitles"), file());
	const toggle = await screen.findByRole("button", { name: "Speech timing" });
	toggle.focus();
	await user.keyboard("{Enter}");
	await user.upload(input("Timed transcript"), data(speech));
	expect(await screen.findByText("Start +500 ms")).toBeVisible();
	expect(screen.getByText("End +600 ms")).toBeVisible();
	expect(screen.getByText("ASR confidence 92%")).toBeVisible();
	expect(screen.getByRole("combobox", { name: "Language match" })).toHaveValue(
		"translation",
	);
	const button = screen.getByRole("button", {
		name: "Jump to Speech 00:00:01.000",
	});
	button.focus();
	await user.keyboard(" ");
	expect(seek).toHaveBeenLastCalledWith(1000);
	await user.click(
		screen.getByRole("button", { name: "Jump to Subtitle 00:00:01.500" }),
	);
	expect(seek).toHaveBeenLastCalledWith(1500);
	await user.selectOptions(screen.getByLabelText("Show intervals"), "outside");
	expect(screen.queryByText("See you")).toBeNull();
	await user.selectOptions(
		screen.getByLabelText("Start tolerance (ms)"),
		"500",
	);
	await user.selectOptions(screen.getByLabelText("End tolerance (ms)"), "600");
	expect(screen.getByText("No intervals match this filter")).toBeVisible();
	expect(entries()).toEqual([]);
	view.rerender(<Review scope="new" />);
	expect(screen.queryByText("voice.json")).toBeNull();
	expect(screen.queryByText("captions.srt")).toBeNull();
});

it("invalidates the old reference and offsets on a bad replacement and allows recovery by clearing it", async () => {
	const user = userEvent.setup();
	renderWithQuery(<Review />);
	await user.upload(input("External subtitles"), file());
	await user.click(
		await screen.findByRole("button", { name: "Speech timing" }),
	);
	await user.upload(input("Timed transcript"), data(speech));
	expect(await screen.findByText("Start +500 ms")).toBeVisible();
	await user.upload(input("Reference translation"), file());
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Reference times or sequence differ",
	);
	expect(screen.queryByText("Start +500 ms")).toBeNull();
	await user.click(
		screen.getByRole("button", { name: "Remove Reference translation" }),
	);
	expect(await screen.findByText("Start +500 ms")).toBeVisible();
	await user.upload(
		input("Timed transcript"),
		data([{ ...speech[0], end: -1 }]),
	);
	expect(await screen.findByRole("alert")).toHaveTextContent("Check encoding");
	expect(screen.queryByText("Good morning")).toBeNull();
	await user.upload(input("External subtitles"), file());
	await screen.findByRole("button", { name: "Speech timing" });
	expect(screen.queryByText("voice.json")).toBeNull();
	expect(entries()).toEqual([]);
});

it("submits only transcript and target language after explicit action and discards model output after a target change", async () => {
	const user = userEvent.setup();
	renderWithQuery(<Review />);
	await user.upload(input("External subtitles"), file());
	await user.click(
		await screen.findByRole("button", { name: "Speech timing" }),
	);
	await user.upload(
		input("Timed transcript"),
		data(speech.map(({ text, start, end }) => ({ text, start, end }))),
	);
	await user.selectOptions(
		await screen.findByLabelText("Language match"),
		"translation",
	);
	const translate = await screen.findByRole("button", {
		name: "Translate speech on the server",
	});
	expect(entries()).toEqual([]);
	await user.click(translate);
	await waitFor(() =>
		expect(screen.getAllByText("Model suggestion")).toHaveLength(2),
	);
	expect(entries()).toHaveLength(1);
	expect(JSON.parse(entries()[0]?.[1].body)).toEqual({
		targetLanguage: "ja",
		segments: [
			{ number: 1, text: "Good morning" },
			{ number: 2, text: "See you" },
		],
	});
	expect(screen.getByText("Measured pairs 0")).toBeVisible();
	await user.selectOptions(screen.getByLabelText("Subtitle language"), "fr");
	expect(screen.queryByText("Model suggestion")).toBeNull();
	expect(entries()).toHaveLength(1);
});

it("keeps timing and text checks independent in Japanese, including repeated text and threshold changes", async () => {
	const user = userEvent.setup();
	renderWithQuery(<Review />, "ja");
	const subtitle = screen.getByLabelText("外部字幕", { selector: "input" });
	await user.upload(
		subtitle,
		new File(
			[track.replace("またね", "おはよう").replace("04,000", "03,050")],
			"same.srt",
		),
	);
	await user.click(
		await screen.findByRole("button", { name: "表記と表示間隔" }),
	);
	expect(screen.getByText("直前と同じ字幕")).toBeVisible();
	expect(screen.getByText("表示間隔が短い")).toBeVisible();
	await user.selectOptions(screen.getByLabelText("最短の表示間隔 (ms)"), "50");
	expect(screen.queryByText("表示間隔が短い")).toBeNull();
	expect(screen.getByText("直前と同じ字幕")).toBeVisible();
});

const mediaType = "application/vnd.bitovp.qc-translation+json";
const complete = (first = 1, count = 1, model = "local") => ({
	status: "COMPLETE",
	model,
	translations: Array.from({ length: count }, (_, i) => ({
		number: first + i,
		translation: "こんにちは",
	})),
});
function streamResult(data: unknown) {
	return new Response(`\n \t\n${JSON.stringify(data)}`, {
		headers: { "content-type": mediaType },
	});
}
async function launch(
	send: (request: RequestInit) => Response | Promise<Response>,
	count = 1,
) {
	api.mockImplementation(async (url: string, request: RequestInit) =>
		url === "/api/auth/session"
			? Response.json(OPERATOR_SESSION)
			: send(request),
	);
	const onResult = vi.fn();
	renderWithQuery(
		<LocalTranslationButton
			jobId={id}
			segments={Array.from({ length: count }, (_, i) => ({
				number: i + 1,
				text: "Hello",
			}))}
			targetLanguage="ja"
			onResult={onResult}
		/>,
	);
	const button = await screen.findByRole("button", {
		name: "Translate speech on the server",
	});
	vi.useFakeTimers();
	await act(async () => {
		fireEvent.click(button);
		await vi.advanceTimersByTimeAsync(0);
	});
	return onResult;
}
async function tick(ms: number) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}
it("waits through JSON whitespace and applies only a complete delayed translation", async () => {
	const onResult = await launch(
		() =>
			new Response(
				new ReadableStream({
					start(controller) {
						const encode = (s: string) => new TextEncoder().encode(s);
						controller.enqueue(encode(" \n"));
						setTimeout(() => {
							controller.enqueue(encode(`\n${JSON.stringify(complete())}`));
							controller.close();
						}, 210_000);
					},
				}),
				{ headers: { "content-type": mediaType } },
			),
	);
	expect(new Headers(entries()[0]?.[1].headers).get("accept")).toBe(mediaType);
	await tick(209_999);
	expect(onResult).not.toHaveBeenCalled();
	await tick(1);
	expect(onResult).toHaveBeenCalledExactlyOnceWith({
		model: "local",
		translations: complete().translations,
	});
	expect(screen.queryByRole("alert")).toBeNull();
});

it.each([
	{ status: "UNAVAILABLE" },
	{ ...complete(), status: "UNAVAILABLE" },
	{ ...complete(), status: undefined },
	{ ...complete(), unexpected: true },
	{ ...complete(), model: " " },
	complete(2),
])("rejects an unavailable or malformed successful HTTP response (%#)", async (data) => {
	const onResult = await launch(() => streamResult(data));
	expect(onResult).not.toHaveBeenCalled();
	expect(screen.getByRole("alert")).toHaveTextContent(
		"Could not verify every translation",
	);
	expect(entries()).toHaveLength(1);
});

it.each([
	complete(17, 1, "new"),
	complete(16),
	{ status: "UNAVAILABLE" },
])("discards the completed prefix if a later batch disagrees (%#)", async (last) => {
	const onResult = await launch(
		() => streamResult(entries().length === 1 ? complete(1, 16) : last),
		17,
	);
	expect(entries()).toHaveLength(2);
	expect(onResult).not.toHaveBeenCalled();
	expect(screen.getByRole("alert")).toBeVisible();
});

it("starts a fresh timeout for every POST, including a 429 retry", async () => {
	const onResult = await launch(async () => {
		const n = entries().length;
		if (n === 2) return new Response(null, { status: 429 });
		await new Promise<void>((resolve) => setTimeout(resolve, 600_000));
		return streamResult(n === 1 ? complete(1, 16) : complete(17));
	}, 17);
	await tick(600_000);
	expect(screen.getByRole("status")).toHaveTextContent("Waiting to resume");
	expect(entries()).toHaveLength(2);
	await tick(61_000);
	expect(entries()).toHaveLength(3);
	for (const [, req] of entries())
		expect(new Headers(req.headers).get("accept")).toBe(mediaType);
	await tick(600_000);
	expect(onResult).toHaveBeenCalledOnce();
	expect(onResult.mock.calls[0]?.[0].translations).toHaveLength(17);
});

it.each([
	"cancel",
	"timeout",
] as const)("stops a stalled response body on %s and ignores late completion", async (cause) => {
	const pending = Promise.withResolvers<void>();
	const onResult = await launch(
		() =>
			new Response(
				new ReadableStream({
					async start(c) {
						c.enqueue(new TextEncoder().encode("  \n"));
						await pending.promise;
						c.enqueue(new TextEncoder().encode(JSON.stringify(complete())));
						c.close();
					},
				}),
			),
	);
	const signal = entries()[0]?.[1].signal;
	await tick(689_999);
	expect(signal.aborted).toBe(false);
	if (cause === "cancel") {
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await tick(0);
		expect(screen.queryByRole("alert")).toBeNull();
	} else {
		await tick(1);
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Could not verify every translation",
		);
	}
	expect(signal.aborted).toBe(true);
	expect(
		screen.getByRole("button", { name: "Translate speech on the server" }),
	).toBeEnabled();
	pending.resolve();
	await tick(1);
	expect(onResult).not.toHaveBeenCalled();
	expect(entries()).toHaveLength(1);
});

it("bounds the wait before response headers and drops a late refusal", async () => {
	const pending = Promise.withResolvers<Response>();
	const onResult = await launch(() => pending.promise);
	await tick(690_000);
	expect(entries()[0]?.[1].signal.aborted).toBe(true);
	expect(screen.getByRole("alert")).toBeVisible();
	pending.resolve(new Response(null, { status: 429 }));
	await tick(61_001);
	expect(entries()).toHaveLength(1);
	expect(onResult).not.toHaveBeenCalled();
});
