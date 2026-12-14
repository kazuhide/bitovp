import { getIdentityPrisma } from "@bitovp/db";
import { NextResponse } from "next/server";
import { getWebBuildInfo } from "@/lib/server/build-info";
import { loginRateLimitReady } from "@/lib/server/rate-limit";
import { probeSdkExternal } from "@/lib/server/sdk-probe";

/**
 * Public readiness and deployment gate: a container whose SDK
 * packaging is broken (pre-fix image, standalone copy, pruned shim tree)
 * answers 503 "degraded" WITH the named cause, instead of serving 200 here
 * while every SDK route 502s. The verify smoke's first step reads this
 * status, so a broken deployment stops the harness before it spends.
 * Identity reads also exercise the native Prisma engine used by the auth gate.
 */
export const dynamic = "force-dynamic";

export async function GET() {
	const [sdkFailure, rateReady] = await Promise.all([
		probeSdkExternal(),
		loginRateLimitReady(),
	]);
	const buildId = process.env.BITOVP_RUNTIME_WEB_BUILD_ID;
	let databaseUnavailable = false;
	try {
		await getIdentityPrisma().user.count();
	} catch {
		databaseUnavailable = true;
	}
	const degraded = Boolean(sdkFailure) || databaseUnavailable || !rateReady;
	return NextResponse.json(
		{
			status: degraded ? "degraded" : "ok",
			service: "bitovp-web",
			commit: getWebBuildInfo().commit,
			buildId:
				buildId && /^[a-zA-Z0-9_-]{1,128}$/.test(buildId) ? buildId : null,
			...(sdkFailure ? { sdk: sdkFailure } : {}),
			...(!rateReady ? { rateLimit: "unavailable" } : {}),
			...(databaseUnavailable ? { database: "unavailable" } : {}),
			time: new Date().toISOString(),
		},
		{
			status: degraded ? 503 : 200,
			headers: { "cache-control": "no-store" },
		},
	);
}
