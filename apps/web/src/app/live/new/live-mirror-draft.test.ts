import { compileLiveChannel, liveChannelPlanSchema } from "@bitovp/core";
import { beforeEach, expect, it } from "vitest";
import {
	discardWizardDraft,
	draftKey,
	projectWizardDraft,
	readWizardDraft,
	restoreLiveWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import { liveMirrorEntries } from "./live-output-model";
import { evaluateLiveWizardState } from "./live-plan-preview";

const key = draftKey(["org", "user"], "live", "new");
function initial(): LiveWizardState {
	const s = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	s.name = "Mirror test";
	s.start.streamKey = "secretstreamkey";
	s.output = {
		...s.output,
		credentialId: "00000000-0000-4000-8000-000000000001",
		bucket: "media",
		basePath: "live/test",
		publicRead: true,
	};
	s.mirror = { ...s.output, bucket: "first" };
	s.additionalMirrors = ["b", "c", "d"].map((key) => ({
		key,
		output: {
			...s.output,
			bucket: `mirror-${key}`,
			privateS3Mirror: key === "c",
		},
	}));
	return s;
}
function roundtrip(state: LiveWizardState, base = initial()) {
	const saved = writeWizardDraft(
		key,
		"live",
		projectWizardDraft("live", state),
		8,
	);
	expect(saved).toBeDefined();
	expect(saved).not.toContain("secretstreamkey");
	const draft = readWizardDraft(key, "live");
	if (!draft) throw new Error("Draft was not readable");
	return restoreLiveWizardDraft(base, draft);
}
function grants(state: LiveWizardState) {
	return compileLiveChannel(
		liveChannelPlanSchema.parse(buildLiveChannelPlan(state)),
	)
		.filter((op) => op.refs.outputId)
		.map(({ step, refs, payload }) => ({
			step,
			copies: Object.fromEntries(
				(Array.isArray(refs.mirrorOutputIds) ? refs.mirrorOutputIds : []).map(
					(id, i) => [
						id,
						Array.isArray(payload.mirrorOutputAcls)
							? payload.mirrorOutputAcls[i]
							: payload.acl,
					],
				),
			),
		}));
}
beforeEach(() => localStorage.clear());
it("keeps access by key through first and middle deletion, reorder, and repeated autosave", () => {
	const state = initial();
	state.mirror = undefined;
	state.additionalMirrors = state.additionalMirrors?.filter(
		(x) => x.key !== "b",
	);
	const original = grants(state);
	const restored = roundtrip(roundtrip(state));
	expect(liveMirrorEntries(restored).map((m) => m.key)).toEqual(["c", "d"]);
	expect(grants(restored)).toEqual(original);
	expect(original.length).toBeGreaterThan(1);
	for (const { copies } of grants(restored))
		expect(copies).toEqual({
			"output:d": "PUBLIC_READ",
			"output:c": "PRIVATE",
		});
	restored.output.publicRead = false;
	for (const { copies } of grants(roundtrip(restored)))
		expect(copies).toEqual({ "output:d": "PRIVATE", "output:c": "PRIVATE" });
	expect(key).not.toBe('bitovp.wizard-draft:["org","user","live","new"]');
	expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({
		version: 4,
	});
});
it("persists the implicit key and restores only a matching base row's unprojected state", () => {
	const state = initial();
	state.mirror = { ...state.output, bucket: "first", privateS3Mirror: true };
	const base = initial();
	for (const { key, output } of liveMirrorEntries(base))
		Object.assign(output, { unpersisted: key });
	state.additionalMirrors?.reverse();
	const restored = roundtrip(state, base);
	expect(restored.mirrorKey).toBe("mirror-1");
	expect(restored.mirror?.privateS3Mirror).toBe(true);
	for (const { key, output } of liveMirrorEntries(restored))
		expect(output).toHaveProperty("unpersisted", key);
	expect(localStorage.getItem(key)).not.toContain("unpersisted");
});
it.each([
	"bucket",
	"credentialId",
	"basePath",
	"kind",
] as const)("never grafts a prior private row's settings after changing %s", (field) => {
	const base = initial();
	const state = initial();
	const row = liveMirrorEntries(state).find((m) => m.key === "c");
	const prior = liveMirrorEntries(base).find((m) => m.key === "c");
	if (!row || !prior) throw new Error("C missing");
	Object.assign(prior.output, { unpersisted: "secret" });
	Object.assign(row.output, {
		[field]:
			field === "kind"
				? "GENERIC_S3"
				: field === "credentialId"
					? "00000000-0000-4000-8000-000000000002"
					: "different",
	});
	const restored = roundtrip(state, base);
	const c = liveMirrorEntries(restored).find((m) => m.key === "c");
	expect(c?.output).not.toHaveProperty("unpersisted");
	if (field === "kind") expect(c?.output.privateS3Mirror).toBeUndefined();
	expect(evaluateLiveWizardState(restored)).toMatchObject({
		ok: false,
		zodMessage: expect.stringContaining("c"),
	});
});
it("never resurrects a discarded mirror from the old slot after the first v4 save", () => {
	const old = key.replace("wizard-draft:v4:", "wizard-draft:");
	const legacy = JSON.stringify({
		version: 2,
		kind: "live",
		savedAt: Date.now(),
		step: 1,
		value: { mirror: initial().mirror },
	});
	localStorage.setItem(old, legacy);
	expect(readWizardDraft(key, "live")).not.toBeNull();
	const next = initial();
	delete next.mirror;
	expect(writeWizardDraft(key, "live", next, 1)).toBeTruthy();
	discardWizardDraft(key);
	expect(localStorage.getItem(old)).toBe(legacy);
	expect(readWizardDraft(key, "live")).toBeNull();
	expect(writeWizardDraft(key, "live", next, 1)).toBeTruthy();
	expect(readWizardDraft(key, "live")).not.toBeNull();
});
it("records the original Live revision even if a legacy editor writes during projection", () => {
	const old = key.replace("wizard-draft:v4:", "wizard-draft:");
	const draft = { version: 2, kind: "live", step: 1, savedAt: Date.now() };
	const before = JSON.stringify({ ...draft, value: { name: "Original" } });
	const after = JSON.stringify({ ...draft, value: { name: "Other editor" } });
	localStorage.setItem(old, before);
	const state = {
		...initial(),
		get name() {
			localStorage.setItem(old, after);
			return "Edited";
		},
	};
	expect(writeWizardDraft(key, "live", state, 2)).toBeTruthy();
	discardWizardDraft(key);
	expect(readWizardDraft(key, "live")?.value.name).toBe("Other editor");
});

it("retiring a v4 draft preserves an independent legacy edit made after migration", () => {
	const old = key.replace("wizard-draft:v4:", "wizard-draft:");
	const savedAt = Date.now();
	const draft = {
		version: 2,
		kind: "live",
		savedAt,
		step: 1,
		value: { name: "before" },
	};
	localStorage.setItem(old, JSON.stringify(draft));
	expect(readWizardDraft(key, "live")?.value.name).toBe("before");
	expect(writeWizardDraft(key, "live", initial(), 1)).toBeTruthy();
	// Another tab still running the old client saves in the same millisecond.
	localStorage.setItem(
		old,
		JSON.stringify({ ...draft, value: { name: "separate" } }),
	);
	expect(writeWizardDraft(key, "live", initial(), 2)).toBeTruthy();
	discardWizardDraft(key);
	expect(readWizardDraft(key, "live")?.value.name).toBe("separate");
});

it.each([
	1, 2, 3,
])("does not upgrade unknown v%s intent to inheritance during autosaves", (version) => {
	const state = initial();
	localStorage.setItem(
		key,
		JSON.stringify({
			version,
			kind: "live",
			savedAt: Date.now(),
			step: 1,
			value: {
				mirror: state.mirror,
				additionalMirrors: state.additionalMirrors,
			},
		}),
	);
	const legacy = readWizardDraft(key, "live");
	if (!legacy) throw new Error("Legacy missing");
	let restored = restoreLiveWizardDraft(state, legacy);
	for (let i = 0; i < 3; i++) {
		restored = roundtrip(restored);
		expect(evaluateLiveWizardState(restored)).toMatchObject({
			ok: false,
			zodMessage: expect.stringContaining("mirror-1"),
		});
	}
});
it.each([
	"duplicate",
	"unknown",
	"corrupt",
	"absent",
])("blocks the entire %s mirror snapshot", (damage) => {
	roundtrip(initial());
	const record = JSON.parse(localStorage.getItem(key) ?? "{}");
	const set = record.value.mirrorSet;
	if (damage === "duplicate") set.rows[1].key = set.rows[0].key;
	if (damage === "unknown") set.order[0] = "missing";
	if (damage === "corrupt") delete set.rows[1].intent;
	if (damage === "absent") delete record.value.mirrorSet;
	localStorage.setItem(key, JSON.stringify(record));
	const draft = readWizardDraft(key, "live");
	if (!draft) throw new Error("Missing warning");
	const restored = roundtrip(restoreLiveWizardDraft(initial(), draft));
	expect(liveMirrorEntries(restored)).toHaveLength(0);
	expect(evaluateLiveWizardState(restored)).toMatchObject({
		ok: false,
		zodMessage: expect.stringContaining("liveMirror.invalidDraft"),
	});
});

it("binds a reviewed replacement to its destination and intent across saves", () => {
	const s = initial();
	if (!s.mirror) throw new Error("missing first row");
	Object.assign(s.mirror, {
		bucket: "replacement",
		mirrorReview: "confirmed",
		privateS3Mirror: true,
	});
	expect(roundtrip(s).mirror?.privateS3Mirror).toBe(true);
	const record = JSON.parse(localStorage.getItem(key) ?? "{}");
	record.value.mirrorSet.rows[0].output.bucket = "another-replacement";
	localStorage.setItem(key, JSON.stringify(record));
	const draft = readWizardDraft(key, "live");
	if (!draft) throw new Error("missing draft");
	expect(restoreLiveWizardDraft(initial(), draft).mirror?.mirrorReview).toBe(
		"required",
	);
});
it("drops S3-only parameters on an MSL replacement and requires a review", () => {
	const s = initial();
	if (!s.mirror) throw new Error("missing first row");
	Object.assign(s.mirror, {
		kind: "AKAMAI_MSL",
		privateS3Mirror: true,
		explicitPrivateAcl: true,
	});
	const replacement = roundtrip(s);
	expect(replacement.mirror?.privateS3Mirror).toBeUndefined();
	expect(replacement.mirror?.explicitPrivateAcl).toBeUndefined();
	expect(replacement.mirror?.mirrorReview).toBe("required");
});
it("avoids reviving deleted mirrors when legacy rendition recovery is ambiguous", () => {
	const s = initial();
	const first = s.audios[0];
	if (!first) throw new Error("missing audio");
	s.audios = [
		{
			...first,
			codec: "HE_AAC_V2",
			signaling: "EXPLICIT_PS",
			extras: { key: "old" },
		},
	];
	const value = projectWizardDraft("live", {
		...s,
		mirror: undefined,
		additionalMirrors: undefined,
		audios: [{ ...first, extras: { key: "new" } }],
	});
	const restored = restoreLiveWizardDraft(s, {
		step: 1,
		legacyRenditions: true,
		value,
	});
	expect(liveMirrorEntries(restored)).toHaveLength(0);
	expect(restored.invalidMirrorDraft).toBe(true);
});
