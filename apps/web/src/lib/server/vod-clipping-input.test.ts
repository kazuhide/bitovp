import { afterEach, expect, it, vi } from "vitest";
import { getServerContext, type ServerContext } from "./context";
import { listVodClips, prepareVodClips } from "./vod-clipping";

const readCapture = vi.hoisted(() => vi.fn());
vi.mock("@bitovp/db", async (original) => ({
	...(await original<typeof import("@bitovp/db")>()),
	resolveVodClipCapturedInput: readCapture,
}));
vi.mock("./context", async (original) => ({
	...(await original<typeof import("./context")>()),
	getServerContext: vi.fn(),
}));

const id = (number: number) =>
	`33000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const organizationId = id(1);
const contentId = id(2);
const revisionId = id(3);
const settings = {
	method: "BITMOVIN",
	version: id(4),
	accountId: id(5),
	scopeVersion: id(6),
	destination: {
		id: "output",
		kind: "S3",
		prefix: "clips",
		bucket: "clips",
		credentialId: id(7),
	},
};
const url = `https://workspace.example.test/api/library/${contentId}/clip-analyses?expectedOrganizationId=${organizationId}`;

function fixture() {
	vi.stubEnv("BITOVP_AISA_VOD_CLIPPING", "true");
	vi.stubEnv(
		"BITOVP_CAPTURE_INPUT_BASE_URL",
		"https://capture.example.test:7443",
	);
	vi.stubEnv("BITOVP_CAPTURE_INPUT_SECRET", "synthetic-test-value".repeat(2));
	vi.mocked(getServerContext).mockResolvedValue({
		tenant: { organizationId, role: "ADMIN", isImpersonating: false },
		prisma: {
			appSetting: { findUnique: async () => ({ value: settings }) },
			content: {
				findUnique: async () => ({
					id: contentId,
					revision: 1,
					archived: false,
				}),
			},
			contentRevision: {
				findFirst: async () => ({ id: revisionId, source: { job: null } }),
			},
			vodClipOperation: { findMany: async () => [] },
		},
	} as unknown as ServerContext);
	readCapture.mockReset();
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

it("shows an eligible source only from the exact current revision's captured input", async () => {
	fixture();
	readCapture.mockResolvedValue({
		receiptId: id(8),
		providerInputId: id(9),
		storage: { key: "original/match.mp4" },
		proof: { expiresAt: Math.floor(Date.now() / 1000) + 60 },
	});
	const response = await listVodClips(new Request(url), contentId);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		canPrepare: true,
		sourceName: "match.mp4",
	});
	expect(readCapture).toHaveBeenCalledWith(
		expect.objectContaining({
			organizationId,
			contentId,
			contentRevisionId: revisionId,
			accountId: settings.accountId,
			scopeVersion: settings.scopeVersion,
		}),
	);
});

it("does not accept preparation without an outstanding captured capability", async () => {
	fixture();
	readCapture.mockResolvedValue(null);
	const response = await prepareVodClips(
		new Request(url, {
			method: "POST",
			body: JSON.stringify({
				settingsVersion: settings.version,
				contentRevision: 1,
			}),
		}),
		contentId,
	);
	expect(response.status).toBe(422);
	expect(readCapture).toHaveBeenCalled();
});
