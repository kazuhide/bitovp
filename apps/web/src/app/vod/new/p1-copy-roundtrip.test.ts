import { encodingPlanSchema } from "@bitovp/core";
import { expect, it } from "vitest";
import {
	projectWizardDraft,
	readWizardDraft,
	restoreVodWizardDraft,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import audio from "@/test/fixtures/p1-audio-copy.json";
import video from "@/test/fixtures/p1-video-copy.json";
import { buildPlan } from "./build-plan";
import { FILE_OUTPUT_DEFAULT_STATE } from "./file-output";
import { planToWizardState, tryImportPresetIntoWizard } from "./plan-to-wizard";

it.each([
	["video", video],
	["audio", audio],
])("preserves the saved P1 %s plan exactly", (_name, raw) => {
	for (const plan of [raw, encodingPlanSchema.parse(raw)]) {
		expect(tryImportPresetIntoWizard(plan).ok).toBe(true);
		const state = planToWizardState(plan);
		expect(encodingPlanSchema.parse(buildPlan(state))).toEqual(
			encodingPlanSchema.parse(plan),
		);
		state.output.publicRead = true;
		const published = encodingPlanSchema.parse(buildPlan(state));
		expect(
			[...published.muxings, ...published.manifests].every(
				(row) => row.destination?.acl === "PUBLIC_READ",
			),
		).toBe(true);
	}
});

it("keeps an omitted ACL when restoring a pre-change copy draft, but honors later choices", () => {
	const plan = encodingPlanSchema.parse(video);
	for (const row of [...plan.muxings, ...plan.manifests])
		if (row.destination) delete row.destination.acl;
	const base = planToWizardState(plan);
	expect(base.output.explicitPrivateAcl).toBe(false);
	const restore = (changes: Partial<typeof base.output>) =>
		restoreVodWizardDraft(base, {
			step: 3,
			value: projectWizardDraft("vod", {
				...base,
				output: { ...base.output, explicitPrivateAcl: undefined, ...changes },
			}),
		});
	const legacy = restore({});
	expect(legacy.output.explicitPrivateAcl).toBe(false);
	expect(encodingPlanSchema.parse(buildPlan(legacy))).toEqual(plan);
	expect(
		buildPlan(restore({ explicitPrivateAcl: true })).muxings[0]?.destination
			?.acl,
	).toBe("PRIVATE");
	expect(
		buildPlan(restore({ publicRead: true })).muxings[0]?.destination?.acl,
	).toBe("PUBLIC_READ");
	expect(
		buildPlan(restore({ credentialId: "another" })).muxings[0]?.destination
			?.acl,
	).toBe("PRIVATE");
});

it("preserves pre-private file drafts through restore and autosave without changing new jobs", () => {
	const base = FILE_OUTPUT_DEFAULT_STATE;
	const state = {
		...base,
		output: {
			...base.output,
			credentialId: "22222222-2222-4222-8222-222222222222",
			bucket: "output",
		},
	};
	let raw: string | null = null;
	const storage = {
		getItem: () => raw,
		setItem: (_key: string, value: string) => {
			raw = value;
		},
		removeItem: () => {
			raw = null;
		},
	};
	function restore() {
		const draft = readWizardDraft("file", "vod", storage);
		if (!draft) throw new Error("Missing file draft");
		return restoreVodWizardDraft(base, draft);
	}
	const fresh = writeWizardDraft("file", "vod", state, 3, storage);
	if (!fresh) throw new Error("Missing serialized draft");
	expect(buildPlan(restore()).muxings[0]?.destination?.acl).toBe("PRIVATE");
	// v1.3.6 omitted both the marker on the envelope and explicitPrivateAcl.
	const old = JSON.parse(fresh);
	delete old.vodOutputAcl;
	delete old.value.output.explicitPrivateAcl;
	raw = JSON.stringify(old);
	const legacy = restore();
	expect(buildPlan(legacy).muxings[0]?.destination).not.toHaveProperty("acl");
	writeWizardDraft("file", "vod", legacy, 3, storage);
	expect(buildPlan(restore()).muxings[0]?.destination).not.toHaveProperty(
		"acl",
	);
	legacy.output.explicitPrivateAcl = true;
	writeWizardDraft("file", "vod", legacy, 3, storage);
	expect(buildPlan(restore()).muxings[0]?.destination?.acl).toBe("PRIVATE");
});

it("keeps new file drafts private without an imported omission", () => {
	const base = FILE_OUTPUT_DEFAULT_STATE;
	const saved = projectWizardDraft("vod", base);
	const restored = restoreVodWizardDraft(base, { step: 3, value: saved });
	expect(buildPlan(restored).muxings[0]?.destination?.acl).toBe("PRIVATE");
});

it("preserves mixed destination ACLs and lets explicit HLS versions override omission", () => {
	const plan = encodingPlanSchema.parse(video);
	const first = plan.muxings[0]?.destination;
	const second = plan.muxings[1]?.destination;
	if (!first || !second) throw new Error("Missing muxing fixture");
	first.acl = "PUBLIC_READ";
	delete second.acl;
	const state = planToWizardState(plan);
	expect(encodingPlanSchema.parse(buildPlan(state))).toEqual(plan);
	state.manifests.hlsOptions = {
		...state.manifests.hlsOptions,
		masterVersion: "HLS_V7",
		mediaVersion: "HLS_V7",
	};
	const hls = encodingPlanSchema
		.parse(buildPlan(state))
		.manifests.find((m) => m.kind === "HLS");
	expect(hls).toMatchObject({
		masterVersion: "HLS_V7",
		mediaVersion: "HLS_V7",
	});
});

it.each([
	"PRIVATE",
	"PUBLIC_READ",
] as const)("retains an imported Azure report %s through a legacy draft only on its original output", (acl) => {
	const state = planToWizardState(encodingPlanSchema.parse(video));
	const base = {
		...state,
		output: {
			...state.output,
			kind: "AZURE" as const,
			publicRead: acl === "PUBLIC_READ",
		},
	};
	const original = encodingPlanSchema.parse(buildPlan(base));
	if (acl === "PUBLIC_READ") {
		for (const row of [...original.muxings, ...original.manifests])
			if (row.destination) row.destination.acl = acl;
	}
	original.kantar = {
		credentialId: base.output.credentialId,
		licenseId: 4711,
		channelName: "Report",
		contentReference: "test",
		serverUrl: "https://kantar.example.com/watermark",
		reportDestination: {
			outputKey: "origin",
			path: `${base.output.basePath}reports`,
			acl,
		},
	};
	const imported = planToWizardState(original);
	const value = projectWizardDraft("vod", imported);
	expect(value.output).not.toHaveProperty("legacyAclOrigin");
	const restored = restoreVodWizardDraft(imported, { step: 3, value });
	expect(buildPlan(restored).kantar?.reportDestination.acl).toBe(acl);
	restored.output.credentialId = "other";
	expect(buildPlan(restored).kantar?.reportDestination).not.toHaveProperty(
		"acl",
	);
});
