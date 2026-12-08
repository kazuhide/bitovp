import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";
import { OriginPlaybackEditor } from "./origin-playback-editor";

vi.mock("@/lib/auth/use-role-access", () => import("@/test/owner-role-access"));
const apiFetch = vi.fn();
vi.mock("@/lib/api", async (orig) => ({
	...(await orig<Record<string, unknown>>()),
	apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

it("edits an existing channel, drops a cleared URL, and refreshes playback after saving", async () => {
	const user = userEvent.setup();
	const changed = vi.fn();
	const previous = { hls: "https://view.example.com/old.m3u8" };
	apiFetch.mockReset().mockResolvedValue({});
	renderWithQuery(
		<OriginPlaybackEditor
			channelId="c1"
			value={previous}
			onChanged={changed}
		/>,
		"en",
	);
	await user.click(
		screen.getByRole("button", { name: "Origin playback URLs" }),
	);
	const hls = screen.getByRole("textbox", { name: "HLS playback URL" });
	expect(hls).toHaveValue(previous.hls);
	const dash = screen.getByRole("textbox", { name: "DASH playback URL" });
	fireEvent.change(dash, {
		target: { value: "https://view.example.com/live.mpd?Signature=secret" },
	});
	expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
	fireEvent.change(dash, {
		target: { value: "https://view.example.com/live.mpd" },
	});
	await user.clear(hls);
	await user.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() => expect(changed).toHaveBeenCalledOnce());
	expect(JSON.parse(apiFetch.mock.calls[0]?.[1].body)).toEqual({
		originPlayback: { dash: "https://view.example.com/live.mpd" },
		previousOriginPlayback: previous,
	});
});

it("preserves a draft during polling and refreshes a concurrent edit before reopening", async () => {
	const user = userEvent.setup();
	const changed = vi.fn();
	apiFetch
		.mockReset()
		.mockRejectedValueOnce(
			new ApiError(409, "Origin playback URLs have changed"),
		);
	const renderEditor = (hls: string) => (
		<OriginPlaybackEditor channelId="c1" value={{ hls }} onChanged={changed} />
	);
	const view = renderWithQuery(
		renderEditor("https://view.example.com/a"),
		"en",
	);
	await user.click(
		screen.getByRole("button", { name: "Origin playback URLs" }),
	);
	const field = screen.getByRole("textbox", { name: "HLS playback URL" });
	fireEvent.change(field, {
		target: { value: "https://view.example.com/draft" },
	});
	view.rerender(renderEditor("https://view.example.com/newer"));
	expect(field).toHaveValue("https://view.example.com/draft");
	await user.click(screen.getByRole("button", { name: "Save" }));
	expect(await screen.findByRole("alert")).toHaveTextContent(
		"Playback URLs have changed",
	);
	expect(changed).toHaveBeenCalledOnce();
	await user.click(screen.getByRole("button", { name: "Cancel" }));
	await user.click(
		screen.getByRole("button", { name: "Origin playback URLs" }),
	);
	expect(screen.getByRole("textbox", { name: "HLS playback URL" })).toHaveValue(
		"https://view.example.com/newer",
	);
});
