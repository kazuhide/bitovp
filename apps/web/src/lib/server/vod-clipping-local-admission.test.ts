import { createHash } from "node:crypto";
import { VOD_CLIP_SETTING } from "@bitovp/core";
import { beforeEach, expect, it, vi } from "vitest";
import { POST as createProject } from "@/app/api/library/edits/route";
import { POST as generatePortrait } from "@/app/api/library/portrait-generations/route";
import { enableClipEditingForTests } from "@/test/clip-editing-env";
import { getServerContext, type ServerContext } from "./context";
import { hash } from "./library-editing-common";

vi.mock("@bitovp/core", async (original) => ({
	...(await original<typeof import("@bitovp/core")>()),
	vodClipEnabled: () => true,
}));
vi.mock("./context", () => ({ getServerContext: vi.fn() }));
vi.mock("./audit", () => ({ actorFrom: () => null, writeAuditLog: vi.fn() }));
enableClipEditingForTests();

const id = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const organizationId = id(1);
const contentId = id(2);
const mediaVersionId = id(3);
const analysisRevisionId = id(4);
const title = "Saved local project";
const draft = {
	schemaVersion: 1,
	mediaVersionId,
	analysisRevisionId: null,
	locale: "und",
	timeMapId: id(5),
	sourceTimeDomain: "ORIGINAL_PRESENTATION_US",
	canvas: { width: 1080, height: 1920 },
	fps: { num: 30, den: 1 },
	clips: [
		{
			id: id(6),
			sourceInUs: 0,
			durationFrames: 30,
			timelineStartFrame: 0,
			framing: [{ fromFrame: 0, toFrame: 30, mode: "FIT", origin: "MANUAL" }],
			audio: { mode: "SOURCE" },
		},
	],
};
const settings = {
	method: "BITMOVIN",
	version: id(7),
	accountId: id(8),
	scopeVersion: id(9),
	destination: {
		kind: "S3",
		credentialId: id(10),
		bucket: "clips",
		id: "existing-output",
		prefix: "clips",
	},
};
const reedit = {
	title,
	fromExport: {
		projectId: id(11),
		exportId: id(12),
		expectedOrganizationId: organizationId,
		requestKey: id(13),
	},
};
const portrait = {
	contentId,
	mediaVersionId,
	analysisRevisionId,
	targetDurationFrames: 30,
	requestKey: id(14),
};
const request = (endpoint: string, body: object) =>
	new Request(`https://test.invalid/api/library/${endpoint}`, {
		method: "POST",
		body: JSON.stringify(body),
	});
const findProject = vi.fn();
const findMedia = vi.fn();
const findReceipt = vi.fn();
const findSetting = vi.fn(async () => [
	{ key: VOD_CLIP_SETTING, value: settings },
]);

beforeEach(() => {
	findProject.mockReset();
	findMedia.mockReset();
	findReceipt.mockReset();
	findSetting.mockClear();
	const tables = {
		appSetting: { findMany: findSetting },
		editProject: { findUnique: findProject },
		libraryMediaVersion: { findUnique: findMedia },
		createRequest: { findFirst: findReceipt },
		renderRun: { findFirst: async () => null },
	};
	vi.mocked(getServerContext).mockResolvedValue({
		tenant: { organizationId },
		prisma: {
			...tables,
			$transaction: async (action: (tx: typeof tables) => unknown) =>
				action(tables),
		},
	} as unknown as ServerContext);
});

it("keeps the confirmed local re-edit receipt available in API mode", async () => {
	const savedId = id(15);
	findReceipt.mockResolvedValue({
		resourceId: savedId,
		requestSha256: hash([
			reedit.fromExport.projectId,
			reedit.fromExport.exportId,
			title,
		]),
	});
	findProject.mockResolvedValue({
		id: savedId,
		contentId,
		title,
		variant: "PORTRAIT",
		draft,
		draftRevision: 1,
		currentRevisionId: null,
		currentRevision: null,
		renderRuns: [],
		mediaVersion: {
			id: mediaVersionId,
			sourceId: id(16),
			state: "READY",
			error: null,
			durationUs: 1_000_000n,
			width: 1920,
			height: 1080,
			timeMap: null,
		},
	});
	const result = await createProject(request("edits", reedit));
	expect(result.status).toBe(201);
	expect(await result.json()).toMatchObject({ id: savedId });
	expect(findSetting).not.toHaveBeenCalled();
	expect(findMedia).not.toHaveBeenCalled();
});

it("blocks a new local draft during API mode", async () => {
	const result = await createProject(
		request("edits", {
			contentId,
			mediaVersionId,
			title,
			variant: "PORTRAIT",
		}),
	);
	expect(result.status).toBe(409);
	expect(await result.json()).toMatchObject({ error: "CLIP_METHOD_CHANGED" });
	expect(findMedia).not.toHaveBeenCalled();
});

it("returns the exact accepted portrait receipt before rejecting a new local generation", async () => {
	const policyVersion = "aisa-shot-window-v1";
	const requestHash = hash({
		policyVersion,
		contentId,
		mediaVersionId,
		analysisRevisionId,
		targetDurationFrames: portrait.targetDurationFrames,
	});
	const raw = createHash("sha256")
		.update(`bitovp:auto-portrait:v1:${organizationId}:${portrait.requestKey}`)
		.digest("hex");
	const variant = ((Number.parseInt(raw[16] ?? "0", 16) & 3) | 8).toString(16);
	const savedId = `${raw.slice(0, 8)}-${raw.slice(8, 12)}-8${raw.slice(13, 16)}-${variant}${raw.slice(17, 20)}-${raw.slice(20, 32)}`;
	const digest = "0".repeat(64);
	findProject.mockImplementation(async ({ where }) =>
		where.id === savedId
			? {
					id: savedId,
					archived: false,
					draft: {
						...draft,
						analysisRevisionId,
						autoGeneration: {
							policyVersion,
							requestHash,
							requestedDurationFrames: 30,
							generatedDurationFrames: 30,
							reasonCodes: [],
							binding: {
								schemaVersion: 1,
								kind: "FIXTURE_AUTHORED",
								organizationId,
								sourceId: id(16),
								locale: "und",
								analysisRevisionId,
								mediaVersionId,
								timeMapId: draft.timeMapId,
								analysisRawHash: digest,
								analysisDocumentHash: digest,
								mediaSha256: digest,
								timeMapHash: digest,
								sourceStartUs: 0,
								sourceEndUs: 1_000_000,
								width: 1920,
								height: 1080,
							},
						},
					},
				}
			: null,
	);
	const replay = await generatePortrait(
		request("portrait-generations", portrait),
	);
	expect(replay.status).toBe(202);
	expect(await replay.json()).toEqual({ id: savedId, projectId: savedId });
	expect(findSetting).not.toHaveBeenCalled();
	const changed = await generatePortrait(
		request("portrait-generations", {
			...portrait,
			targetDurationFrames: 60,
		}),
	);
	expect(await changed.json()).toMatchObject({ error: "REQUEST_KEY_REUSED" });
	const fresh = await generatePortrait(
		request("portrait-generations", { ...portrait, requestKey: id(17) }),
	);
	expect(fresh.status).toBe(409);
	expect(await fresh.json()).toMatchObject({ error: "CLIP_METHOD_CHANGED" });
	expect(findMedia).not.toHaveBeenCalled();
});
