import {
	compileLiveRunStepLog,
	liveChannelPlanSchema,
	validateLiveChannel,
} from "@bitovp/core";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import {
	readWizardDraft,
	restoreLiveWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { buildLiveChannelPlan } from "./build-live-plan";
import {
	generatedParent,
	markParentUsed,
	outsideArchivePaths,
	parentAlreadyUsed,
	validEvaluationStorage,
	withEvaluationFolder,
	withEvaluationStorage,
} from "./evaluation-output";
import { EVALUATION_PRESETS, STORAGE_LIVE_PRESETS } from "./evaluation-presets";
import { syncArchivePath } from "./live-output-model";
import { tryImportLiveChannelIntoWizard } from "./live-plan-to-wizard";
import { LIVE_PRESETS, newLiveState, PRESET_PROVIDER } from "./live-presets";
import { useLiveStoragePicker } from "./use-live-storage-picker";

const accountId = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const credentials = [{ id, provider: "AWS_S3" }];
const parent = "live/00000000-0000-4000-8000-000000000003";
function initial() {
	const state = newLiveState("live-archive-mp4", parent);
	state.accountId = accountId;
	state.output.credentialId = id;
	state.output.bucket = "events";
	if (!state.archive) throw new Error("Missing recording");
	return { ...state, archive: state.archive };
}
beforeEach(() => localStorage.clear());

it("assigns each preset to a single delivery policy", () => {
	const classification = [
		...Object.keys(PRESET_PROVIDER),
		...STORAGE_LIVE_PRESETS,
	];
	expect(classification.sort()).toEqual([...LIVE_PRESETS].sort());
});
it.each(
	EVALUATION_PRESETS,
)("keeps %s input and output independent of other channels", (preset) => {
	const state = newLiveState(preset, parent);
	const copy = structuredClone(state);
	expect(state.encoderVersion).toBe("STABLE");
	expect(state.cloudRegion).toBe("AUTO");
	state.output.credentialId = id;
	state.start.streamKey = "sample";
	state.srt.backups.length = 0;
	state.redundantRtmp.staticIngestPoints.length = 0;
	state.videos.pop();
	expect(newLiveState(preset, parent)).toEqual(copy);
});

it("checks all three storage destinations against the current provider list", () => {
	const state = initial();
	state.mirror = { ...state.output, credentialId: "mirror" };
	state.archive.output = { ...state.output, credentialId: "archive" };
	state.archive.muxing.destination.outputKey = "archive";
	const all = [
		...credentials,
		{ id: "mirror", provider: "AWS_S3" },
		{ id: "archive", provider: "AWS_S3" },
	];
	expect(validEvaluationStorage(state, all)).toBe(true);
	for (const target of all) {
		expect(
			validEvaluationStorage(
				state,
				all.filter((c) => c !== target),
			),
		).toBe(false);
		expect(
			validEvaluationStorage(
				state,
				all.map((c) => (c === target ? { ...c, provider: "SFTP" } : c)),
			),
		).toBe(false);
	}
});
it("keeps bucket roots distinct from explicitly clearing the parent and caches only used UUID parents", () => {
	const s = initial();
	expect(generatedParent(s)).toBe(parent);
	expect(parentAlreadyUsed(parent)).toBe(false);
	markParentUsed(parent);
	expect(parentAlreadyUsed(parent)).toBe(true);
	const selected = withEvaluationStorage(s, credentials, id, {
		bucket: "events2",
		path: "/",
	});
	expect(selected.output.basePath).toBe(s.output.basePath);
	expect(selected.archive?.muxing.destination.path).toBe(
		s.archive.muxing.destination.path,
	);
	const root = withEvaluationFolder(selected, "");
	expect(generatedParent(root)).toBeUndefined();
	expect(root.output.basePath).toBe(s.name);
	expect(root.archive?.muxing.destination.path).toBe(
		"live-archive-mp4/archive",
	);
});
it.each([
	"auto",
	"manual",
	undefined,
] as const)("round-trips path mode %s without injecting ACL or audio", (mode) => {
	const s = initial();
	s.archive.pathMode = mode;
	s.archive.muxing.destination.path = "custom";
	delete s.archive.muxing.additionalStreamKeys;
	writeWizardDraft("recording", "live", s, 3);
	const draft = readWizardDraft("recording", "live");
	if (!draft) throw new Error("Draft missing");
	const restored = restoreLiveWizardDraft(
		newLiveState("live-archive-mp4", "live/another"),
		draft,
	);
	expect(restored.archive?.pathMode).toBe(mode);
	expect(restored.output.basePath).toBe(s.output.basePath);
	expect(restored.archive?.muxing.destination).toEqual({
		outputKey: "origin",
		path: mode === "auto" ? `${s.output.basePath}/archive` : "custom",
	});
	expect(restored.archive?.muxing.additionalStreamKeys).toBeUndefined();
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(restored));
	expect(validateLiveChannel(plan).filter((i) => i.level === "error")).toEqual(
		[],
	);
	expect(JSON.stringify(plan)).not.toContain("pathMode");
	const copy = tryImportLiveChannelIntoWizard(plan);
	if (!copy.ok) throw new Error(copy.reasonKey);
	expect(copy.state.archive?.pathMode).toBeUndefined();
	expect(liveChannelPlanSchema.parse(buildLiveChannelPlan(copy.state))).toEqual(
		plan,
	);
});
it("keeps recording disabled after restoring a draft", () => {
	const s = newLiveState("live-archive-mp4", parent);
	delete s.archive;
	writeWizardDraft("disabled", "live", s, 3);
	const draft = readWizardDraft("disabled", "live");
	if (!draft) throw new Error("Draft missing");
	expect(restoreLiveWizardDraft(initial(), draft).archive).toBeUndefined();
});
it("keeps the recording beside the media on repeat and checks outside paths at folder boundaries", () => {
	const s = initial();
	s.output.basePath = "live/a";
	const compile = () => liveChannelPlanSchema.parse(buildLiveChannelPlan(s));
	const run = { seq: 2, runId: "21abcd12-1234-4567-8000-123456789012" };
	const path = compileLiveRunStepLog(compile(), run).entries.find(
		(e) => e.kind === "CREATE_MUXING_MP4",
	)?.payload.outputPath;
	expect(path).toBe("live/a/runs/2-21abcd12/archive");
	s.archive.pathMode = "manual";
	s.archive.muxing.destination.path = "live/a2";
	expect(outsideArchivePaths(s, compile())).toEqual({
		first: "live/a2/archive.mp4",
		next: "live/runs/2-21abcd12/a2/archive.mp4",
	});
	s.archive.muxing.destination.path = "live/a/alternate";
	expect(outsideArchivePaths(s, compile())).toBeUndefined();
	s.archive.pathMode = "auto";
	s.archive.muxing.destination.outputKey = "mirror";
	expect(syncArchivePath(s)).toBe(s);
	s.archive.muxing.destination.outputKey = "origin";
	s.archive.output = { ...s.output };
	expect(syncArchivePath(s)).toBe(s);
});

it.each([
	"PRIVATE",
	"PUBLIC_READ",
] as const)("round-trips explicit recording access %s independently of the output", (acl) => {
	const s = initial();
	s.archive.muxing.destination.acl = acl;
	writeWizardDraft("recording", "live", s, 3);
	const draft = readWizardDraft("recording", "live");
	if (!draft) throw new Error("Draft missing");
	const restored = restoreLiveWizardDraft(
		newLiveState("live-archive-mp4"),
		draft,
	);
	expect(restored.archive?.muxing.destination.acl).toBe(acl);
	expect(restored.output.publicRead).toBe(false);
});
it("keeps archive relative with an empty base", () => {
	const state = initial();
	state.output.basePath = "";
	expect(syncArchivePath(state).archive.muxing.destination.path).toBe(
		"archive",
	);
});
it("rejects old independent archive and mirror picks after reopening or refreshing credentials", () => {
	const s = initial();
	const selection = { credentialId: id, bucket: "new", path: "picked/" };
	const { result, rerender } = renderHook(
		({ list }) => useLiveStoragePicker(s.output, list),
		{ initialProps: { list: credentials } },
	);
	expect(result.current.select(id)?.bucket).toBe("events");
	expect(result.current.select("")?.bucket).toBe("");
	act(() => result.current.show());
	const expired = result.current;
	act(() => {
		expired.close();
	});
	act(() => result.current.show());
	expect(expired.accept(selection)).toBeUndefined();
	expect(result.current.open).toBe(true);
	const stale = result.current;
	rerender({ list: [] });
	expect(stale.accept(selection)).toBeUndefined();
	act(() => {
		expect(result.current.accept(selection)).toBeUndefined();
	});
	rerender({ list: credentials });
	act(() => result.current.show());
	act(() => {
		expect(result.current.accept(selection)?.bucket).toBe("new");
	});
});

it("keeps the exact ACL bytes of older drafts and round-trips the new private defaults", () => {
	for (const legacy of [false, true]) {
		const state = initial();
		if (legacy) {
			delete state.output.privateOnS3;
			delete state.archive.privateOnS3;
		}
		const before = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
		writeWizardDraft("recording", "live", state, 3);
		const draft = readWizardDraft("recording", "live");
		if (!draft) throw new Error("Draft missing");
		const restored = restoreLiveWizardDraft(
			newLiveState("live-archive-mp4", parent),
			draft,
		);
		const after = liveChannelPlanSchema.parse(buildLiveChannelPlan(restored));
		expect(JSON.stringify(after)).toBe(JSON.stringify(before));
		expect(JSON.stringify(after)).not.toContain("privateOnS3");
		for (const item of [...after.muxings, ...after.liveManifests])
			expect(item.destination?.acl).toBe(legacy ? undefined : "PRIVATE");
	}
});

it("resolves recording ACL from the selected target independently of the main destination", () => {
	const state = initial();
	state.output.kind = "GCS";
	state.archive.muxing.destination.outputKey = "recording";
	state.archive.output = { ...state.output, kind: "S3", bucket: "recordings" };
	const acl = () =>
		buildLiveChannelPlan(state).muxings.find((row) => row.kind === "MP4")
			?.destination?.acl;
	expect(acl()).toBe("PRIVATE");
	state.archive.output.kind = "GCS";
	state.output.kind = "S3";
	expect(acl()).toBeUndefined();
	state.archive.muxing.destination.acl = "PUBLIC_READ";
	state.archive.output.kind = "S3";
	expect(acl()).toBe("PUBLIC_READ");
});
