/** Fixed, inexpensive source contracts. Counts change only through review. */
export const FEATURES = Object.freeze(
	[
		{
			id: "qc-resource-allocation",
			workspace: "@bitovp/worker",
			directory: "apps/worker",
			description: "QC memory/thread planning and detector reservations",
			files: {
				"src/vmaf/resource-plan.test.ts": 12,
				"src/vmaf/banding-resources.test.ts": 3,
				"src/vmaf/processor.test.ts": 339,
			},
		},
		{
			id: "qc-measurement-validity",
			workspace: "@bitovp/core",
			directory: "packages/core",
			description: "HDR protocol constraints and synthetic frame alignment",
			files: { "src/vmaf/hdr.test.ts": 24, "src/vmaf/align.test.ts": 15 },
		},
		{
			id: "qc-runtime-safety",
			workspace: "@bitovp/worker",
			directory: "apps/worker",
			description:
				"Admission cancellation, absolute deadlines and process lifetime",
			files: {
				"src/vmaf/resource-admission.test.ts": 10,
				"src/vmaf/resource-admission.property.test.ts": 4,
				"src/vmaf/supervised-runner.test.ts": 4,
				"src/feeder/process-runner-abort.test.ts": 20,
				"src/vmaf/deadline.test.ts": 5,
				"src/vmaf/deadline.property.test.ts": 2,
			},
		},
		{
			id: "qc-comparison",
			workspace: "@bitovp/web",
			directory: "apps/web",
			description:
				"Report measurement contexts, stored frame scores and banding",
			files: {
				"src/app/qc/compare/comparison.property.test.ts": 10,
				"src/app/qc/compare/compare-views.test.tsx": 36,
				"src/app/qc/compare/report-frame-comparison.test.tsx": 6,
				"src/app/qc/compare/banding-report-comparison.test.tsx": 2,
				"src/app/qc/[id]/presentation-origin.test.ts": 6,
				"src/app/qc/[id]/banding-comparison.test.tsx": 19,
				"src/app/qc/[id]/banding-interval-player.test.tsx": 21,
				"src/app/qc/vmaf-violin.test.tsx": 6,
				"src/lib/server/vmaf-frames.test.ts": 31,
			},
		},
		{
			id: "access-isolation",
			workspace: "@bitovp/web",
			directory: "apps/web",
			description: "Role enforcement and authenticated tenant context",
			files: {
				"src/proxy.roles.test.ts": 101,
				"src/lib/auth/tenancy.test.ts": 15,
			},
		},
		{
			id: "submission-idempotency",
			workspace: "@bitovp/web",
			directory: "apps/web",
			description:
				"VOD, Live and single-pass feeder creation and request identity",
			files: {
				"src/lib/server/create-request.test.ts": 11,
				"src/app/api/encoding-jobs/route.test.ts": 102,
				"src/app/api/live-channels/route.test.ts": 114,
				"src/app/api/feeder-sessions/route.test.ts": 51,
			},
		},
		{
			id: "vod-timeline",
			workspace: "@bitovp/web",
			directory: "apps/web",
			description: "Independent track edits, snapping and packaging output",
			files: {
				"src/app/vod/new/input-timeline-output.test.ts": 4,
				"src/app/vod/new/input-timeline/av-overwrite-editor.test.tsx": 8,
				"src/app/vod/new/input-timeline/timeline-snapping.test.ts": 43,
			},
		},
		{
			id: "vod-wizard",
			workspace: "@bitovp/web",
			directory: "apps/web",
			description: "VOD authoring, plan copy and saved-draft restoration",
			files: {
				"src/app/vod/new/build-plan.test.ts": 63,
				"src/app/vod/new/plan-import.test.ts": 77,
				"src/app/vod/new/vod-plan.property.test.ts": 10,
				"src/lib/wizard-draft-vod.fuzz.test.ts": 4,
				"src/lib/wizard-draft.test.ts": 146,
				"src/lib/wizard-draft-hook.test.tsx": 36,
			},
		},
		{
			id: "live-lifecycle",
			workspace: "@bitovp/worker",
			directory: "apps/worker",
			description:
				"Live run ownership, provider observations and startup cancellation",
			files: {
				"src/live/startup-cancel.test.ts": 2,
				"src/live/provider-lifecycle.test.ts": 57,
			},
		},
		{
			id: "live-wizard",
			workspace: "@bitovp/web",
			directory: "apps/web",
			description:
				"Live plan copy, manifest DVR estimates and draft restoration",
			files: {
				"src/app/live/new/dvr-gauge.test.tsx": 19,
				"src/app/live/new/cmaf-abr-preset.test.ts": 9,
				"src/app/live/new/live-plan.property.test.ts": 4,
				"src/app/live/new/live-plan.fuzz.test.ts": 5,
			},
		},
		{
			id: "live-packaging",
			workspace: "@bitovp/core",
			directory: "packages/core",
			description: "Live manifest compilation, audio groups and DVR budgets",
			files: {
				"src/live/compiler.test.ts": 103,
				"src/live/hls-media-scope.test.ts": 4,
				"src/live/hls-video-uri.test.ts": 6,
				"src/live/manifest-dvr.test.ts": 7,
			},
		},
		{
			id: "library-render-recovery",
			workspace: "@bitovp/worker",
			directory: "apps/worker",
			description:
				"Library composition, derivative ownership and render recovery",
			files: {
				"src/library-editing/sweep-composition.test.ts": 18,
				"src/library-editing/derivatives.test.ts": 5,
			},
		},
		{
			id: "customer-copy",
			workspace: "@bitovp/web",
			directory: "apps/web",
			description:
				"Customer-facing wording in locale catalogues and rendered screens",
			files: {
				"src/__tests__/customer-copy-gate.test.tsx": 37,
				"src/lib/i18n/i18n.test.ts": 41,
			},
		},
		{
			id: "caption-alignment-runtime",
			workspace: "@bitovp/worker",
			directory: "apps/worker",
			description: "Caption alignment model and runtime pins",
			files: { "src/library-editing/caption-forced-alignment.test.ts": 71 },
		},
		{
			id: "provider-release-acceptance",
			workspace: "@bitovp/worker",
			directory: "apps/worker",
			description: "Provider release scope and completed outcome evidence",
			files: {
				"src/verify/runner-release-acceptance.test.ts": 27,
				"src/verify/release-publication.test.ts": 27,
				"src/verify/run-record.test.ts": 74,
				"src/verify/resume-evidence.test.ts": 27,
				"src/verify/runner-recovery.test.ts": 9,
				"src/verify/runner-vod-verdict.test.ts": 29,
			},
		},
	].map((f) =>
		Object.freeze({
			...f,
			files: Object.freeze(f.files),
			requiresDatabaseClient: f.workspace !== "@bitovp/core",
			scope: "unit-contract",
			timeoutMs: 120000,
			prerequisites: [
				"Node >=24",
				"pinned pnpm installed",
				"workspace dependencies installed",
				...(f.workspace !== "@bitovp/core" ? ["generated Prisma client"] : []),
			],
			effects:
				"Runs fixed local tests; writes only test scratch and the requested evidence directory. No application launch or provider verification.",
		}),
	),
);
export function feature(id) {
	const result = FEATURES.find((f) => f.id === id);
	if (!result) throw new Error("UNKNOWN_FEATURE");
	return result;
}
