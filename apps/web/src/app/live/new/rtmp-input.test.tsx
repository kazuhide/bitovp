import {
	act,
	fireEvent,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { renderWithQuery } from "@/test/render";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "./build-live-plan";
import { listRtmpInputs, useRtmpSelection } from "./rtmp-input";
import { RtmpInputPicker } from "./rtmp-input-picker";

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	apiFetch,
}));
const id = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number) => ({ id: id(n), name: "Studio" });
const page = (...ns: number[]) => ({
	items: ns.map(row),
	totalCount: ns.length,
});
const base = {
	account: id(1001),
	identity: "org:user:role",
	active: true,
	id: "",
	source: 0,
};
const plan = (inputId = "", accountId = base.account) =>
	buildLiveChannelPlan({
		...DEFAULT_LIVE_WIZARD_STATE,
		accountId,
		inputKind: "RTMP",
		rtmp: { inputId },
	});
const list = () => listRtmpInputs(base.account, new AbortController().signal);
const saved = { account: base.account, id: id(1), identity: base.identity };
const initialProps = { ...base, id: saved.id, saved };
const verify = async (fn: () => Promise<boolean>) => {
	let ok = false;
	await act(async () => {
		ok = await fn();
	});
	return ok;
};
beforeEach(() => {
	apiFetch.mockReset();
});

it("continues through the 101st input, including offset and account on every request", async () => {
	const items = Array.from({ length: 100 }, (_, index) => row(index));
	apiFetch
		.mockResolvedValueOnce({ items, offset: 0, totalCount: 101 })
		.mockResolvedValueOnce({ items: [row(100)], offset: 100, totalCount: 101 });
	expect(await list()).toEqual({ kind: "ready", items: [...items, row(100)] });
	expect(
		apiFetch.mock.calls.map(([url]) =>
			Object.fromEntries(new URL(url, "https://example.test").searchParams),
		),
	).toEqual(
		["0", "100"].map((offset) => ({
			bitmovinAccountId: base.account,
			offset,
			limit: "100",
		})),
	);
});
it.each([
	["unknown count", { items: [] }],
	["count changed", page(2)],
	["missing page", { items: [], totalCount: 2 }],
	["duplicate", { items: [row(1)], totalCount: 2 }],
	["offset mismatch", { items: [row(2)], totalCount: 2, offset: 0 }],
	["invalid ID", { items: [{ id: "bad" }], totalCount: 2 }],
] as const)("rejects %s without exposing partial results", async (_, last) => {
	apiFetch
		.mockResolvedValueOnce({ items: [row(1)], totalCount: 2 })
		.mockResolvedValueOnce(last);
	expect(await list()).toEqual({ kind: "failed", offline: false });
	expect(apiFetch).toHaveBeenCalledTimes(2);
});
it.each([
	false,
	true,
])("discards obsolete A and B responses even if abort is ignored (error %s)", async (fail) => {
	const first = Promise.withResolvers<unknown>();
	const second = Promise.withResolvers<unknown>();
	apiFetch
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise)
		.mockResolvedValueOnce(page(3));
	const { result, rerender } = renderHook(useRtmpSelection, {
		initialProps: base,
	});
	rerender({ ...base, account: id(1002) });
	rerender(base);
	await waitFor(() => expect(result.current.valid).toBe(true));
	await act(async () => {
		if (fail) first.reject(new TypeError("offline"));
		else first.resolve(page(1));
		second.resolve(page(2));
	});
	expect(result.current.result).toEqual({ kind: "ready", items: [row(3)] });
	expect(apiFetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
});
it("makes no requests outside the regular RTMP flow, including missing identity or account", () => {
	const { rerender } = renderHook(useRtmpSelection, {
		initialProps: { ...base, active: false },
	});
	rerender({ ...base, identity: "" });
	rerender({ ...base, account: "" });
	expect(apiFetch).not.toHaveBeenCalled();
});
it("never pins a sole input automatically and requires fresh confirmation when replaced", async () => {
	apiFetch.mockResolvedValueOnce(page(1)).mockResolvedValue(page(2));
	const { result } = renderHook(() => useRtmpSelection(base));
	await waitFor(() => expect(result.current.valid).toBe(true));
	expect(plan().liveInput).not.toHaveProperty("inputId");
	expect(await verify(() => result.current.verify(plan()))).toBe(false);
	expect(result.current.result).toEqual({ kind: "ready", items: [row(2)] });
	expect(result.current.valid).toBe(false);
	expect(await result.current.verify(plan())).toBe(false);
	expect(apiFetch).toHaveBeenCalledTimes(2);
	renderWithQuery(<RtmpInputPicker choice={result.current} />);
	expect(screen.getByRole("alert")).toHaveTextContent("Studio · 00000002");
	fireEvent.click(screen.getByRole("button", { name: "Use this input" }));
	expect(result.current.valid).toBe(true);
	expect(await verify(() => result.current.verify(plan()))).toBe(true);
});
it("distinguishes namesakes and verifies the chosen input and effective account on the wire", async () => {
	apiFetch.mockResolvedValue(page(1, 2));
	const { result, rerender } = renderHook(useRtmpSelection, {
		initialProps: base,
	});
	await waitFor(() => expect(result.current.result.kind).toBe("ready"));
	expect(result.current.valid).toBe(false);
	const select = vi.fn();
	renderWithQuery(
		<RtmpInputPicker choice={result.current} onSelect={select} />,
	);
	expect(screen.getByRole("option", { name: "Studio · 00000001" })).toHaveValue(
		id(1),
	);
	fireEvent.change(screen.getByRole("combobox"), { target: { value: id(2) } });
	expect(select).toHaveBeenCalledWith(id(2));
	rerender({ ...base, id: id(2) });
	expect(plan(id(2)).liveInput).toHaveProperty("inputId", id(2));
	expect(await result.current.verify(plan(id(1)))).toBe(false);
	expect(await result.current.verify(plan(id(2), id(1002)))).toBe(false);
	expect(apiFetch).toHaveBeenCalledTimes(1);
	expect(await verify(() => result.current.verify(plan(id(2))))).toBe(true);
	apiFetch.mockResolvedValue(page(1));
	expect(await verify(() => result.current.verify(plan(id(2))))).toBe(false);
	expect(result.current.valid).toBe(false);
});
it("rejects a completed preflight if selection changed in the meantime", async () => {
	const last = Promise.withResolvers<unknown>();
	apiFetch.mockResolvedValueOnce(page(1, 2)).mockReturnValueOnce(last.promise);
	const { result, rerender } = renderHook(useRtmpSelection, {
		initialProps: { ...base, id: id(1) },
	});
	await waitFor(() => expect(result.current.valid).toBe(true));
	const pending = result.current.verify(plan(id(1)));
	rerender({ ...base, id: id(2) });
	rerender({ ...base, id: id(1) });
	last.resolve(page(1, 2));
	expect(await pending).toBe(false);
});
it("only accepts explicit consent to keep an unchanged trusted ID during an outage", async () => {
	apiFetch.mockRejectedValue(new TypeError("offline"));
	const { result, rerender } = renderHook(useRtmpSelection, { initialProps });
	await waitFor(() => expect(result.current.mayUseSaved).toBe(true));
	expect(result.current.valid).toBe(false);
	act(() => result.current.allowSaved(true));
	expect(await verify(() => result.current.verify(plan(id(1))))).toBe(true);
	act(() => result.current.allowSaved(false));
	expect(result.current.valid).toBe(false);
	rerender({ ...initialProps, id: id(2) });
	rerender(initialProps);
	expect(result.current.mayUseSaved).toBe(false);
});
it.each([
	401, 403, 404, 429, 500, 502,
])("does not bypass a %d or known mismatch on retry", async (code) => {
	apiFetch
		.mockRejectedValueOnce(new ApiError(code, "rejected"))
		.mockRejectedValue(new ApiError(503, "offline"));
	const { result } = renderHook(() => useRtmpSelection(initialProps));
	await waitFor(() => expect(result.current.result.kind).toBe("failed"));
	expect(result.current.mayUseSaved).toBe(false);
	act(() => result.current.retry());
	await waitFor(() =>
		expect(result.current.result).toEqual({ kind: "failed", offline: true }),
	);
	expect(result.current.mayUseSaved).toBe(false);
});
it.each([
	{ ...initialProps, saved: undefined },
	{ ...initialProps, identity: "other" },
	{ ...initialProps, account: id(1002) },
	{ ...initialProps, id: id(2) },
])("blocks untrusted and cross-scope pins on an outage", async (props) => {
	apiFetch.mockRejectedValue(new ApiError(503, "offline"));
	const { result } = renderHook(() => useRtmpSelection(props));
	await waitFor(() => expect(result.current.result.kind).toBe("failed"));
	expect(result.current.mayUseSaved).toBe(false);
	expect(result.current.valid).toBe(false);
});
it("refuses a disappeared pin even after an outage", async () => {
	apiFetch
		.mockResolvedValueOnce(page())
		.mockRejectedValue(new ApiError(503, "offline"));
	const { result } = renderHook(() => useRtmpSelection(initialProps));
	await waitFor(() => expect(result.current.result.kind).toBe("ready"));
	act(() => result.current.retry());
	await waitFor(() => expect(result.current.result.kind).toBe("failed"));
	expect(result.current.mayUseSaved).toBe(false);
});

it("does not carry outage consent through an ambiguous upstream denial at preflight", async () => {
	apiFetch
		.mockRejectedValueOnce(new ApiError(504, "timeout"))
		.mockRejectedValueOnce(new ApiError(502, "upstream failure"))
		.mockRejectedValue(new TypeError("offline"));
	const { result } = renderHook(() => useRtmpSelection(initialProps));
	await waitFor(() => expect(result.current.mayUseSaved).toBe(true));
	act(() => result.current.allowSaved(true));
	expect(await verify(() => result.current.verify(plan(id(1))))).toBe(false);
	expect(result.current.valid).toBe(false);
	act(() => result.current.retry());
	await waitFor(() =>
		expect(result.current.result).toEqual({ kind: "failed", offline: true }),
	);
	expect(result.current.mayUseSaved).toBe(false);
});
