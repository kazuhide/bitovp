import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	liveChannelPlanSchema,
	rebaseDestinations,
	renderTemplateOutputPrefix,
} from "@bitovp/core";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildLiveChannelPlan } from "@/app/live/new/build-live-plan";
import { newLiveState } from "@/app/live/new/live-presets";
import { ApiError } from "@/lib/api";
import { createSubmissionClient } from "@/lib/creation-submission";
import { canonicalCreateRequestJson } from "@/lib/creation-submission-contract";
import { sha256 } from "@/lib/creation-submission-digest";
import { renderWithOperatorSession as renderWithQuery } from "@/test/render";
import { LiveLaunchDialog } from "./live-launch-dialog";

const apiFetch = vi.fn();
vi.mock("@/lib/api", async () => {
	const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
	return {
		ApiError: actual.ApiError,
		apiFetch: (...args: unknown[]) => apiFetch(...args),
	};
});

const routerPush = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: routerPush }),
}));

afterEach(() => {
	apiFetch.mockReset();
	routerPush.mockReset();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const ID = "11111111-2222-4333-8444-555555555555";
beforeEach(() => sessionStorage.clear());
vi.mock("@/lib/auth/use-session", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useSession: () => ({
		status: "success",
		isFetchedAfterMount: true,
		isFetching: false,
		data: {
			configured: true,
			authenticated: true,
			mode: "users",
			role: "OPERATOR",
			organizationId: "org",
			effectiveUserId: "user",
		},
	}),
}));
const LIVE_BODY = JSON.parse(
	readFileSync(
		join(
			__dirname,
			"../../../../../packages/core/src/live/__fixtures__/live-zixi.plan.json",
		),
		"utf8",
	),
) as Record<string, unknown>;

function collectDestinations(node: unknown, out: string[] = []): string[] {
	if (Array.isArray(node)) {
		for (const item of node) {
			collectDestinations(item, out);
		}
	} else if (node && typeof node === "object") {
		const rec = node as Record<string, unknown>;
		if (typeof rec.outputKey === "string" && typeof rec.path === "string") {
			out.push(rec.path);
		}
		for (const v of Object.values(rec)) {
			collectDestinations(v, out);
		}
	}
	return out;
}

function publicMirrorTemplate() {
	const body = liveChannelPlanSchema.parse(LIVE_BODY);
	const primary = body.outputs[0];
	if (primary?.kind !== "S3") throw new Error("fixture");
	body.outputs.push({
		...primary,
		key: "secondary",
		bucket: "second-bucket",
	});
	body.deliveryMirrors = [{ outputKey: "secondary" }];
	for (const m of body.liveManifests) m.destination.acl = "PUBLIC_READ";
	return body;
}

describe("LiveLaunchDialog (ledger #109 §4.2)", () => {
	it("reviews the final expanded S3 paths, invalidates edits and binds the launched revision", async () => {
		const body = publicMirrorTemplate();
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === "/api/presets/" + ID)
				return { id: ID, name: "demo", body, revision: 3 };
			if (init?.method === "POST") return { id: ID };
			return [];
		});
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const submit = await screen.findByRole("button", {
			name: /Create channel/i,
		});
		expect(submit).toBeDisabled();
		const confirm = await screen.findByRole("checkbox", {
			name: /confirm public read/i,
		});
		fireEvent.click(confirm);
		expect(submit).toBeEnabled();
		fireEvent.change(screen.getByLabelText(/Output prefix/i), {
			target: { value: "other/{uuid}" },
		});
		expect(submit).toBeDisabled();
		expect(confirm).not.toBeChecked();
		fireEvent.click(confirm);
		fireEvent.click(submit);
		await waitFor(() => expect(routerPush).toHaveBeenCalled());
		const post = apiFetch.mock.calls.find(
			([, init]) => init?.method === "POST",
		);
		const submitted = JSON.parse(post?.[1].body);
		const { liveMirrorConfirmation } = await import(
			"@/lib/live-mirror-confirmation"
		);
		expect(submitted.mode).toBe("confirmPublicLiveMirrors");
		expect(submitted.request.plan.muxings[0].destination.path).toContain(
			"other/",
		);
		expect(submitted.confirmation).toBe(
			liveMirrorConfirmation(
				liveChannelPlanSchema.parse(submitted.request.plan),
				["org", "user:user"],
				{ action: "create", presetId: ID, presetRevision: 3 },
			),
		);
	});
	it("previews a fresh public S3 launch after correction and replays the retained request unchanged", async () => {
		const body = publicMirrorTemplate();
		const posts: RequestInit[] = [];
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${ID}`)
				return { id: ID, name: "demo", body, revision: 3 };
			if (url === "/api/live-channels" && init?.method === "POST") {
				posts.push(init);
				if (posts.length === 1) throw new ApiError(422, "Invalid launch");
				return { id: ID };
			}
			return [];
		});
		const open = () =>
			renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const launch = async (name: string) => {
			const input = await screen.findByLabelText(/Channel name/i);
			await waitFor(() => expect(input).not.toHaveValue(""));
			fireEvent.change(input, { target: { value: name } });
			const confirm = await screen.findByRole("checkbox", {
				name: /confirm public read/i,
			});
			expect(confirm).not.toBeChecked();
			fireEvent.click(confirm);
			const submit = screen.getByRole("button", { name: /Create channel/i });
			expect(submit).toBeEnabled();
			fireEvent.click(submit);
		};
		const first = open();
		await launch("Rejected");
		await screen.findByText("Create failed");
		await launch("Corrected");
		await waitFor(() => expect(routerPush).toHaveBeenCalledTimes(1));
		first.unmount();

		// Repeating the accepted form is a new launch, with its own output paths.
		const second = open();
		await launch("Corrected");
		await waitFor(() => expect(routerPush).toHaveBeenCalledTimes(2));
		second.unmount();
		const key = (index: number) =>
			new Headers(posts[index]?.headers).get("Idempotency-Key");
		const paths = (index: number) =>
			collectDestinations(
				JSON.parse(posts[index]?.body as string).request.plan,
			);
		expect(key(2)).not.toBe(key(1));
		expect(paths(2)).not.toEqual(paths(1));

		// The earlier 422 still has its own exact key, prefix and confirmation.
		open();
		await launch("Rejected");
		await waitFor(() => expect(routerPush).toHaveBeenCalledTimes(3));
		expect(key(3)).toBe(key(0));
		expect(posts[3]?.body).toBe(posts[0]?.body);
	});
	it("explains a saved template's Custom settings inline before the create action", async () => {
		apiFetch.mockResolvedValue({
			id: ID,
			name: "eve-show",
			body: LIVE_BODY,
			revision: 2,
		});
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const note = await screen.findByRole("note", {
			name: /will use Custom Live/,
		});
		expect(note).toHaveTextContent(/ZIXI/);
		expect(note).toHaveTextContent(
			/v720: The output frame rate is unspecified/,
		);
		expect(
			screen.getByRole("button", { name: /Create channel/i }),
		).toBeVisible();
		expect(
			apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
		).toBe(false);
	});
	it("keeps unstructured provider diagnostics out of the creation error", async () => {
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${ID}`)
				return { id: ID, name: "eve-show", body: LIVE_BODY, revision: 2 };
			if (init?.method === "POST")
				throw new Error("PRIVATE_PROVIDER_DIAGNOSTIC");
			return [];
		});
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		await screen.findByLabelText(/Channel name/i);
		const submit = screen.getByRole("button", { name: /Create channel/i });
		fireEvent.click(submit);
		await waitFor(() =>
			expect(
				apiFetch.mock.calls.some(([, init]) => init?.method === "POST"),
			).toBe(true),
		);
		await waitFor(() => expect(submit).toBeEnabled());
		expect(screen.queryByText(/PRIVATE_PROVIDER_DIAGNOSTIC/)).toBeNull();
		expect(screen.getByText("Create failed")).toBeInTheDocument();
	});
	it("retains the visible generated name and request after a lost response across midnight", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2030-01-01T23:59:59Z"));
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${ID}`)
				return { id: ID, name: "eve-show", body: LIVE_BODY, revision: 2 };
			if (url === "/api/live-channels" && init?.method === "POST")
				throw new Error("response lost");
			return [];
		});
		const view = renderWithQuery(
			<LiveLaunchDialog presetId={ID} onClose={() => {}} />,
		);
		const name = (await screen.findByLabelText(
			/Channel name/i,
		)) as HTMLInputElement;
		await waitFor(() => expect(name.value).not.toBe(""));
		const visibleName = name.value;
		fireEvent.click(screen.getByRole("button", { name: /Create channel/i }));
		await screen.findByText("Create failed");
		view.unmount();
		vi.setSystemTime(new Date("2030-01-02T00:00:01Z"));
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const restored = await screen.findByLabelText(/Channel name/i);
		await waitFor(() => expect(restored).toHaveValue(visibleName));
		fireEvent.click(screen.getByRole("button", { name: /Create channel/i }));
		await waitFor(() =>
			expect(
				apiFetch.mock.calls.filter(([url]) => url === "/api/live-channels"),
			).toHaveLength(2),
		);
		const posts = apiFetch.mock.calls.filter(
			([url]) => url === "/api/live-channels",
		);
		expect(new Headers(posts[1]?.[1].headers).get("Idempotency-Key")).toBe(
			new Headers(posts[0]?.[1].headers).get("Idempotency-Key"),
		);
		expect(posts[1]?.[1].body).toBe(posts[0]?.[1].body);
	});
	it("retries a lost response with the same key and output paths, and changes both after editing", async () => {
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${ID}`)
				return { id: ID, name: "eve-show", body: LIVE_BODY, revision: 2 };
			if (url === "/api/live-channels" && init?.method === "POST")
				throw new Error("response lost");
			return [];
		});
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const name = await screen.findByLabelText(/Channel name/i);
		const submit = screen.getByRole("button", { name: /Create channel/i });
		fireEvent.click(submit);
		await screen.findByText("Create failed");
		fireEvent.click(submit);
		await waitFor(() =>
			expect(
				apiFetch.mock.calls.filter(([url]) => url === "/api/live-channels"),
			).toHaveLength(2),
		);
		await waitFor(() => expect(submit).toBeEnabled());
		fireEvent.change(name, { target: { value: "Edited launch" } });
		fireEvent.click(submit);
		await waitFor(() =>
			expect(
				apiFetch.mock.calls.filter(([url]) => url === "/api/live-channels"),
			).toHaveLength(3),
		);
		const posts = apiFetch.mock.calls.filter(
			([url]) => url === "/api/live-channels",
		);
		const requestKey = new Headers(posts[0]?.[1].headers).get(
			"Idempotency-Key",
		);
		expect(requestKey).toMatch(/^[a-f0-9]{64}$/);
		expect(new Headers(posts[1]?.[1].headers).get("Idempotency-Key")).toBe(
			requestKey,
		);
		expect(posts[1]?.[1].body).toBe(posts[0]?.[1].body);
		expect(new Headers(posts[2]?.[1].headers).get("Idempotency-Key")).not.toBe(
			requestKey,
		);
		expect(
			collectDestinations(JSON.parse(posts[2]?.[1].body).plan),
		).not.toEqual(collectDestinations(JSON.parse(posts[0]?.[1].body).plan));
	});
	it("asks only name + schedule; creates the RENAMED plan with provenance (no schedule = none posted)", async () => {
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${ID}`) {
				return { id: ID, name: "eve-show", body: LIVE_BODY, revision: 2 };
			}
			if (url === "/api/live-channels" && init?.method === "POST") {
				return { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee7" };
			}
			return [];
		});
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);

		const name = (await screen.findByLabelText(
			/Channel name/i,
		)) as HTMLInputElement;
		expect(name.value).toMatch(/^eve-show \d{4}-\d{2}-\d{2}$/);
		// A live template asks for NO source rows — ingest is push .
		expect(screen.queryByText(/Sources/)).not.toBeInTheDocument();

		fireEvent.change(name, { target: { value: "friday-show" } });
		fireEvent.click(screen.getByRole("button", { name: /Create channel/i }));
		await waitFor(() => {
			expect(routerPush).toHaveBeenCalledWith(
				"/live/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee7",
			);
		});
		const post = apiFetch.mock.calls.find(
			([url]) => url === "/api/live-channels",
		);
		if (!post) {
			throw new Error("POST never fired");
		}
		const payload = JSON.parse((post[1] as RequestInit).body as string) as {
			plan: { name: string };
			schedule?: unknown;
			presetId: string;
			presetRevision: number;
		};
		expect(payload.plan.name).toBe("friday-show");
		expect(payload.schedule).toBeUndefined();
		expect(payload.presetId).toBe(ID);
		expect(payload.presetRevision).toBe(2);
		// review-109pr1 L1: the posted plan is the REBASE, not the template's
		// own destinations — every destination sits under the per-launch
		// {template}/{date}-{uuid} prefix.
		const destinations = collectDestinations(payload.plan);
		expect(destinations.length).toBeGreaterThan(0);
		for (const path of destinations) {
			expect(path).toMatch(/^eve-show\/\d{4}-\d{2}-\d{2}-[0-9a-f]{32}\//);
		}
	});

	it("two launches of ONE template share ZERO output paths (design §4.2/§8 — review-109pr1 L1, Critical)", async () => {
		const payloads: Array<{ plan: unknown }> = [];
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${ID}`) {
				return { id: ID, name: "eve-show", body: LIVE_BODY, revision: 2 };
			}
			if (url === "/api/live-channels" && init?.method === "POST") {
				payloads.push(JSON.parse(init.body as string));
				return {
					id: `eeeeeeee-eeee-4eee-8eee-${String(payloads.length).padStart(12, "0")}`,
				};
			}
			return [];
		});
		for (let i = 0; i < 2; i += 1) {
			const view = renderWithQuery(
				<LiveLaunchDialog presetId={ID} onClose={() => {}} />,
			);
			await screen.findByLabelText(/Channel name/i);
			fireEvent.click(screen.getByRole("button", { name: /Create channel/i }));
			await waitFor(() => {
				expect(payloads.length).toBe(i + 1);
			});
			view.unmount();
		}
		const first = new Set(collectDestinations(payloads[0]?.plan));
		const second = collectDestinations(payloads[1]?.plan);
		expect(first.size).toBeGreaterThan(0);
		expect(second.length).toBeGreaterThan(0);
		// The whole point of a channel template is launching it twice — the
		// first cut wrote both channels at the template's own paths.
		for (const path of second) {
			expect(first.has(path)).toBe(false);
		}
	});

	async function legacyLaunch(
		preset: "cmaf-abr" | "ott-1080p-abr",
		prefixTemplate: string,
	) {
		const relay = preset === "cmaf-abr";
		const state = relay
			? newLiveState("cmaf-abr")
			: newLiveState("ott-1080p-abr", "live/sample");
		state.accountId = ID;
		state.output.credentialId = ID;
		if (relay) {
			state.start.streamKey = "synthetic";
		} else {
			state.output.bucket = "example";
			state.redundantRtmp.staticIngestPoints = [
				{ name: "primary", streamKeyType: "ASSIGN", streamKeyId: ID },
			];
			vi.stubGlobal(
				"fetch",
				vi
					.fn()
					.mockImplementation(async () =>
						Response.json({ id: ID, status: "ASSIGNED", type: "RESERVED" }),
					),
			);
		}
		const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
		const send = vi.fn().mockRejectedValue(new Error("response lost"));
		const old = createSubmissionClient(
			["org", "user", "live", `template:${ID}:3`],
			{ storage: sessionStorage, send },
		);
		const seed = old.getSeed();
		const render = (text: string, uuid: string) =>
			renderTemplateOutputPrefix(text, {
				objectKey: "",
				templateName: "relay",
				now: new Date(seed.createdAt),
				uuid,
			});
		const name = render("{template} {date}", seed.nonce);
		const version = { presetId: ID, presetRevision: 3 };
		await expect(
			old.submit(
				{
					plan,
					name,
					schedule: null,
					prefixTemplate,
					templateName: "relay",
					...version,
					renderedAt: seed.createdAt,
				},
				({ nonce }) => ({
					plan: {
						...liveChannelPlanSchema.parse(
							rebaseDestinations(plan, render(prefixTemplate, nonce)),
						),
						name,
					},
					...version,
				}),
			),
		).rejects.toThrow("response lost");
		// Before the upgrade the template retained only intent metadata.
		const storageKey = sessionStorage.key(0);
		if (!storageKey) throw new Error("Missing receipt");
		const stored = JSON.parse(sessionStorage.getItem(storageKey) || "");
		delete stored.pending[0].currentLiveReceipt;
		sessionStorage.setItem(storageKey, JSON.stringify(stored));
		const original = send.mock.calls[0]?.[1];
		const digest = await sha256(
			canonicalCreateRequestJson(JSON.parse(original.body)),
		);
		return { plan, original, digest };
	}
	it.each([
		"deleted",
		"rejected",
	] as const)("keeps the same new relay key across a reload after the old custom prefix was %s", async (scenario) => {
		const prefix = "my-prefix/{uuid}";
		const { plan, original } = await legacyLaunch("cmaf-abr", prefix);
		const calls = () =>
			apiFetch.mock.calls.filter(([url]) => url === "/api/live-channels");
		const requestKey = (init: RequestInit) =>
			new Headers(init.headers).get("Idempotency-Key");
		const creates: RequestInit[] = [];
		apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
			if (url === `/api/presets/${ID}`)
				return { id: ID, name: "relay", body: plan, revision: 3 };
			if (!init) return [];
			if (JSON.parse(String(init.body)).mode === "inspectLiveCreation") {
				if (scenario === "deleted")
					throw new ApiError(410, "deleted", { code: "CREATE_REQUEST_GONE" });
				throw new ApiError(404, "missing", {
					code: "CREATE_REQUEST_NOT_FOUND",
				});
			}
			if (requestKey(init) === requestKey(original))
				throw new ApiError(422, "expired schedule");
			creates.push(init);
			if (creates.length === 1) throw new Error("response lost");
			return { id: ID };
		});
		const open = () =>
			renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const first = open();
		const field = await screen.findByLabelText(/Output prefix/);
		fireEvent.change(field, { target: { value: prefix } });
		fireEvent.click(
			screen.getByRole("button", { name: "Check previous submission" }),
		);
		const separate = () =>
			screen.findByRole("checkbox", { name: /separate channel/i });
		if (scenario === "rejected") {
			fireEvent.click(
				await screen.findByRole("button", { name: "Retry at the relay root" }),
			);
			fireEvent.click(await separate());
			expect(calls()).toHaveLength(2);
			expect(creates).toHaveLength(0);
		}
		await waitFor(() =>
			expect(screen.queryByLabelText(/Output prefix/)).toBeNull(),
		);
		const launch = async () => {
			const name = await screen.findByLabelText(/Channel name/i);
			await waitFor(() => expect(name).not.toHaveValue(""));
			fireEvent.change(name, { target: { value: "next broadcast" } });
			fireEvent.click(screen.getByRole("button", { name: "Create channel" }));
		};
		await launch();
		await waitFor(() => expect(creates).toHaveLength(1));
		first.unmount();
		open();
		if (scenario === "rejected") {
			expect(
				await screen.findByRole("button", {
					name: "Check previous submission",
				}),
			).toBeVisible();
			fireEvent.click(await separate());
		}
		await launch();
		await waitFor(() => expect(routerPush).toHaveBeenCalledWith(`/live/${ID}`));
		expect(creates).toHaveLength(2);
		expect(creates[0]?.body).toBe(creates[1]?.body);
		expect(requestKey(creates[0] as RequestInit)).not.toBe(
			requestKey(original),
		);
		expect(requestKey(creates[0] as RequestInit)).toBe(
			requestKey(creates[1] as RequestInit),
		);
		if (scenario === "rejected")
			expect(JSON.stringify(sessionStorage)).toContain(requestKey(original));
	});

	it.each([
		["cmaf-abr", "{template}/{date}-{uuid}"],
		["cmaf-abr", "my-prefix/{uuid}"],
		["ott-1080p-abr", "events/{uuid}"],
	] as const)("recovers a pre-upgrade %s launch using its original prefix %s without resubmitting", async (preset, prefixTemplate) => {
		const relay = preset === "cmaf-abr";
		const { plan, original, digest } = await legacyLaunch(
			preset,
			prefixTemplate,
		);
		const calls = () =>
			apiFetch.mock.calls.filter(([url]) => url === "/api/live-channels");
		apiFetch.mockImplementation(async (url: string) => {
			if (url === `/api/presets/${ID}`)
				return { id: ID, name: "relay", body: plan, revision: 3 };
			if (prefixTemplate === "my-prefix/{uuid}" && calls().length === 2)
				throw new ApiError(409, "conflict", {
					code: "CREATE_REQUEST_CONFLICT",
				});
			if (calls().length === 1)
				throw new ApiError(404, "pending", {
					code: "CREATE_REQUEST_NOT_FOUND",
				});
			return { id: ID };
		});
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const field = await screen.findByLabelText(/Output prefix/);
		const action = () =>
			screen.getByRole("button", { name: "Check previous submission" });
		if (relay)
			expect(
				screen.queryByRole("button", { name: /Create channel/i }),
			).toBeNull();
		else
			expect(
				screen.getByRole("button", { name: /Create channel/i }),
			).toBeDisabled();
		expect(
			screen.queryByRole("button", { name: "Retry at the relay root" }),
		).toBeNull();
		fireEvent.change(field, { target: { value: "different" } });
		fireEvent.click(action());
		await screen.findByText(/Match the previous/);
		expect(calls()).toHaveLength(0);
		fireEvent.change(field, { target: { value: prefixTemplate } });
		fireEvent.click(action());
		await waitFor(() => expect(calls()).toHaveLength(1));
		await waitFor(() => expect(action()).toBeEnabled());
		if (relay)
			expect(
				screen.queryByRole("button", { name: /Create channel/i }),
			).toBeNull();
		else
			expect(
				screen.getByRole("button", { name: /Create channel/i }),
			).toBeDisabled();
		const retry = prefixTemplate === "my-prefix/{uuid}";
		if (retry) {
			// A previous request committed in the interval after the miss.
			// The explicit corrected retry must retain the old lookup on conflict.
			const button = screen.getByRole("button", {
				name: "Retry at the relay root",
			});
			expect(screen.getByText(/will use the relay root/)).toBeVisible();
			expect(calls()).toHaveLength(1);
			fireEvent.click(button);
			await waitFor(() => expect(calls()).toHaveLength(2));
			const root = JSON.parse(calls()[1]?.[1].body).plan;
			expect(collectDestinations(root).length).toBeGreaterThan(0);
			expect(collectDestinations(root).every((path) => path === "/")).toBe(
				true,
			);
			expect(field).toHaveValue(prefixTemplate);
			await waitFor(() => expect(action()).toBeEnabled());
		}
		fireEvent.click(action());
		await waitFor(() => expect(routerPush).toHaveBeenCalledWith(`/live/${ID}`));
		expect(calls()).toHaveLength(retry ? 3 : 2);
		for (const [, init] of calls()) {
			expect(init.method).toBe("POST");
			expect(new Headers(init.headers).get("Idempotency-Key")).toBe(
				new Headers(original.headers).get("Idempotency-Key"),
			);
			expect(new Headers(init.headers).get("x-bitovp-create-session")).toBe(
				JSON.stringify(["org", "user"]),
			);
			if (retry && init === calls()[1]?.[1]) continue;
			expect(JSON.parse(init.body)).toEqual({
				mode: "inspectLiveCreation",
				requestDigest: digest,
			});
		}
	});
	it.each([
		[409, "CREATE_REQUEST_CONFLICT", true],
		[409, "CREATE_SESSION_CHANGED", false],
		[503, "CREATE_REQUEST_CONFLICT", false],
	] as const)("inspects an unmarked fixed-root relay receipt only on a strict digest conflict (%i, %s)", async (status, code, shouldRecover) => {
		const state = newLiveState("cmaf-abr-30fps");
		state.accountId = ID;
		state.output.credentialId = ID;
		const body = buildLiveChannelPlan(state);
		const calls = () =>
			apiFetch.mock.calls.filter(([path]) => path === "/api/live-channels");
		apiFetch.mockImplementation(async (url: string) => {
			if (url === `/api/presets/${ID}`)
				return { id: ID, name: "relay", body, revision: 3 };
			if (calls().length === 1) throw new Error("response lost");
			if (calls().length === 2)
				throw new ApiError(status, "unconfirmed", { code });
			return { id: ID };
		});
		const open = () =>
			renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		const first = open();
		await screen.findByText(/relay root/);
		fireEvent.click(screen.getByRole("button", { name: "Create channel" }));
		await waitFor(() => expect(calls()).toHaveLength(1));
		first.unmount();
		// The first fixed-root version kept just the old intent digest and key.
		const slot = sessionStorage.key(0);
		if (!slot) throw new Error("Missing receipt");
		const saved = JSON.parse(sessionStorage.getItem(slot) || "");
		delete saved.pending[0].currentLiveReceipt;
		delete saved.pending[0].format;
		expect(saved.pending[0].reservedDigest).toBeUndefined();
		expect(saved.pending[0].relayRetryDigest).toBeUndefined();
		sessionStorage.setItem(slot, JSON.stringify(saved));
		open();
		const action = await screen.findByRole("button", {
			name: "Check previous submission",
		});
		await waitFor(() => expect(action).toBeEnabled());
		fireEvent.click(action);
		await waitFor(() => expect(calls()).toHaveLength(shouldRecover ? 3 : 2));
		if (shouldRecover)
			await waitFor(() =>
				expect(routerPush).toHaveBeenCalledWith(`/live/${ID}`),
			);
		else {
			await waitFor(() => expect(action).toBeEnabled());
			expect(routerPush).not.toHaveBeenCalled();
			expect(calls()).toHaveLength(2);
			expect(sessionStorage.getItem(slot)).toBeTruthy();
		}
		const firstRequest = calls()[0]?.[1];
		const rootDigest = await sha256(
			canonicalCreateRequestJson(JSON.parse(firstRequest.body)),
		);
		for (const [, init] of calls().slice(1)) {
			expect(init.method).toBe("POST");
			expect(new Headers(init.headers).get("Idempotency-Key")).toBe(
				new Headers(firstRequest.headers).get("Idempotency-Key"),
			);
			expect(JSON.parse(init.body)).toEqual({
				mode: "inspectLiveCreation",
				requestDigest:
					init === calls()[1]?.[1]
						? expect.not.stringMatching(rootDigest)
						: rootDigest,
			});
		}
	});

	it("keeps the dedicated 30fps relay root on template launch", async () => {
		const state = newLiveState("cmaf-abr-30fps");
		state.accountId = ID;
		state.output.credentialId = ID;
		const body = buildLiveChannelPlan(state);
		apiFetch.mockImplementation(async (url: string) =>
			url === `/api/presets/${ID}`
				? { id: ID, name: "relay", body, revision: 3 }
				: { id: ID },
		);
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		expect(await screen.findByText(/relay root/)).toBeVisible();
		expect(document.getElementById("tpl-live-prefix")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /Create channel/i }));
		await waitFor(() => expect(routerPush).toHaveBeenCalled());
		const sent = apiFetch.mock.calls.find(
			([url]) => url === "/api/live-channels",
		);
		const plan = JSON.parse(sent?.[1].body).plan;
		expect(
			plan.muxings.map(
				(m: { destination: { path: string } }) => m.destination.path,
			),
		).toEqual(["/", "/", "/", "/"]);
	});
	it("refuses a body that is not a live plan", async () => {
		apiFetch.mockImplementation(async (url: string) => {
			if (url === `/api/presets/${ID}`) {
				return {
					id: ID,
					name: "vod-thing",
					body: { planVersion: 1 },
					revision: 1,
				};
			}
			return [];
		});
		renderWithQuery(<LiveLaunchDialog presetId={ID} onClose={() => {}} />);
		expect(
			await screen.findByText(/not a valid live channel plan/i),
		).toBeInTheDocument();
	});
});
