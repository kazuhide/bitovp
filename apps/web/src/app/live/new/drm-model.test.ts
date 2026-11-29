import { compileLiveChannel, liveChannelPlanSchema } from "@bitovp/core";
import { expect, it } from "vitest";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
} from "./build-live-plan";
import {
	type LiveDrm,
	liveDrmEditorRow,
	updateLiveDrmMetadata,
} from "./drm-model";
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
