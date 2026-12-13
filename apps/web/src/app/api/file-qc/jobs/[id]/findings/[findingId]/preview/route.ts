import {
	EXPECTED_ORGANIZATION_QUERY,
	passiveOrganizationBinding,
} from "@/lib/passive-request";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	canOpenFileQcPlayback,
	fileQcPlaybackViewer,
	issueFileQcPlaybackGrant,
	readFileQcComparison,
	readFileQcPlayback,
	verifyFileQcPlaybackGrant,
} from "@/lib/server/file-qc-playback";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { serveObjectPreview } from "@/lib/server/object-preview";
import { fileQcPlaybackCredentialMatches } from "@/lib/server/storage";

export const runtime = "nodejs";

const previewKeys = new Set([
	EXPECTED_ORGANIZATION_QUERY,
	"grant",
	"compare",
	"side",
]);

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
	const url = new URL(req.url);
	const query = url.searchParams;
	const compare = query.get("compare")?.toLowerCase() ?? null;
	const side = query.get("side");
	const grant = query.get("grant");
	const invalid =
		invalidIdResponse(id) ??
		invalidIdResponse(findingId) ??
		(compare === null ? null : invalidIdResponse(compare));
	if (invalid) return finish(invalid);
	const binding = passiveOrganizationBinding(url, req.method);
	if (
		binding.kind !== "bound" ||
		[...query.keys()].some(
			(key) => !previewKeys.has(key) || query.getAll(key).length !== 1,
		) ||
		(side !== null &&
			(compare === null || (side !== "input" && side !== "output"))) ||
		(compare !== null && (side === null) !== (grant === null))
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
		const pair =
			compare === null
				? null
				: await readFileQcComparison(
						auth.ctx.prisma,
						viewer.organizationId,
						id,
						findingId,
						compare,
						auth.canReadPublicationStorage,
					);
		if (compare !== null && !pair)
			return finish(jsonError(404, "File QC preview unavailable"));
		if (pair && side === null) {
			if (req.method !== "GET")
				return finish(jsonError(403, "Preview link is invalid or expired"));
			const now = Date.now();
			const inputGrant = issueFileQcPlaybackGrant(
				viewer,
				pair.input.receipt,
				now,
			);
			const outputGrant = issueFileQcPlaybackGrant(
				viewer,
				pair.output.receipt,
				now,
			);
			if (!inputGrant || !outputGrant)
				return finish(jsonError(403, "Preview session expired"));
			if (
				!(await canOpenFileQcPlayback(auth.ctx, pair.input)) ||
				!(await canOpenFileQcPlayback(auth.ctx, pair.output))
			)
				return finish(jsonError(404, "File QC preview unavailable"));
			return finish(
				Response.json({
					inputGrant,
					outputGrant,
					range: pair.range,
					frameGrid: pair.frameGrid,
				}),
			);
		}
		const single = pair
			? null
			: await readFileQcPlayback(
					auth.ctx.prisma,
					viewer.organizationId,
					id,
					findingId,
				);
		if (single && grant === null && req.method === "GET") {
			const issued = issueFileQcPlaybackGrant(viewer, single.receipt);
			if (!issued) return finish(jsonError(403, "Preview session expired"));
			if (!(await canOpenFileQcPlayback(auth.ctx, single)))
				return finish(jsonError(404, "File QC preview unavailable"));
			return finish(Response.json({ grant: issued, range: single.range }));
		}
		const preview = pair && side ? pair[side] : single;
		if (!preview) return finish(jsonError(404, "File QC preview unavailable"));
		if (!grant || !verifyFileQcPlaybackGrant(grant, viewer, preview.receipt))
			return finish(jsonError(403, "Preview link is invalid or expired"));
		if (pair) {
			// The byte server can return the object size on an unsatisfied
			// range before opening storage. Check both scopes ahead of it.
			const allowed = await Promise.all(
				[pair.input, pair.output].map(({ target, storage }) =>
					fileQcPlaybackCredentialMatches(
						auth.ctx,
						target.credentialId,
						storage,
					),
				),
			);
			if (!allowed.every(Boolean))
				return finish(jsonError(404, "File QC preview unavailable"));
		}
		return finish(
			await serveObjectPreview(auth.ctx, req, preview.target, preview.storage),
		);
	} catch (error) {
		return finish(routeError(error));
	}
}
