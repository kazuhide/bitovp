import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithQuery } from "@/test/render";
import { LiveOriginPreview } from "./live-origin-preview";

afterEach(() => vi.unstubAllGlobals());
it("keeps a failed origin read distinct from the real video element's playback events", async () => {
	const fetcher = vi.fn(async () => new Response("", { status: 404 }));
	vi.stubGlobal("fetch", fetcher);
	const { container } = renderWithQuery(
		<LiveOriginPreview kind="HLS" url="https://origin.example/output/live.m3u8">
			{() => <video muted />}
		</LiveOriginPreview>,
	);
	await screen.findByText(/HTTP 404/);
	expect(screen.queryByText("Last player event")).toBeNull();
	const video = container.querySelector("video");
	if (!video) throw new Error("Missing video");
	fireEvent.playing(video);
	expect(screen.getByText(/^Playing/)).toBeInTheDocument();
	fireEvent.waiting(video);
	expect(screen.getByText(/^Buffering/)).toBeInTheDocument();
	expect(screen.queryByText(/^Playing/)).toBeNull();
	fireEvent.ended(video);
	expect(screen.getByText(/^Ended/)).toBeInTheDocument();
	fireEvent.emptied(video);
	expect(screen.queryByText("Last player event")).toBeNull();
});
it("defers reads in a closed section, aborts when closed and drops readings for the previous session", async () => {
	const requests: AbortSignal[] = [];
	let resolveFirst!: (response: Response) => void;
	const fetcher = vi.fn((_url: string, init: RequestInit) => {
		requests.push(init.signal as AbortSignal);
		if (requests.length === 1)
			return new Promise<Response>((resolve) => {
				resolveFirst = resolve;
			});
		return Promise.resolve(new Response("", { status: 403 }));
	});
	vi.stubGlobal("fetch", fetcher);
	const { container, unmount } = renderWithQuery(
		<details>
			<summary>Playback</summary>
			<LiveOriginPreview kind="HLS" url="https://origin.example/live.m3u8">
				{() => <video muted />}
			</LiveOriginPreview>
		</details>,
	);
	const details = container.querySelector("details");
	if (!details) throw new Error("Missing disclosure");
	expect(fetcher).not.toHaveBeenCalled();
	const toggle = (open: boolean) => {
		act(() => {
			details.open = open;
			details.dispatchEvent(new Event("toggle"));
		});
	};
	toggle(true);
	await waitFor(() => expect(requests).toHaveLength(1));
	toggle(false);
	expect(requests[0]?.aborted).toBe(true);
	toggle(true);
	await screen.findByText(/HTTP 403/);
	await act(async () => resolveFirst(new Response("", { status: 404 })));
	expect(screen.queryByText(/HTTP 404/)).toBeNull();
	unmount();
	expect(requests[1]?.aborted).toBe(true);
});
