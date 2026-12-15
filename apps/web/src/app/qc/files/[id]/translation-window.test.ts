import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { qcTranslationBatches } from "@/lib/file-qc-translation";
import { requestTranslationWindow } from "./translation-window";

afterEach(() => {
	vi.useRealTimers();
});
it("resumes 961 short cues at the refused batch, never repeats completed work", async () => {
	vi.useFakeTimers();
	const rows = Array.from({ length: 961 }, (_, i) => ({
		number: i + 1,
		text: "ok",
	}));
	const signal = new AbortController().signal;
	const written: number[] = [],
		sent: number[] = [];
	let full = true;
	const read = async () => {
		for (const b of qcTranslationBatches(rows, "ja")) {
			const items = await requestTranslationWindow(
				async () => {
					const first = b.segments[0]?.number ?? 0;
					sent.push(first);
					if (first === 961 && full) {
						full = false;
						throw new ApiError(429, "window");
					}
					return b.segments.map((s) => s.number);
				},
				signal,
				() => {},
			);
			written.push(...items);
		}
	};
	const pending = read();
	await vi.advanceTimersByTimeAsync(60000);
	expect(written).toHaveLength(960);
	await vi.advanceTimersByTimeAsync(1000);
	await pending;
	expect(written).toEqual(rows.map((s) => s.number));
	expect(sent.slice(-2)).toEqual([961, 961]);
	expect(sent).toHaveLength(62);
});
it("cancels waits and does not retry failed inference", async () => {
	vi.useFakeTimers();
	const ac = new AbortController();
	const send = vi.fn(async () => {
		throw new ApiError(429, "window");
	});
	const pending = requestTranslationWindow(send, ac.signal, () => {});
	await vi.advanceTimersByTimeAsync(1);
	ac.abort();
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect(vi.getTimerCount()).toBe(0);
	expect(send).toHaveBeenCalledTimes(1);
	const error = new ApiError(503, "engine");
	await expect(
		requestTranslationWindow(
			async () => {
				throw error;
			},
			new AbortController().signal,
			() => {},
		),
	).rejects.toBe(error);
});
it("bounds repeated refusals", async () => {
	vi.useFakeTimers();
	const send = vi.fn(async () => {
		throw new ApiError(429, "window");
	});
	const pending = expect(
		requestTranslationWindow(send, new AbortController().signal, () => {}),
	).rejects.toMatchObject({ status: 429 });
	await vi.runAllTimersAsync();
	await pending;
	expect(send).toHaveBeenCalledTimes(3);
});
