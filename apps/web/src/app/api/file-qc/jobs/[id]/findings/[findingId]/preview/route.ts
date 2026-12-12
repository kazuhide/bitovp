import {
	EXPECTED_ORGANIZATION_QUERY,
	passiveOrganizationBinding,
} from "@/lib/passive-request";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	fileQcPlaybackViewer,
	issueFileQcPlaybackGrant,
	readFileQcPlayback,
	verifyFileQcPlaybackGrant,
} from "@/lib/server/file-qc-playback";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { serveObjectPreview } from "@/lib/server/object-preview";
import { fileQcBrowserForCredentialId } from "@/lib/server/storage";

export const runtime = "nodejs";

export async function GET(
	req: Request,
	{ params }: { params: Promise<{ id: string; findingId: string }> },
) {
	const finish = (response: Response) => {
		response.headers.set("Cache-Control", "private, no-store");
		response.headers.set("Referrer-Policy", "no-referrer");
		return response;
	};
	const { id, findingId } = await params;
	const invalid = invalidIdResponse(id) ?? invalidIdResponse(findingId);
	if (invalid) return finish(invalid);
	const url = new URL(req.url);
	const binding = passiveOrganizationBinding(url, req.method);
	if (
		binding.kind !== "bound" ||
		[...url.searchParams.keys()].some(
			(key) => key !== EXPECTED_ORGANIZATION_QUERY && key !== "grant",
		) ||
		url.searchParams.getAll("grant").length > 1
	)
		return finish(jsonError(400, "Invalid preview request"));

	try {
		const auth = await authorizeFileQcRequest(req, "OPERATOR");
		if (!auth.ok) return finish(auth.response);
		const viewer = fileQcPlaybackViewer(auth.tenant);
		if (!viewer || viewer.organizationId !== binding.organizationId)
			return finish(
				jsonError(403, "Preview requires the active organization session"),
			);
		const preview = await readFileQcPlayback(
			auth.ctx.prisma,
			viewer.organizationId,
			id,
			findingId,
		);
		if (!preview) return finish(jsonError(404, "File QC preview unavailable"));
		const grant = url.searchParams.get("grant");
		if (grant === null && req.method === "GET") {
			const issued = issueFileQcPlaybackGrant(viewer, preview.receipt);
			if (!issued) return finish(jsonError(403, "Preview session expired"));
			const resolved = await fileQcBrowserForCredentialId(
				auth.ctx,
				preview.target.credentialId,
				preview.storage,
			);
			if (!resolved)
				return finish(jsonError(404, "File QC preview unavailable"));
			resolved.browser.dispose?.();
			return finish(Response.json({ grant: issued, range: preview.range }));
		}
		if (!grant || !verifyFileQcPlaybackGrant(grant, viewer, preview.receipt))
			return finish(jsonError(403, "Preview link is invalid or expired"));
		return finish(
			await serveObjectPreview(auth.ctx, req, preview.target, preview.storage),
		);
	} catch (error) {
		return finish(routeError(error));
	}
}
