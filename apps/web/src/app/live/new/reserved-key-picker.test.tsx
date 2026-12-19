import { liveChannelPlanSchema } from "@bitovp/core";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPERATOR_SESSION, renderWithQuery } from "@/test/render";
import {
	buildLiveChannelPlan,
	type LiveStaticIngestPoint,
} from "./build-live-plan";
import { InputSection } from "./input-section";
import { newLiveState } from "./live-presets";
import { useReservationReview } from "./reservation-review";
import { ReservedKeyPicker } from "./reserved-key-picker";
import {
	clearReservedKeySelection,
	isAvailable,
	reservations,
	selectedKeys,
	withoutReservations,
} from "./static-key-choice";

const id = (n: number) => `01113243-1928-47ab-8452-00000000000${n}`;
const acct = id(1);
const row = (n: number) => ({
	id: id(n),
	status: "UNASSIGNED" as const,
	type: "RESERVED" as const,
	name: `Studio ${n}`,
});
const main: LiveStaticIngestPoint = {
	name: "primary",
	streamKeyType: "ASSIGN",
	streamKeyId: "",
};
const onChoose = vi.fn();
const mockApi = vi.hoisted(() => vi.fn());
const inspect = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importActual) => ({
	...(await importActual<typeof import("@/lib/api")>()),
	apiFetch: mockApi,
}));
vi.mock("@/app/live/[id]/stream-key-metadata", () => ({ inspectKey: inspect }));
const picker = (account = acct, point = main) => (
	<ReservedKeyPicker
		account={account}
		point={point}
		index={0}
		others={[id(5)]}
		onChoose={onChoose}
	/>
);
function Review({
	account = acct,
	keyId = id(2),
	point = 0,
	name = "primary",
	source = "json",
}: {
	point?: number;
	name?: string;
	source?: string;
	account?: string;
	keyId?: string;
}) {
	const review = useReservationReview(
		account,
		[{ name, point, id: keyId }],
		true,
		source,
	);
	return (
		<>
			{review.panel}
			<button type="button" disabled={!review.ready}>
				Send
			</button>
		</>
	);
}
function state() {
	const s = newLiveState("ott-1080p-abr", "live/sample");
	s.accountId = acct;
	s.output.credentialId = id(8);
	s.output.bucket = "example";
	s.redundantRtmp.staticIngestPoints = [{ ...main, streamKeyId: id(2) }];
	return s;
}
beforeEach(() => {
	mockApi.mockImplementation(async (url: string, opts?: RequestInit) => {
		if (url === "/api/auth/session") return OPERATOR_SESSION;
		if (opts?.method === "POST") return row(7);
		return {
			items: url.includes("offset=20")
				? [row(6)]
				: [
						row(2),
						{ ...row(3), status: "ASSIGNED" },
						{ ...row(4), status: undefined },
						row(5),
					],
			totalCount: 21,
		};
	});
	inspect.mockImplementation(async (_account, id) =>
		Response.json({ ...row(7), id }),
	);
});
afterEach(() => {
	vi.resetAllMocks();
});
describe("Reserved input keys", () => {
	it("preserves the policy, never the selected reservation on duplicate or mode switch", () => {
		const s = state();
		const cleared = clearReservedKeySelection(s);
		expect(selectedKeys(cleared)).toEqual([
			{ point: 0, name: "primary", id: "" },
		]);
		expect(selectedKeys(s)[0]?.id).toBe(id(2));
		const onPatch = vi.fn();
		const { container } = renderWithQuery(
			<InputSection state={s} credentials={[]} onPatch={onPatch} />,
		);
		const kind = container.querySelector("#lw-input-kind");
		const policy = container.querySelector("#lw-rr-skc-0");
		if (!kind || !policy) throw new Error("Missing input selector");
		fireEvent.change(kind, {
			target: { value: "SRT" },
		});
		expect(
			onPatch.mock.calls[0]?.[0].redundantRtmp.staticIngestPoints[0],
		).toEqual(main);
		fireEvent.change(policy, {
			target: { value: "GENERATE" },
		});
		expect(
			onPatch.mock.calls[1]?.[0].redundantRtmp.staticIngestPoints[0],
		).toEqual({ ...main, streamKeyType: "GENERATE" });
	});
	it("saves a separate revalidated generation copy without altering the live plan", () => {
		const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state()));
		const original = JSON.stringify(plan);
		const copy = withoutReservations(plan);
		expect(copy).not.toBeNull();
		expect(reservations(copy)).toEqual([]);
		expect(JSON.stringify(copy)).not.toContain(id(2));
		expect(JSON.stringify(copy)).toContain("GENERATE");
		expect(JSON.stringify(plan)).toBe(original);
		expect(reservations(plan)).toEqual([
			{ point: 0, id: id(2), name: "primary" },
		]);
	});
	it("only accepts definitely free reserved keys", () => {
		expect(isAvailable(row(2))).toBe(true);
		for (const patch of [
			{ assignedEncodingId: id(4) },
			{ assignedIngestPointId: id(4) },
			{ type: "TEMPORARY" as const },
			{ status: undefined },
			{ id: "invalid" },
		]) {
			expect(isAvailable({ ...row(2), ...patch })).toBe(false);
		}
	});
	it("distinguishes conflicts, search and pagination; no selection by list order", async () => {
		renderWithQuery(picker());
		expect(
			await screen.findByRole("option", { name: /Studio 2/ }),
		).toBeEnabled();
		for (const n of [3, 4, 5])
			expect(
				screen.getByRole("option", { name: new RegExp(`Studio ${n}`) }),
			).toBeDisabled();
		fireEvent.change(screen.getByRole("searchbox"), {
			target: { value: "Studio 6" },
		});
		expect(screen.getByText("No matches on this page.")).toBeVisible();
		fireEvent.click(screen.getByText("Next page"));
		expect(
			await screen.findByRole("option", { name: /Studio 6/ }),
		).toBeEnabled();
		expect(onChoose).not.toHaveBeenCalled();
		expect(
			mockApi.mock.calls.filter((c) => c[1]?.method === "POST"),
		).toHaveLength(0);
		fireEvent.change(screen.getByRole("combobox"), {
			target: { value: id(6) },
		});
		expect(onChoose).toHaveBeenCalledWith(id(6));
	});
	it("rechecks the returned ID once, withholds any accidental value and never sends a caller-supplied key", async () => {
		renderWithQuery(picker());
		await screen.findByRole("option", { name: /Studio 2/ });
		fireEvent.click(screen.getByText("Reserve a new key"));
		fireEvent.change(screen.getByLabelText("Key name"), {
			target: { value: " Studio 7 " },
		});
		fireEvent.click(screen.getByText("Reserve"));
		await waitFor(() => expect(onChoose).toHaveBeenCalledWith(id(7)));
		const posts = mockApi.mock.calls.filter((c) => c[1]?.method === "POST");
		expect(posts).toHaveLength(1);
		expect(JSON.parse(posts[0]?.[1].body)).toEqual({
			mode: "reserveForLive",
			bitmovinAccountId: acct,
			name: "Studio 7",
		});
		expect(inspect).toHaveBeenCalledOnce();
	});
	it.each([
		"account",
		"row",
	])("discards a late reservation after replacing the %s", async (change) => {
		let resolve!: (value: unknown) => void;
		const delayed = new Promise((r) => {
			resolve = r;
		});
		const view = renderWithQuery(picker());
		await screen.findByRole("option", { name: /Studio 2/ });
		fireEvent.click(screen.getByText("Reserve a new key"));
		fireEvent.change(screen.getByLabelText("Key name"), {
			target: { value: "Studio 7" },
		});
		mockApi.mockImplementationOnce(() => delayed);
		fireEvent.click(screen.getByText("Reserve"));
		const signal = mockApi.mock.calls.at(-1)?.[1].signal;
		expect(signal.aborted).toBe(false);
		view.rerender(
			change === "account"
				? picker(id(4))
				: picker(acct, { ...main, name: "backup" }),
		);
		view.rerender(picker());
		await act(async () => resolve(row(7)));
		expect(signal.aborted).toBe(true);
		expect(onChoose).not.toHaveBeenCalled();
		expect(inspect).not.toHaveBeenCalled();
	});
	it("requires renewed consent for imported IDs on account replacement", async () => {
		const view = renderWithQuery(<Review />);
		fireEvent.click(await screen.findByRole("checkbox"));
		expect(screen.getByText("Send")).toBeEnabled();
		view.rerender(<Review account={id(8)} />);
		expect(screen.getByText("Send")).toBeDisabled();
		expect(await screen.findByRole("checkbox")).not.toBeChecked();
	});
	it.each([
		{ point: 1 },
		{ name: "backup" },
		{ source: "json:2" },
	])("rechecks the same ID after a change of assignment or file %o", async (next) => {
		const view = renderWithQuery(<Review />);
		fireEvent.click(await screen.findByRole("checkbox"));
		expect(screen.getByText("Send")).toBeEnabled();
		const calls = inspect.mock.calls.length;
		view.rerender(<Review {...next} />);
		expect(screen.getByText("Send")).toBeDisabled();
		expect(await screen.findByRole("checkbox")).not.toBeChecked();
		expect(inspect).toHaveBeenCalledTimes(calls + 1);
	});
	it("rejects mismatched identities even with matching labels", async () => {
		inspect.mockResolvedValueOnce(Response.json(row(9)));
		renderWithQuery(<Review />);
		expect(await screen.findByRole("alert")).toBeVisible();
		expect(screen.getByText("Send")).toBeDisabled();
	});
});
