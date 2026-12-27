import { webcrypto } from "node:crypto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newLiveState } from "@/app/live/new/live-presets";
import { EMPTY_SCHEDULE_DRAFT } from "@/app/live/new/schedule-section";
import { DEFAULT_WIZARD_STATE } from "@/app/vod/new/build-plan";
import { creationIntentDigest } from "./creation-submission-digest";
import {
	draftKey,
	readWizardDraft,
	restoreLiveWizardDraft,
	writeWizardDraft,
} from "./wizard-draft";

const { session } = vi.hoisted(() => ({
	session: {
		status: "success",
		isFetching: false,
		isFetchedAfterMount: true,
		data: {
			mode: "users",
			configured: true,
			authenticated: true,
			loginKind: "password-form",
			role: "OPERATOR",
			effectiveUserId: "user",
			organizationId: "org",
			isImpersonating: false,
		},
	},
}));
vi.mock("./auth/use-session", () => ({ useSession: () => session }));

import { type LiveDraftRevision, useWizardDraft } from "./wizard-draft-hook";

const key = draftKey(["org", "user"], "vod", "new");
const value = { ...DEFAULT_WIZARD_STATE, name: "current" };
beforeEach(() => {
	localStorage.clear();
	vi.useFakeTimers();
	session.status = "success";
	session.isFetching = false;
	session.isFetchedAfterMount = true;
	session.data.effectiveUserId = "user";
	session.data.isImpersonating = false;
});
afterEach(() => vi.useRealTimers());

const legacyLiveKey = 'bitovp.wizard-draft:["org","user","live","new"]';
const liveDraftKey = draftKey(["org", "user"], "live", "new");
const legacyValue = {
	name: "Submitted",
	inputKind: "RTMP",
	mirror: { kind: "S3", bucket: "first", basePath: "live/a" },
};
function oldLiveRecord(value = legacyValue, step = 3) {
	return JSON.stringify({
		version: 2,
		kind: "live",
		savedAt: Date.now(),
		step,
		value,
	});
}
function mountLiveDraft() {
	return renderHook(
		(name: string) =>
			useWizardDraft({
				kind: "live",
				context: "new",
				value: { ...newLiveState("ott-1080p-abr", "live/test"), name },
				step: 3,
				onRestore: vi.fn(),
			}),
		{ initialProps: "Initial" },
	);
}

it.each([
	"autosave",
	"discard",
])("waits for an older tab's Live lock and rechecks its replacement before %s", (action) => {
	localStorage.setItem(legacyLiveKey, oldLiveRecord());
	const hook = mountLiveDraft();
	expect(hook.result.current.pending?.value.name).toBe("Submitted");
	if (action === "autosave") act(() => hook.result.current.restore());
	// The released client holds this origin lock until its replacement is saved.
	const waiting: (() => void)[] = [];
	const request = vi.spyOn(navigator.locks, "request").mockImplementation(((
		scope: string,
		apply: () => void,
	) => {
		if (scope === legacyLiveKey) waiting.push(apply);
		else apply();
		return Promise.resolve();
	}) as LockManager["request"]);
	try {
		if (action === "autosave") {
			hook.rerender("Edited");
			act(() => vi.advanceTimersByTime(301));
		} else act(() => hook.result.current.discard());
		expect(waiting).toHaveLength(1);
		const sibling = oldLiveRecord({ ...legacyValue, name: "Sibling" });
		localStorage.setItem(legacyLiveKey, sibling);
		act(() => waiting[0]?.());
		expect(localStorage.getItem(liveDraftKey)).toBeNull();
		expect(localStorage.getItem(legacyLiveKey)).toBe(sibling);
		expect(hook.result.current.pending?.value.name).toBe("Sibling");
	} finally {
		request.mockRestore();
	}
});

it.each([
	"",
	":working",
])("clears the exact pre-v4 Live receipt in '%s' without reviving the offer", async (suffix) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const slot = legacyLiveKey + suffix;
		localStorage.setItem(slot, oldLiveRecord());
		const hook = mountLiveDraft();
		expect(hook.result.current.pending?.value).toHaveProperty("mirrorSet");
		const digest = await creationIntentDigest([legacyLiveKey, legacyValue]);
		await act(async () => hook.result.current.finishRecoveredLive(digest));
		expect(hook.result.current.available).toBe(false);
		expect(localStorage.getItem(slot)).toBeNull();
		act(() => vi.advanceTimersByTime(500));
		hook.unmount();
		expect(mountLiveDraft().result.current.available).toBe(false);
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each([
	"",
	":working",
])("retires a submitted pre-v4 Live draft hidden behind a newer editor's '%s' slot", async (suffix) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const current = liveDraftKey + suffix;
		const previous = legacyLiveKey + suffix;
		const saved = writeWizardDraft(
			current,
			"live",
			{ name: "Other editor" },
			1,
		);
		localStorage.setItem(previous, oldLiveRecord());
		const hook = mountLiveDraft();
		expect(hook.result.current.pending?.value.name).toBe("Other editor");
		const digest = await creationIntentDigest([legacyLiveKey, legacyValue]);
		await act(async () => hook.result.current.finishRecoveredLive(digest));
		expect(hook.result.current.pending?.value.name).toBe("Other editor");
		expect(localStorage.getItem(current)).toBe(saved);
		expect(localStorage.getItem(previous)).toBeNull();
		// The visible v4 draft is still the same revision, and removing it
		// must not resurrect a submission from the old tab.
		act(() => hook.result.current.discard());
		expect(localStorage.getItem(current)).toBeNull();
		hook.unmount();
		expect(mountLiveDraft().result.current.available).toBe(false);
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each([
	"before lookup",
	"during lookup",
	"v4 arrives",
	"v4 changes",
])("preserves independent edits while checking physical Live slots (%s)", async (scenario) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const saveCurrent = (name: string) =>
			writeWizardDraft(liveDraftKey, "live", { name }, 2);
		let current = scenario === "v4 arrives" ? null : saveCurrent("New editor");
		const replacement = oldLiveRecord({ ...legacyValue, name: "Later edit" });
		localStorage.setItem(
			legacyLiveKey,
			scenario === "before lookup" ? replacement : oldLiveRecord(),
		);
		const hook = mountLiveDraft();
		const digest = await creationIntentDigest([legacyLiveKey, legacyValue]);
		let older = scenario === "before lookup" ? replacement : null;
		await act(async () => {
			const pending = hook.result.current.finishRecoveredLive(digest);
			if (scenario === "during lookup") {
				older = oldLiveRecord(legacyValue, 4);
				localStorage.setItem(legacyLiveKey, older);
			}
			if (scenario.startsWith("v4 ")) current = saveCurrent("Updated");
			await pending;
		});
		expect(localStorage.getItem(liveDraftKey)).toBe(current);
		expect(localStorage.getItem(legacyLiveKey)).toBe(older);
		if (scenario === "v4 arrives")
			expect(hook.result.current.pending?.value.name).toBe("Updated");
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each([
	"unchanged",
	"working",
	"before debounce",
	"reopened",
	"edited before autosave",
	"reverted",
	"reverted working",
	"reverted after reopen",
	"reverted after legacy step",
	"reverted after legacy step working",
	"reverted after reopen and legacy step",
	"reverted after separate legacy edit",
	"reverted after legacy removal",
	"reverted preset",
	"reverted preset working",
	"reverted after reopen preset",
	"reverted after legacy step preset",
	"reverted preset then new edit",
	"unsaved edit",
	"changed defaults",
	"changed mirror",
	"concurrent v4",
	"replaced source",
])("checks the exact restored projection when a pre-v4 Live receipt is recovered (%s)", async (scenario) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const suffix = scenario.endsWith("working") ? ":working" : "";
		const slot = liveDraftKey + suffix;
		const previous = legacyLiveKey + suffix;
		const base = {
			...newLiveState("ott-1080p-abr", "live/test"),
			schedule: EMPTY_SCHEDULE_DRAFT,
		};
		const submitted = {
			...legacyValue,
			mirror: {
				...base.output,
				kind: "S3",
				bucket: "first",
				basePath: "live/a",
			},
		};
		const serialized = oldLiveRecord(submitted);
		localStorage.setItem(previous, serialized);
		let materialized = base;
		const preset = scenario.includes("preset");
		const mount = (defaults = base, resume?: LiveDraftRevision) =>
			renderHook(
				(value: typeof base) =>
					useWizardDraft({
						kind: "live",
						liveRestoreBase: defaults,
						livePreset: preset ? { resume } : undefined,
						context: "new",
						value,
						step: 3,
						onRestore: (saved) => {
							materialized = restoreLiveWizardDraft(base, saved);
						},
					}),
				{ initialProps: defaults },
			);
		let hook = mount();
		act(() => hook.result.current.restore());
		expect(materialized.mirror?.mirrorReview).toBe("required");
		const initial =
			scenario === "edited before autosave"
				? { ...materialized, name: "Edited" }
				: materialized;
		hook.rerender(initial);
		if (scenario !== "before debounce") {
			act(() => vi.advanceTimersByTime(301));
			expect(JSON.parse(localStorage.getItem(slot) ?? "{}")).toMatchObject({
				version: 4,
				legacyRevision: expect.any(String),
				legacyProjection: expect.any(String),
				value: { name: initial.name, schedule: expect.any(Object) },
			});
		}
		const reverted = scenario.startsWith("reverted");
		if (reverted || scenario === "unsaved edit") {
			hook.rerender({ ...materialized, name: "Saved edit" });
			act(() => vi.advanceTimersByTime(301));
			expect(readWizardDraft(slot, "live")?.value.name).toBe("Saved edit");
			if (scenario.startsWith("reverted after reopen")) {
				hook.unmount();
				hook = mount();
				act(() => hook.result.current.restore());
				expect(materialized.name).toBe("Saved edit");
			}
			// Recovery runs before the next debounce. Reverting to the
			// submitted form must not displace a different saved revision.
			hook.rerender(reverted ? initial : { ...initial, name: "Unsaved edit" });
		}
		if (scenario === "changed defaults" || scenario === "changed mirror") {
			if (!materialized.mirror) throw new Error("missing restored mirror");
			hook.rerender(
				scenario === "changed defaults"
					? {
							...materialized,
							output: { ...materialized.output, bucket: "Edited" },
						}
					: {
							...materialized,
							mirror: {
								...materialized.mirror,
								mirrorReview: "confirmed",
								privateS3Mirror: true,
							},
						},
			);
			act(() => vi.advanceTimersByTime(301));
		}
		if (scenario === "reopened" || scenario === "changed defaults") {
			hook.unmount();
			// A fresh load may generate a different folder, or supply defaults
			// that now coincide with an edit. Use the original restoration.
			const output =
				scenario === "reopened"
					? { ...base.output, basePath: "live/new-page" }
					: { ...base.output, bucket: "Edited" };
			hook = mount({ ...base, output });
			expect(hook.result.current.available).toBe(true);
		}
		if (scenario === "replaced source" || scenario.includes("legacy step"))
			localStorage.setItem(previous, oldLiveRecord(submitted, 4));
		const separate =
			scenario === "reverted after separate legacy edit"
				? oldLiveRecord({ ...submitted, name: "Other tab" })
				: null;
		if (separate) localStorage.setItem(previous, separate);
		if (scenario === "reverted after legacy removal")
			localStorage.removeItem(previous);
		const digest = await creationIntentDigest([legacyLiveKey, submitted]);
		let retained =
			reverted ||
			[
				"edited before autosave",
				"changed defaults",
				"changed mirror",
				"replaced source",
			].includes(scenario)
				? localStorage.getItem(slot)
				: null;
		await act(async () => {
			const pending = hook.result.current.finishRecoveredLive(digest);
			if (scenario === "concurrent v4")
				retained =
					writeWizardDraft(
						slot,
						"live",
						{ ...materialized, name: "Sibling" },
						4,
					) ?? null;
			await pending;
		});
		expect(localStorage.getItem(previous)).toBe(separate);
		if (scenario === "unsaved edit") {
			expect(readWizardDraft(slot, "live")?.value.name).toBe("Unsaved edit");
			retained = localStorage.getItem(slot);
		}
		expect(localStorage.getItem(slot)).toBe(retained);
		act(() => vi.advanceTimersByTime(500));
		expect(readWizardDraft(slot, "live")?.value).toEqual(
			retained ? JSON.parse(retained).value : undefined,
		);
		if (!retained) expect(hook.result.current.available).toBe(false);
		if (preset) {
			const changed = scenario.endsWith("then new edit");
			if (changed) hook.rerender({ ...initial, name: "Late edit" });
			const revision =
				await hook.result.current.prepareLivePreset("preset:moq");
			if (!revision) throw new Error("Preset switch failed");
			if (changed) {
				expect(readWizardDraft(slot, "live")?.value.name).toBe("Late edit");
			} else {
				expect(localStorage.getItem(slot)).toBe(retained);
				// Undo returns to the submitted form, not the saved edit.
				hook.unmount();
				hook = mount(initial, revision);
				expect(hook.result.current.pending?.value.name).toBe("Saved edit");
			}
		}
		hook.unmount();
		expect(mount().result.current.available).toBe(!!retained);
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each([
	"other scope",
	"other edit",
	"concurrent step",
])("keeps a different legacy Live revision after recovery (%s)", async (scenario) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const value =
			scenario === "other edit"
				? { ...legacyValue, name: "Sibling" }
				: legacyValue;
		localStorage.setItem(legacyLiveKey, oldLiveRecord());
		const hook = mountLiveDraft();
		// Another editor may replace the offered revision before lookup starts.
		if (scenario === "other edit")
			localStorage.setItem(legacyLiveKey, oldLiveRecord(value));
		const originalKey =
			scenario === "other scope"
				? legacyLiveKey.replace("user", "other")
				: legacyLiveKey;
		const digest = await creationIntentDigest([originalKey, legacyValue]);
		let expected = localStorage.getItem(legacyLiveKey);
		await act(async () => {
			const lookup = hook.result.current.finishRecoveredLive(digest);
			if (scenario === "concurrent step") {
				expected = oldLiveRecord(legacyValue, 4);
				localStorage.setItem(legacyLiveKey, expected);
			}
			await lookup;
		});
		expect(localStorage.getItem(legacyLiveKey)).toBe(expected);
		expect(hook.result.current.available).toBe(true);
		expect(hook.result.current.pending?.value.name).toBe(value.name);
		if (scenario === "concurrent step")
			expect(hook.result.current.pending?.step).toBe(4);
	} finally {
		vi.unstubAllGlobals();
	}
});

it.each([
	"receipt",
	"direct success",
	"discard",
	"newer working edit",
	"preset undo",
])("keeps the other Live working draft when restoring a newer original (%s)", async (action) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const base = {
			...newLiveState("ott-1080p-abr", "live/test"),
			schedule: EMPTY_SCHEDULE_DRAFT,
		};
		const submitted = {
			...legacyValue,
			mirror: { ...base.output, ...legacyValue.mirror },
		};
		const mount = (resume?: LiveDraftRevision, initialProps = base) => {
			const livePreset = { resume };
			return renderHook(
				(value: typeof base) =>
					useWizardDraft({
						kind: "live",
						liveRestoreBase: base,
						livePreset,
						context: "new",
						value,
						step: 3,
						onRestore: vi.fn(),
					}),
				{ initialProps },
			);
		};
		localStorage.setItem(
			legacyLiveKey,
			oldLiveRecord({ ...submitted, name: "Original" }),
		);
		const first = mount();
		act(() => first.result.current.continueLive());
		first.rerender({ ...base, name: "Working" });
		act(() => vi.advanceTimersByTime(301));
		first.unmount();
		const working = `${liveDraftKey}:working`;
		let saved = localStorage.getItem(working);
		expect(readWizardDraft(working, "live")?.value.name).toBe("Working");

		// A tab still running the released client sees only the original.
		localStorage.setItem(legacyLiveKey, oldLiveRecord(submitted));
		let view = mount();
		const offered = view.result.current.pending;
		expect(offered?.value.name).toBe("Submitted");
		if (!offered) throw new Error("Missing original");
		if (action === "discard") {
			act(() => view.result.current.discard());
			view.rerender({ ...base, name: "Fresh" });
			act(() => vi.advanceTimersByTime(301));
			expect(readWizardDraft(liveDraftKey, "live")?.value.name).toBe("Fresh");
			expect(localStorage.getItem(working)).toBe(saved);
			return;
		}
		act(() => view.result.current.restore());
		const restored = restoreLiveWizardDraft(base, offered);
		view.rerender(restored);
		if (action === "newer working edit") {
			saved =
				writeWizardDraft(working, "live", { ...base, name: "Edited" }, 4) ??
				null;
		}
		if (action === "preset undo") {
			const revision =
				await view.result.current.prepareLivePreset("preset:moq");
			expect(revision?.writeKey).toBe(liveDraftKey);
			view.unmount();
			if (!revision) throw new Error("Missing revision");
			view = mount(revision, restored);
		}
		act(() => vi.advanceTimersByTime(301));
		expect(localStorage.getItem(working)).toBe(saved);
		expect(
			JSON.parse(localStorage.getItem(liveDraftKey) ?? "{}"),
		).toMatchObject({
			version: 4,
			legacyRevision: expect.any(String),
			legacyProjection: expect.any(String),
			value: { name: "Submitted" },
		});
		if (action === "direct success") {
			await act(async () => {
				await view.result.current.afterSubmission()?.();
			});
		} else {
			const digest = await creationIntentDigest([legacyLiveKey, submitted]);
			await act(async () => view.result.current.finishRecoveredLive(digest));
			expect(localStorage.getItem(legacyLiveKey)).toBeNull();
		}
		act(() => vi.advanceTimersByTime(500));
		expect(readWizardDraft(liveDraftKey, "live")).toBeNull();
		expect(localStorage.getItem(working)).toBe(saved);
		view.unmount();
		expect(mount().result.current.pending?.value.name).toBe(
			action === "newer working edit" ? "Edited" : "Working",
		);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("never claims an unaccepted original when undoing to a fresh Live working copy", async () => {
	const original = draftKey(["org", "user"], "live", "preset:moq");
	const saved = writeWizardDraft(
		original,
		"live",
		{ ...newLiveState("moq"), name: "Previous" },
		0,
	);
	function mount(resume?: LiveDraftRevision) {
		const livePreset = { resume };
		return renderHook(() =>
			useWizardDraft({
				kind: "live",
				context: "preset:moq",
				value: newLiveState("moq"),
				step: 0,
				onRestore: vi.fn(),
				livePreset,
			}),
		);
	}
	const before = mount();
	act(() => before.result.current.continueLive());
	const revision = await before.result.current.prepareLivePreset("new");
	if (!revision) throw new Error("Missing draft revision");
	before.unmount();
	const undo = mount(revision);
	expect(undo.result.current.available).toBe(false);
	await act(async () => {
		await undo.result.current.afterSubmission()?.();
	});
	expect(localStorage.getItem(original)).toBe(saved);
});

it("restricts preset receipt cleanup to the submitted version in the specified slot", async () => {
	vi.stubGlobal("crypto", webcrypto);
	const source = draftKey(["org", "user"], "live", "new");
	const target = draftKey(["org", "user"], "live", "preset:moq");
	const working = `${target}:working`;
	const sent = newLiveState("moq");
	const current = writeWizardDraft(source, "live", sent, 0);
	const sibling = writeWizardDraft(
		working,
		"live",
		{ ...sent, name: "Sibling" },
		0,
	);
	writeWizardDraft(target, "live", sent, 0);
	const submitted = renderHook(() =>
		useWizardDraft({
			kind: "live",
			context: "preset:moq",
			value: sent,
			step: 0,
			onRestore: vi.fn(),
		}),
	);
	const digest = await submitted.result.current.liveSubmissionDigest();
	if (!digest) throw new Error("missing digest");
	submitted.unmount();
	const view = renderHook(() =>
		useWizardDraft({
			kind: "live",
			context: "new",
			value: sent,
			step: 0,
			onRestore: vi.fn(),
		}),
	);
	await view.result.current.finishRecoveredLive(digest, "preset:moq");
	expect(localStorage.getItem(target)).toBeNull();
	expect(localStorage.getItem(working)).toBe(sibling);
	expect(localStorage.getItem(source)).toBe(current);
});
it.for([
	"first save",
	"same form",
	"edited form",
	"sibling tab",
	"sibling same form",
] as const)("defers a Live autosave while checking a recovery receipt (%s)", async (writer) => {
	vi.stubGlobal("crypto", webcrypto);
	const liveKey = draftKey(["org", "user"], "live", "new");
	const live = newLiveState(
		"scte35-ad-dvr",
		"live/00000000-0000-4000-8000-000000000111",
	);
	const hook = renderHook(
		({ step, name }) =>
			useWizardDraft({
				kind: "live",
				context: "new",
				value: { ...live, name },
				step,
				onRestore: vi.fn(),
			}),
		{ initialProps: { step: 4, name: "Submitted" } },
	);
	const request = vi.spyOn(navigator.locks, "request");
	try {
		hook.rerender({ step: 8, name: "Submitted" });
		if (writer !== "first save") act(() => vi.advanceTimersByTime(301));
		const before = localStorage.getItem(liveKey);
		expect(!!before).toBe(writer !== "first save");
		const digest = await hook.result.current.liveSubmissionDigest();
		if (!digest) throw new Error("missing receipt");
		// Revisiting Review queues a second save even without a form edit.
		hook.rerender({ step: 4, name: "Submitted" });
		hook.rerender({ step: 8, name: "Submitted" });
		const finish = hook.result.current.finishRecoveredLive;
		if (writer === "edited form") hook.rerender({ step: 8, name: "Edited" });
		let last: string | null = null;
		request.mockImplementationOnce(((scope: string, apply: () => void) => {
			expect(scope).toBe(legacyLiveKey);
			// A debounce which fires during recovery must leave the record
			// intact until receipt verification decides what to keep.
			vi.advanceTimersByTime(301);
			expect(localStorage.getItem(liveKey)).toBe(before);
			if (writer.startsWith("sibling"))
				writeWizardDraft(
					liveKey,
					"live",
					{ ...live, name: writer === "sibling tab" ? "Sibling" : "Submitted" },
					4,
				);
			last = localStorage.getItem(liveKey);
			apply();
			return Promise.resolve();
		}) as LockManager["request"]);
		await act(async () => finish(digest));
		if (writer.startsWith("sibling")) expect(last).not.toBe(before);
		const check = () => {
			if (writer === "edited form")
				expect(readWizardDraft(liveKey, "live")?.value.name).toBe("Edited");
			else
				expect(localStorage.getItem(liveKey)).toBe(
					writer.startsWith("sibling") ? last : null,
				);
		};
		check();
		act(() => vi.advanceTimersByTime(500));
		check();
	} finally {
		request.mockRestore();
		vi.unstubAllGlobals();
	}
});
it.each([
	"",
	":working",
])("keeps a sibling save in the Live slot '%s' during the first receipt check", async (suffix) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const liveKey = draftKey(["org", "user"], "live", "new");
		const live = newLiveState("scte35-ad-dvr", "live/submitted");
		const hook = renderHook(() =>
			useWizardDraft({
				kind: "live",
				context: "new",
				value: live,
				step: 8,
				onRestore: vi.fn(),
			}),
		);
		const digest = await hook.result.current.liveSubmissionDigest();
		if (!digest) throw new Error("missing receipt");
		const sibling = liveKey + suffix;
		const other = suffix ? liveKey : `${liveKey}:working`;
		writeWizardDraft(other, "live", live, 8);
		await act(async () => {
			const pending = hook.result.current.finishRecoveredLive(digest);
			// Same content in a different tab, written after recovery started.
			writeWizardDraft(sibling, "live", live, 4);
			await pending;
		});
		expect(readWizardDraft(sibling, "live")?.step).toBe(4);
		expect(localStorage.getItem(other)).toBeNull();
	} finally {
		vi.unstubAllGlobals();
	}
});
it.for([
	"editing",
	"step",
	"sibling",
	"edited before lookup",
	"legacy",
	"session refresh",
	"identity change",
	"session error",
	"sibling completed",
	"reverted",
] as const)("protects edits when Live recovery navigates before autosave (%s)", async (scenario) => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const liveKey = draftKey(["org", "user"], "live", "new");
		const live = newLiveState("scte35-ad-dvr", "live/submitted");
		const original = JSON.stringify({
			version: 1,
			kind: "live",
			step: 2,
			savedAt: Date.now(),
			value: { name: "Original", audios: [] },
		});
		if (scenario === "legacy") localStorage.setItem(liveKey, original);
		const hook = renderHook(
			({ step, name }) =>
				useWizardDraft({
					kind: "live",
					context: "new",
					value: { ...live, name },
					step,
					onRestore: vi.fn(),
				}),
			{ initialProps: { step: 4, name: "Initial" } },
		);
		if (scenario === "legacy") act(() => hook.result.current.restore(true));
		hook.rerender({ step: 8, name: "Submitted" });
		act(() => vi.advanceTimersByTime(301));
		const digest = await hook.result.current.liveSubmissionDigest();
		if (!digest) throw new Error("missing receipt");
		const edit = {
			step: 4,
			name: scenario === "step" ? "Submitted" : "Edited",
		};
		if (scenario === "edited before lookup" || scenario === "reverted")
			hook.rerender(edit);
		if (scenario === "reverted") act(() => vi.advanceTimersByTime(301));
		const finish = hook.result.current.finishRecoveredLive;
		if (scenario !== "edited before lookup") hook.rerender(edit);
		if (scenario === "session refresh") session.isFetching = true;
		if (scenario === "identity change")
			session.data.effectiveUserId = "someone-else";
		if (scenario === "session error") session.status = "error";
		hook.rerender(edit);
		if (scenario === "reverted") hook.rerender({ step: 8, name: "Submitted" });
		if (scenario === "sibling completed") {
			act(() => vi.advanceTimersByTime(301));
			expect(readWizardDraft(liveKey, "live")?.value.name).toBe("Edited");
			localStorage.removeItem(liveKey);
			hook.rerender({ ...edit, step: 8 });
		}
		await act(async () => {
			const pending = finish(digest);
			if (scenario === "sibling")
				writeWizardDraft(liveKey, "live", { ...live, name: "Sibling" }, 4);
			await pending;
		});
		if (scenario === "sibling completed") {
			// A slow navigation or a deleted channel keeps the editor mounted.
			expect(localStorage.getItem(liveKey)).toBeNull();
			act(() => vi.advanceTimersByTime(500));
			expect(localStorage.getItem(liveKey)).toBeNull();
			hook.rerender({ ...edit, step: 2 });
			act(() => vi.advanceTimersByTime(500));
			expect(localStorage.getItem(liveKey)).toBeNull();
			hook.rerender({ ...edit, name: "After recovery" });
			act(() => vi.advanceTimersByTime(500));
			expect(readWizardDraft(liveKey, "live")?.value.name).toBe(
				"After recovery",
			);
			hook.unmount();
			return;
		}
		hook.unmount();
		act(() => vi.advanceTimersByTime(500));
		const saved = readWizardDraft(liveKey, "live");
		if (scenario === "step") expect(saved).toBeNull();
		else if (scenario === "legacy") {
			expect(localStorage.getItem(liveKey)).toBe(original);
			expect(readWizardDraft(`${liveKey}:working`, "live")?.value.name).toBe(
				"Edited",
			);
		} else if (scenario === "identity change" || scenario === "session error") {
			expect(saved?.value.name).toBe("Submitted");
			expect(localStorage.length).toBe(1);
		} else
			expect(saved?.value.name).toBe(
				scenario === "sibling" ? "Sibling" : "Edited",
			);
	} finally {
		vi.unstubAllGlobals();
	}
});
it("rechecks a Live form reverted to the submitted value while waiting for the lock", async () => {
	vi.stubGlobal("crypto", webcrypto);
	const liveKey = draftKey(["org", "user"], "live", "new");
	const live = newLiveState("scte35-ad-dvr", "live/submitted");
	const hook = renderHook(
		(name: string) =>
			useWizardDraft({
				kind: "live",
				context: "new",
				value: { ...live, name },
				step: 8,
				onRestore: vi.fn(),
			}),
		{ initialProps: "Initial" },
	);
	hook.rerender("Submitted");
	const request = vi.spyOn(navigator.locks, "request");
	try {
		const digest = await hook.result.current.liveSubmissionDigest();
		if (!digest) throw new Error("missing receipt");
		hook.rerender("Edited");
		act(() => vi.advanceTimersByTime(301));
		const saved = localStorage.getItem(liveKey);
		expect(saved).toContain("Edited");
		const waiting = Promise.withResolvers<() => void>();
		request.mockImplementationOnce(
			((_scope: string, apply: () => void) =>
				new Promise<void>((resolve) =>
					waiting.resolve(() => {
						apply();
						resolve();
					}),
				)) as LockManager["request"],
		);
		const pending = hook.result.current.finishRecoveredLive(digest);
		const resume = await waiting.promise;
		hook.rerender("Submitted");
		// Its debounce is queued behind recovery, ahead of a second lock.
		const writes: (() => void)[] = [];
		request.mockImplementationOnce(((_scope: string, apply: () => void) => {
			writes.push(apply);
			return Promise.resolve();
		}) as LockManager["request"]);
		act(() => vi.advanceTimersByTime(301));
		expect(writes).toHaveLength(1);
		await act(async () => {
			resume();
			writes[0]?.();
			await pending;
		});
		act(() => vi.advanceTimersByTime(500));
		expect(localStorage.getItem(liveKey)).toBe(saved);
	} finally {
		request.mockRestore();
		vi.unstubAllGlobals();
	}
});
it("removes only the submitted Live draft after recovering a reserved channel", async () => {
	vi.stubGlobal("crypto", webcrypto);
	try {
		const liveKey = draftKey(["org", "user"], "live", "new");
		const live = newLiveState(
			"ott-1080p-abr",
			"live/00000000-0000-4000-8000-000000000111",
		);
		const hook = renderHook(() =>
			useWizardDraft({
				kind: "live",
				context: "new",
				value: live,
				step: 7,
				onRestore: vi.fn(),
			}),
		);
		const digest = await hook.result.current.liveSubmissionDigest();
		expect(digest).toMatch(/^[a-f0-9]{64}$/);
		if (!digest) throw new Error("not bound");
		writeWizardDraft(liveKey, "live", live, 7);
		writeWizardDraft(
			`${liveKey}:working`,
			"live",
			{ ...live, name: "a newer draft" },
			7,
		);
		await act(async () => hook.result.current.finishRecoveredLive(digest));
		expect(localStorage.getItem(liveKey)).toBeNull();
		expect(localStorage.getItem(`${liveKey}:working`)).toContain(
			"a newer draft",
		);
		writeWizardDraft(liveKey, "live", { ...live, name: "changed" }, 7);
		await act(async () => hook.result.current.finishRecoveredLive(digest));
		expect(localStorage.getItem(liveKey)).toContain("changed");
	} finally {
		vi.unstubAllGlobals();
	}
});
it("opens a copied VOD job when the browser denies access to local storage", () => {
	const storage = vi
		.spyOn(window, "localStorage", "get")
		.mockImplementation(() => {
			throw new DOMException("Local storage disabled", "SecurityError");
		});
	try {
		const hook = renderHook(() =>
			useWizardDraft({
				kind: "vod",
				context: "job:copied:abc",
				legacyCopiedJobId: "copied",
				value,
				step: 1,
				onRestore: vi.fn(),
			}),
		);
		expect(hook.result.current.available).toBe(false);
	} finally {
		storage.mockRestore();
	}
});
it("offers manual restoration without replacing a saved draft with fresh defaults", () => {
	writeWizardDraft(key, "vod", value, 4);
	const restore = vi.fn();
	const hook = renderHook(() =>
		useWizardDraft({
			kind: "vod",
			context: "new",
			value: DEFAULT_WIZARD_STATE,
			step: 0,
			onRestore: restore,
		}),
	);
	expect(hook.result.current.available).toBe(true);
	act(() => vi.advanceTimersByTime(2000));
	expect(readWizardDraft(key, "vod")?.value.name).toBe("current");
	expect(restore).not.toHaveBeenCalled();
	act(() => hook.result.current.restore());
	expect(restore).toHaveBeenCalledWith(
		expect.objectContaining({
			step: 4,
			value: expect.objectContaining({ name: "current" }),
		}),
	);
});
it("debounces edited fields, retains a failed submission and cancels pending saves on success", () => {
	const hook = renderHook(
		({ value }) =>
			useWizardDraft({
				kind: "vod",
				context: "new",
				value,
				step: 1,
				onRestore: vi.fn(),
			}),
		{ initialProps: { value: DEFAULT_WIZARD_STATE } },
	);
	act(() => hook.rerender({ value }));
	act(() => vi.advanceTimersByTime(299));
	expect(localStorage.getItem(key)).toBeNull();
	act(() => vi.advanceTimersByTime(1));
	expect(readWizardDraft(key, "vod")?.value.name).toBe("current");
	// A failed submit leaves the same draft; only the caller's success clears it.
	act(() => hook.rerender({ value: { ...value, name: "pending" } }));
	act(() => {
		void hook.result.current.afterSubmission()?.();
	});
	act(() => vi.advanceTimersByTime(1000));
	expect(localStorage.getItem(key)).toBeNull();
});
it.each([
	"error",
	"fetching",
	"cached",
	"view-as",
	"identity",
])("cannot restore or save after session becomes %s", (mode) => {
	writeWizardDraft(key, "vod", value, 2);
	const restore = vi.fn();
	const hook = renderHook(() =>
		useWizardDraft({
			kind: "vod",
			context: "new",
			value: DEFAULT_WIZARD_STATE,
			step: 0,
			onRestore: restore,
		}),
	);
	if (mode === "error") session.status = "error";
	if (mode === "fetching") session.isFetching = true;
	if (mode === "cached") session.isFetchedAfterMount = false;
	if (mode === "view-as") session.data.isImpersonating = true;
	if (mode === "identity") session.data.effectiveUserId = "another";
	act(() => hook.rerender());
	expect(hook.result.current.available).toBe(false);
	act(() => hook.result.current.restore());
	act(() => vi.advanceTimersByTime(1000));
	expect(restore).not.toHaveBeenCalled();
	expect(readWizardDraft(key, "vod")?.value.name).toBe("current");
	expect(
		localStorage.getItem(draftKey(["org", "another"], "vod", "new")),
	).toBeNull();
});
it("never offers revision A under a freshly applied revision B", () => {
	writeWizardDraft(
		draftKey(["org", "user"], "vod", "edit:a:A"),
		"vod",
		value,
		2,
	);
	const hook = renderHook(() =>
		useWizardDraft({
			kind: "vod",
			context: "edit:a:B",
			value: DEFAULT_WIZARD_STATE,
			step: 0,
			onRestore: vi.fn(),
		}),
	);
	expect(hook.result.current.available).toBe(false);
});
it("clears its bound draft when success occurs during session refresh, without recreating it", () => {
	const hook = renderHook(
		({ value }) =>
			useWizardDraft({
				kind: "vod",
				context: "new",
				value,
				step: 0,
				onRestore: vi.fn(),
			}),
		{ initialProps: { value: DEFAULT_WIZARD_STATE } },
	);
	act(() => hook.rerender({ value }));
	act(() => vi.advanceTimersByTime(300));
	expect(localStorage.getItem(key)).not.toBeNull();
	act(() => hook.rerender({ value: { ...value, name: "pending" } }));
	session.isFetching = true;
	act(() => hook.rerender({ value }));
	act(() => {
		void hook.result.current.afterSubmission()?.();
	});
	hook.unmount();
	act(() => vi.advanceTimersByTime(1000));
	expect(localStorage.getItem(key)).toBeNull();
});
it("does not touch storage while a query import or source is pending", () => {
	writeWizardDraft(key, "vod", value, 2);
	const get = vi.spyOn(Storage.prototype, "getItem");
	const hook = renderHook(() =>
		useWizardDraft({
			kind: "vod",
			context: null,
			value,
			step: 0,
			onRestore: vi.fn(),
		}),
	);
	expect(hook.result.current.available).toBe(false);
	act(() => vi.advanceTimersByTime(1000));
	expect(get).not.toHaveBeenCalled();
	get.mockRestore();
});

it.each([
	"vod",
	"live",
] as const)("preserves original %s settings after metadata restore and reload while the new form autosaves", (kind) => {
	const key = draftKey(["org", "user"], kind, "new");
	const original = {
		name: "Old title",
		audios: [{ bitrate: 64000 }],
		output: { basePath: "edited-folder/" },
	};
	const raw = JSON.stringify({
		kind,
		version: kind === "vod" ? 1 : 2,
		step: 2,
		savedAt: Date.now(),
		value: original,
	});
	localStorage.setItem(key, raw);
	const restore = vi.fn();
	const mount = () =>
		renderHook(
			({ form }) =>
				useWizardDraft({
					kind,
					context: "new",
					value: form,
					step: 1,
					onRestore: restore,
				}),
			{ initialProps: { form: value } },
		);
	const first = mount();
	act(() => first.result.current.restore(true));
	expect(first.result.current.retained?.value.output).toEqual(original.output);
	act(() => first.rerender({ form: { ...value, name: "After restore" } }));
	act(() => vi.advanceTimersByTime(301));
	expect(localStorage.getItem(key)).toBe(raw);
	first.unmount();
	const second = mount();
	expect(second.result.current.pending?.value.name).toBe("After restore");
	expect(second.result.current.retained?.value.output).toEqual(original.output);
	act(() => second.result.current.discard());
	act(() => vi.advanceTimersByTime(400));
	expect(localStorage.getItem(`${key}:working`)).toBeNull();
	expect(readWizardDraft(key, kind)?.value.output).toEqual(original.output);
	session.data.effectiveUserId = "someone-else";
	act(() => second.rerender({ form: value }));
	expect(second.result.current.retained).toBeNull();
});

it("autosaves edits entered while a previous draft offer is pending if the operator discards the offer", () => {
	writeWizardDraft(key, "vod", { ...value, name: "previous" }, 2);
	const hook = renderHook(
		({ form }) =>
			useWizardDraft({
				kind: "vod",
				value: form,
				context: "new",
				step: 1,
				onRestore: vi.fn(),
			}),
		{ initialProps: { form: value } },
	);
	const newer = { ...value, name: "typed before discard" };
	act(() => hook.rerender({ form: newer }));
	act(() => hook.result.current.discard());
	act(() => vi.advanceTimersByTime(301));
	expect(readWizardDraft(key, "vod")?.value.name).toBe(newer.name);
});

function openLegacyDraftTabs(kind: "vod" | "live" = "vod") {
	const scopeKey = draftKey(["org", "user"], kind, "new");
	const original =
		kind === "vod"
			? { name: "Old title", output: { basePath: "edited/" } }
			: { name: "Old Live channel", audios: [] };
	localStorage.setItem(
		scopeKey,
		JSON.stringify({
			version: 1,
			kind,
			step: 2,
			savedAt: Date.now(),
			value: original,
		}),
	);
	const mount = () =>
		renderHook(
			({ form }) =>
				useWizardDraft({
					kind,
					value: form,
					context: "new",
					step: 1,
					onRestore: vi.fn(),
				}),
			{ initialProps: { form: value } },
		);
	return { older: mount(), newer: mount(), reopen: mount };
}

it("resumes the last saved work across two tabs and keeps it when the older tab submits", () => {
	const { older, newer, reopen: mount } = openLegacyDraftTabs();
	act(() => older.result.current.restore(true));
	act(() =>
		older.rerender({ form: { ...value, name: "Older recovered job" } }),
	);
	act(() => vi.advanceTimersByTime(301));
	act(() => newer.result.current.discard());
	act(() => newer.rerender({ form: { ...value, name: "Newer job" } }));
	act(() => vi.advanceTimersByTime(301));
	const reopened = mount();
	expect(reopened.result.current.pending?.value.name).toBe("Newer job");
	act(() => {
		void older.result.current.afterSubmission()?.();
	});
	const afterSubmit = mount();
	expect(afterSubmit.result.current.pending?.value.name).toBe("Newer job");
});

it("keeps a newer saved edit when another tab accepts a stale metadata offer", () => {
	const { older, newer, reopen } = openLegacyDraftTabs();
	act(() => newer.result.current.discard());
	act(() =>
		newer.rerender({ form: { ...value, name: "New bitrate settings" } }),
	);
	act(() => vi.advanceTimersByTime(301));
	act(() => older.result.current.restore(true));
	act(() => vi.advanceTimersByTime(301));
	expect(reopen().result.current.pending?.value.name).toBe(
		"New bitrate settings",
	);
	expect(older.result.current.pending?.value.name).toBe("New bitrate settings");
});

it("clears the submitted working draft when a second tab already discarded the original", () => {
	const { older, newer, reopen } = openLegacyDraftTabs();
	act(() => newer.result.current.discard());
	act(() => older.result.current.restore(true));
	act(() => older.rerender({ form: { ...value, name: "Completed form" } }));
	act(() => vi.advanceTimersByTime(301));
	expect(readWizardDraft(`${key}:working`, "vod")?.value.name).toBe(
		"Completed form",
	);
	act(() => {
		void older.result.current.afterSubmission()?.();
	});
	expect(reopen().result.current.available).toBe(false);
});

it("keeps another tab's offered form when the operator submits without restoring it", () => {
	const { older, newer, reopen } = openLegacyDraftTabs();
	act(() => newer.result.current.discard());
	act(() =>
		newer.rerender({ form: { ...value, name: "Other operator window" } }),
	);
	act(() => vi.advanceTimersByTime(301));
	act(() => older.result.current.restore(true));
	expect(older.result.current.pending?.value.name).toBe(
		"Other operator window",
	);
	act(() => {
		void older.result.current.afterSubmission()?.();
	});
	expect(reopen().result.current.pending?.value.name).toBe(
		"Other operator window",
	);
});

it("saves the first edit after another tab discards the active form's previous save", () => {
	writeWizardDraft(key, "vod", value, 1);
	const mount = () =>
		renderHook(
			({ form }) =>
				useWizardDraft({
					kind: "vod",
					context: "new",
					value: form,
					step: 1,
					onRestore: vi.fn(),
				}),
			{ initialProps: { form: value } },
		);
	const active = mount();
	act(() => active.result.current.restore());
	const discarding = mount();
	act(() => discarding.result.current.discard());
	expect(readWizardDraft(key, "vod")).toBeNull();
	act(() =>
		active.rerender({ form: { ...value, name: "First edit after discard" } }),
	);
	act(() => vi.advanceTimersByTime(301));
	expect(readWizardDraft(key, "vod")?.value.name).toBe(
		"First edit after discard",
	);
});

it("serializes a submitted removal and the sibling tab's delayed edit under the original scope key", () => {
	const { older, newer } = openLegacyDraftTabs();
	act(() => older.result.current.restore(true));
	act(() => vi.advanceTimersByTime(301));
	act(() => newer.result.current.discard());
	const waiting: (() => void)[] = [];
	const request = vi.spyOn(navigator.locks, "request").mockImplementation(((
		scope: string,
		callback: () => void,
	) => {
		expect(scope).toBe(key);
		waiting.push(callback);
		return Promise.resolve();
	}) as LockManager["request"]);
	try {
		act(() => {
			void older.result.current.afterSubmission()?.();
		});
		act(() => newer.rerender({ form: { ...value, name: "Sibling edit" } }));
		act(() => vi.advanceTimersByTime(301));
		expect(waiting).toHaveLength(2);
		expect(readWizardDraft(`${key}:working`, "vod")).not.toBeNull();
		act(() => waiting[0]?.());
		expect(readWizardDraft(`${key}:working`, "vod")).toBeNull();
		act(() => waiting[1]?.());
		expect(readWizardDraft(`${key}:working`, "vod")?.value.name).toBe(
			"Sibling edit",
		);
	} finally {
		request.mockRestore();
	}
});

it("ties a successful request to the accepted snapshots at submission time", () => {
	const { older, newer, reopen } = openLegacyDraftTabs();
	const complete = older.result.current.afterSubmission();
	act(() => newer.result.current.discard());
	act(() =>
		newer.rerender({ form: { ...value, name: "Edited during submission" } }),
	);
	act(() => vi.advanceTimersByTime(301));
	act(() => older.result.current.restore(true));
	act(() => older.result.current.restore());
	act(() => {
		void complete?.();
	});
	expect(reopen().result.current.pending?.value.name).toBe(
		"Edited during submission",
	);
});

it("clears the submitted form when its pending autosave finishes during the request", () => {
	const hook = renderHook(
		({ form }) =>
			useWizardDraft({
				kind: "vod",
				context: "new",
				value: form,
				step: 1,
				onRestore: vi.fn(),
			}),
		{ initialProps: { form: value } },
	);
	act(() => hook.rerender({ form: { ...value, name: "Just submitted" } }));
	const complete = hook.result.current.afterSubmission();
	act(() => vi.advanceTimersByTime(301));
	expect(readWizardDraft(key, "vod")?.value.name).toBe("Just submitted");
	act(() => {
		void complete?.();
	});
	expect(readWizardDraft(key, "vod")).toBeNull();
});

it("ignores a queued discard from an offer replaced by an earlier queued restore", () => {
	writeWizardDraft(key, "vod", value, 0);
	const mount = () =>
		renderHook(
			({ form }) =>
				useWizardDraft({
					kind: "vod",
					context: "new",
					value: form,
					step: 0,
					onRestore: vi.fn(),
				}),
			{ initialProps: { form: value } },
		);
	const a = mount(),
		b = mount();
	act(() => b.result.current.restore());
	act(() => b.rerender({ form: { ...value, name: "Saved elsewhere" } }));
	act(() => vi.advanceTimersByTime(301));
	const waiting: (() => void)[] = [];
	const request = vi.spyOn(navigator.locks, "request").mockImplementation(((
		_slot: string,
		callback: () => void,
	) => {
		waiting.push(callback);
		return Promise.resolve();
	}) as LockManager["request"]);
	try {
		act(() => a.result.current.restore());
		act(() => a.result.current.discard());
		expect(waiting).toHaveLength(2);
		act(() => waiting[0]?.());
		act(() => waiting[1]?.());
		expect(readWizardDraft(key, "vod")?.value.name).toBe("Saved elsewhere");
		expect(a.result.current.pending?.value.name).toBe("Saved elsewhere");
	} finally {
		request.mockRestore();
	}
});

it.each([
	"vod",
	"live",
] as const)("removes the accepted %s original on success after a sibling discarded the working copy", (kind) => {
	const scopeKey = draftKey(["org", "user"], kind, "new");
	const { older, reopen } = openLegacyDraftTabs(kind);
	act(() => older.result.current.restore(true));
	act(() => vi.advanceTimersByTime(301));
	const sibling = reopen();
	expect(readWizardDraft(`${scopeKey}:working`, kind)).not.toBeNull();
	act(() => sibling.result.current.discard());
	expect(readWizardDraft(`${scopeKey}:working`, kind)).toBeNull();
	expect(readWizardDraft(scopeKey, kind)).not.toBeNull();
	act(() => {
		void older.result.current.afterSubmission()?.();
	});
	expect(reopen().result.current.available).toBe(false);
});

it("persists edits queued after submission before navigating away on success", () => {
	writeWizardDraft(key, "vod", value, 1);
	const hook = renderHook(
		({ form }) =>
			useWizardDraft({
				kind: "vod",
				context: "new",
				value: form,
				step: 1,
				onRestore: vi.fn(),
			}),
		{ initialProps: { form: value } },
	);
	act(() => hook.result.current.restore());
	const finish = hook.result.current.afterSubmission();
	const waiting: (() => void)[] = [];
	const request = vi.spyOn(navigator.locks, "request").mockImplementation(((
		_slot: string,
		callback: () => void,
	) => {
		waiting.push(callback);
		return Promise.resolve();
	}) as LockManager["request"]);
	try {
		act(() =>
			hook.rerender({ form: { ...value, name: "Edited after click" } }),
		);
		act(() => vi.advanceTimersByTime(301));
		act(() => {
			void finish?.();
		});
		hook.unmount();
		expect(waiting).toHaveLength(2);
		for (const callback of waiting) act(callback);
		expect(readWizardDraft(key, "vod")?.value.name).toBe("Edited after click");
	} finally {
		request.mockRestore();
	}
});

it("keeps later edits when a successful request finishes during the same user's refresh", () => {
	writeWizardDraft(key, "vod", value, 1);
	const hook = renderHook(
		({ form }) =>
			useWizardDraft({
				kind: "vod",
				context: "new",
				value: form,
				step: 1,
				onRestore: vi.fn(),
			}),
		{ initialProps: { form: value } },
	);
	act(() => hook.result.current.restore());
	const finish = hook.result.current.afterSubmission();
	act(() => hook.rerender({ form: { ...value, name: "Later edit" } }));
	session.isFetching = true;
	act(() => hook.rerender({ form: { ...value, name: "Later edit" } }));
	act(() => {
		void finish?.();
	});
	expect(readWizardDraft(key, "vod")?.value.name).toBe("Later edit");
});

it("does not recreate an autosaved revision already submitted in a sibling tab", () => {
	const mount = (initial: typeof value) =>
		renderHook(
			({ form }) =>
				useWizardDraft({
					kind: "vod",
					context: "new",
					value: form,
					step: 1,
					onRestore: vi.fn(),
				}),
			{ initialProps: { form: initial } },
		);
	writeWizardDraft(key, "vod", value, 1);
	const earlier = mount(value);
	act(() => earlier.result.current.restore());
	const earlierFinish = earlier.result.current.afterSubmission();
	const newer = { ...value, name: "Later draft already submitted" };
	act(() => earlier.rerender({ form: newer }));
	act(() => vi.advanceTimersByTime(301));
	const sibling = mount(newer);
	act(() => sibling.result.current.restore());
	act(() => {
		void sibling.result.current.afterSubmission()?.();
	});
	expect(readWizardDraft(key, "vod")).toBeNull();
	act(() => {
		void earlierFinish?.();
	});
	expect(readWizardDraft(key, "vod")).toBeNull();
});
