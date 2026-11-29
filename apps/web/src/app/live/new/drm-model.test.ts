import {
	compileLiveChannel,
	liveChannelPlanSchema,
	validateLiveChannel,
} from "@bitovp/core";
import { expect, it } from "vitest";
import { projectWizardDraft, restoreLiveWizardDraft } from "@/lib/wizard-draft";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "./build-live-plan";
import {
	type LiveDrm,
	liveDrmEditorRow,
	updateLiveDrmMetadata,
} from "./drm-model";
import { createLiveEncryptionModel } from "./encryption-section";
import { planToLiveWizardState } from "./live-plan-to-wizard";

it("preserves advanced DRM edits through the Live plan, copy and compiler", () => {
	const credentialId = "00000000-0000-4000-8000-000000000001";
	const initial = {
		...DEFAULT_LIVE_WIZARD_STATE,
		name: "Live DRM",
		output: {
			...DEFAULT_LIVE_WIZARD_STATE.output,
			credentialId,
			bucket: "test-output",
		},
	};
	const clear = buildLiveChannelPlan(initial);
	const muxing = clear.muxings.find((entry) => entry.kind === "FMP4");
	if (!muxing?.destination) throw new Error("Missing output fixture");
	const encryption: LiveDrm = {
		key: "video-cenc",
		kind: "CENC",
		credentialId,
		muxingKey: muxing.key,
		kid: "02".repeat(16),
		destination: muxing.destination,
	};
	const draft = liveDrmEditorRow(encryption);
	const edited = updateLiveDrmMetadata(encryption, {
		...draft,
		name: "Protected Live",
		description: "Licensed stream",
		acl: "PRIVATE",
	});
	const configured = {
		...initial,
		drm: [edited],
		unencryptedMuxingKeys: [muxing.key],
	};
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(configured));
	const imported = planToLiveWizardState(plan);
	expect(imported.drm).toEqual(plan.drm);
	const copied = imported.drm?.[0];
	if (!copied) throw new Error("Missing copied DRM configuration");
	expect(liveDrmEditorRow(copied)).toMatchObject({
		name: "Protected Live",
		description: "Licensed stream",
		acl: "PRIVATE",
	});
	expect(
		compileLiveChannel(plan).find(
			(operation) => operation.kind === "CREATE_DRM_CENC",
		)?.payload,
	).toMatchObject({
		name: "Protected Live",
		description: "Licensed stream",
		acl: "PRIVATE",
	});
});

const primaryCredential = "00000000-0000-4000-8000-000000000001";
const otherCredential = "00000000-0000-4000-8000-000000000002";

it.each([
	"PRIVATE",
	undefined,
] as const)("copies the selected Live DRM ACL %s while preserving target identities", (sourceAcl) => {
	const defaults = DEFAULT_LIVE_WIZARD_STATE;
	const [video] = defaults.videos;
	if (!video) throw new Error("Missing video fixture");
	const initial = {
		...defaults,
		name: "DRM copy",
		output: {
			...defaults.output,
			credentialId: primaryCredential,
			bucket: "primary-storage",
			basePath: "live/event",
			publicRead: true,
		},
		mirror: {
			...defaults.output,
			credentialId: otherCredential,
			bucket: "mirror-storage",
		},
		mirrorKey: "mirror",
		videos: [
			{ ...video, height: 720 },
			{ ...video, height: 360 },
		],
	};
	const clear = buildLiveChannelPlan(initial);
	const [sourceMuxing, targetMuxing, freshMuxing] = clear.muxings.filter(
		(muxing) => muxing.kind === "FMP4",
	);
	if (!sourceMuxing?.destination || !targetMuxing || !freshMuxing?.destination)
		throw new Error("Missing compatible muxings");
	const source: LiveDrm = {
		key: "source-protection",
		kind: "CENC",
		muxingKey: sourceMuxing.key,
		credentialId: primaryCredential,
		kid: "02".repeat(16),
		name: "Source DRM name",
		destination: { ...sourceMuxing.destination, acl: sourceAcl },
	};
	const target: LiveDrm = {
		...source,
		key: "manifest-linked-target",
		muxingKey: targetMuxing.key,
		credentialId: otherCredential,
		name: "Target DRM name",
		destination: {
			outputKey: "mirror",
			path: "custom/target",
			acl: "PUBLIC_READ",
		},
	};
	let state = { ...initial, drm: [source, target] as LiveDrm[] | undefined };
	const model = createLiveEncryptionModel(state, (patch) => {
		if ("drm" in patch) state = { ...state, drm: patch.drm };
	});
	model.copyToOthers(source);

	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(state));
	expect(plan.drm?.find((row) => row.muxingKey === sourceMuxing.key)?.key).toBe(
		source.key,
	);
	const copied = plan.drm?.find((row) => row.muxingKey === targetMuxing.key);
	expect(copied).toMatchObject({
		key: target.key,
		name: target.name,
		credentialId: source.credentialId,
		destination: { outputKey: "mirror", path: "custom/target", acl: sourceAcl },
	});
	const fresh = plan.drm?.find((row) => row.muxingKey === freshMuxing.key);
	expect(fresh?.destination).toEqual({
		...freshMuxing.destination,
		acl: sourceAcl,
	});
	const compiledTarget = compileLiveChannel(plan).find(
		(operation) => operation.step === `drm:${target.key}`,
	);
	expect(compiledTarget?.refs.outputId).toBe("output:mirror");
	expect(compiledTarget?.payload.outputPath).toBe("custom/target");
	expect(compiledTarget?.payload.acl).toBe(sourceAcl);
});

function drmRenditionState() {
	const defaults = DEFAULT_LIVE_WIZARD_STATE;
	const [video] = defaults.videos;
	if (!video) throw new Error("Missing video fixture");
	const state: LiveWizardState = {
		...defaults,
		name: "DRM editing",
		output: {
			...defaults.output,
			credentialId: primaryCredential,
			bucket: "origin-storage",
		},
		mirror: {
			...defaults.output,
			credentialId: otherCredential,
			bucket: "mirror-storage",
		},
		mirrorKey: "mirror",
		videos: [
			{ ...video, height: 720 },
			{ ...video, height: 360 },
		],
	};
	const [sourceMuxing, targetMuxing] = buildLiveChannelPlan(
		state,
	).muxings.filter((muxing) => muxing.kind === "FMP4");
	if (!sourceMuxing?.destination || !targetMuxing?.destination)
		throw new Error("Missing compatible muxings");
	return { state, sourceMuxing, targetMuxing };
}

it("preserves a private target when the selected Live DRM source no longer supports ACLs", () => {
	const { state, sourceMuxing, targetMuxing } = drmRenditionState();
	const source = savedDrmFixture(
		"source-cenc",
		sourceMuxing.key,
		"https://licenses.example.test/source",
	);
	source.destination.acl = "PUBLIC_READ";
	const target = savedDrmFixture(
		"target-cenc",
		targetMuxing.key,
		"https://licenses.example.test/target",
	);
	target.destination = { outputKey: "mirror", path: "target", acl: "PRIVATE" };
	const changed: LiveWizardState = {
		...state,
		output: { ...state.output, kind: "AZURE" },
		drm: [source, target],
	};
	let updated: LiveDrm[] | undefined;
	const model = createLiveEncryptionModel(changed, (patch) => {
		updated = patch.drm;
	});
	model.copyToOthers(source);
	expect(updated?.find((row) => row.key === target.key)?.destination.acl).toBe(
		"PRIVATE",
	);
	expect(
		updated?.find((row) => row.key === source.key)?.destination.acl,
	).toBeUndefined();
});

it.each([
	"add",
	"copy",
] as const)("allocates unique DRM keys for %s after importing a custom key", (action) => {
	const { state, sourceMuxing, targetMuxing } = drmRenditionState();
	const source = savedDrmFixture(
		`${targetMuxing.key}-cenc`,
		sourceMuxing.key,
		"https://licenses.example.test/source",
	);
	const preferredKey = source.key;
	const occupiedSuffix: LiveDrm = {
		kind: "FAIRPLAY",
		key: `${preferredKey}-2`,
		muxingKey: source.muxingKey,
		credentialId: otherCredential,
		iv: "03".repeat(16),
		uri: "https://licenses.example.test/asset",
		destination: source.destination,
	};
	const imported = planToLiveWizardState(
		liveChannelPlanSchema.parse(
			buildLiveChannelPlan({ ...state, drm: [source, occupiedSuffix] }),
		),
	);
	let updated: LiveDrm[] | undefined;
	const model = createLiveEncryptionModel(imported, (patch) => {
		updated = patch.drm;
	});
	if (action === "add") model.add(targetMuxing.key, "CENC");
	else model.copyToOthers(source);
	expect(
		updated?.find(
			(row) => row.muxingKey === source.muxingKey && row.kind === "CENC",
		)?.key,
	).toBe(preferredKey);
	expect(updated?.find((row) => row.muxingKey === targetMuxing.key)?.key).toBe(
		`${preferredKey}-3`,
	);
	expect(new Set(updated?.map((row) => row.key)).size).toBe(updated?.length);
});

function savedDrmFixture(
	key: string,
	muxingKey: string,
	laUrl: string,
): Extract<LiveDrm, { kind: "CENC" }> {
	return {
		key,
		kind: "CENC",
		muxingKey,
		credentialId: primaryCredential,
		kid: "02".repeat(16),
		playReady: { laUrl, pssh: "cGxheXJlYWR5" },
		description: laUrl,
		destination: { outputKey: "origin", path: key },
	};
}

function restoreDrm(baseRows: LiveDrm[], editedRows: LiveDrm[]) {
	const base = { ...DEFAULT_LIVE_WIZARD_STATE, drm: baseRows };
	const draft = projectWizardDraft("live", {
		...base,
		// The legacy writer left out advanced DRM descriptions.
		drm: editedRows.map(({ description: _description, ...row }) => row),
	});
	const serialized = JSON.stringify(draft);
	expect(serialized).not.toContain("licenses.example.test");
	return restoreLiveWizardDraft(base, {
		step: 4,
		value: JSON.parse(serialized),
		legacyAdvancedOptions: true,
	}).drm;
}

it("restores legacy Live DRM metadata by row identity after a deletion", () => {
	const first = savedDrmFixture(
		"first-cenc",
		"v720",
		"https://licenses.example.test/first",
	);
	const kept = savedDrmFixture(
		"kept-cenc",
		"v360",
		"https://licenses.example.test/kept",
	);
	expect(restoreDrm([first, kept], [kept])).toEqual([
		{ ...kept, playReady: { ...kept.playReady, laUrl: "" } },
	]);
});

it.each([
	{ field: "key", value: "replacement-cenc" },
	{ field: "muxingKey", value: "v1080" },
	{ field: "credentialId", value: otherCredential },
] as const)("does not inherit a Live DRM URL after changing $field", ({
	field,
	value,
}) => {
	const base = savedDrmFixture(
		"first-cenc",
		"v720",
		"https://licenses.example.test/first",
	);
	const replacement = { ...base, [field]: value };
	const restored = restoreDrm([base], [replacement]);
	expect(restored?.[0]).toMatchObject({
		[field]: value,
		playReady: { pssh: "cGxheXJlYWR5", laUrl: "" },
	});
	expect(restored?.[0]).not.toHaveProperty("description");
});

it("omits Live DRM object grants after switching the selected output to SFTP", () => {
	const defaults = DEFAULT_LIVE_WIZARD_STATE;
	const source = savedDrmFixture(
		"protected-video",
		"v1080",
		"https://licenses.example.test/same",
	);
	const direct = {
		...defaults,
		name: "DRM storage change",
		output: {
			...defaults.output,
			credentialId: primaryCredential,
			kind: "SFTP" as const,
		},
		drm: [
			{
				...source,
				destination: { ...source.destination, acl: "PRIVATE" as const },
			},
		],
	};
	const plan = liveChannelPlanSchema.parse(buildLiveChannelPlan(direct));
	expect(plan.drm?.[0]?.destination).not.toHaveProperty("acl");
	const raw = { ...plan, drm: direct.drm };
	expect(validateLiveChannel(raw)).toContainEqual(
		expect.objectContaining({
			code: "DRM_OUTPUT_ACL",
			path: "drm[0].destination.acl",
		}),
	);
});

it("keeps the Live DRM ACL off an incompatible mirror", () => {
	const defaults = DEFAULT_LIVE_WIZARD_STATE;
	const state = {
		...defaults,
		name: "DRM storage mirror",
		output: {
			...defaults.output,
			credentialId: primaryCredential,
			bucket: "test-output",
		},
		mirror: {
			...defaults.output,
			credentialId: otherCredential,
			kind: "SFTP" as const,
		},
	};
	const muxing = buildLiveChannelPlan(state).muxings.find(
		({ kind }) => kind === "FMP4",
	);
	if (!muxing?.destination) throw new Error("Missing output fixture");
	const drmSource: LiveDrm = {
		key: "protected-video",
		kind: "CENC",
		muxingKey: muxing.key,
		credentialId: primaryCredential,
		kid: "02".repeat(16),
		destination: { ...muxing.destination, acl: "PRIVATE" },
	};
	const plan = liveChannelPlanSchema.parse(
		buildLiveChannelPlan({ ...state, drm: [drmSource] }),
	);
	const drm = compileLiveChannel(plan).find(
		(op) => op.kind === "CREATE_DRM_CENC",
	);
	expect(drm?.refs.mirrorOutputIds).toEqual(["output:mirror-1"]);
	expect(drm?.payload).toMatchObject({
		acl: "PRIVATE",
		mirrorOutputAcls: [null],
	});
});
