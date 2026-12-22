import { afterEach, expect, it, vi } from "vitest";
import { AuthContextError } from "@/lib/auth/tenancy";
import { GET } from "./route";

const admin = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/tenancy", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/tenancy")>()),
	requireOrganizationAdmin: admin,
}));
afterEach(() => vi.unstubAllEnvs());

it("limits queue discard review to an authorized administrator on a watch-enabled stack", async () => {
	const req = new Request(
		"https://example.test/api/watch-rules/discard-access",
	);
	const grant = {
		organizationId: "test-org",
		actor: "token:demo",
		platformOwner: false,
	};
	admin
		.mockRejectedValueOnce(
			new AuthContextError(403, "An organization administrator is required"),
		)
		.mockResolvedValue(grant);
	vi.stubEnv("BITOVP_AWS_WATCH_LAMBDA_ARN", "");
	expect((await GET(req)).status).toBe(403);
	expect(admin).toHaveBeenCalledWith(req.headers);
	expect((await GET(req)).status).toBe(404);
	vi.stubEnv("BITOVP_AWS_WATCH_LAMBDA_ARN", "arn:demo");
	const response = await GET(req);
	expect(response.headers.get("Cache-Control")).toBe("private, no-store");
	expect(await response.json()).toEqual({ ...grant, arn: "arn:demo" });
});
