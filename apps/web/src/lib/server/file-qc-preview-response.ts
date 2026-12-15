import "server-only";
import {
	EXPECTED_ORGANIZATION_QUERY,
	passiveOrganizationBinding,
} from "@/lib/passive-request";
import { authorizeFileQcRequest } from "@/lib/server/file-qc";
import {
	canOpenFileQcPlayback,
	fileQcPlaybackViewer,
	issueFileQcPlaybackGrant,
	type PlaybackSource,
	readFileQcComparison,
	readFileQcFullPlayback,
	readFileQcPlayback,
	verifyFileQcPlaybackGrant,
} from "@/lib/server/file-qc-playback";
import { invalidIdResponse, jsonError, routeError } from "@/lib/server/http";
import { serveObjectPreview } from "@/lib/server/object-preview";
import { fileQcPlaybackCredentialMatches } from "@/lib/server/storage";
import type { ServerContext } from "./context";
import {
	prepareReviewProxy,
	serveReviewAudition,
	serveReviewProxy,
} from "./file-qc-proxy";

export async function prepareReviewGroup(
	ctx: ServerContext,
	sources: PlaybackSource[],
) {
	// Each side waits at most two seconds per poll. Hold completed media
	// until the whole descriptor is decided, including errors and HTTP 202.
	const group = sources.length > 1 ? new AbortController() : undefined;
	try {
		const ready = await Promise.all(
			sources.map((s) => prepareReviewProxy(ctx, s, group?.signal)),
		);
		return ready.every(Boolean);
	} finally {
		group?.abort();
	}
}

const channels = new Set([
	EXPECTED_ORGANIZATION_QUERY,
	"series",
	"audioStream",
	"channel",
	"atMs",
]);
function readIndex(value: string | null) {
	return value !== null && /^(0|[1-9]\d{0,11})$/u.test(value)
		? Number(value)
		: NaN;
}

const previewKeys = new Set([
	EXPECTED_ORGANIZATION_QUERY,
	"grant",
	"audioStream",
	"compare",
	"side",
]);

export async function fileQcPreviewResponse(
	req: Request,
	id: string,
	findingId: string | null,
) {
	const finish = (response: Response) => {
		response.headers.set("Cache-Control", "private, no-store");
		response.headers.set("Referrer-Policy", "no-referrer");
		return response;
	};

	const url = new URL(req.url);
	const query = url.searchParams;
	const compare = query.get("compare")?.toLowerCase() ?? null;
	const side = query.get("side");
	const grant = query.get("grant");
	const audioStream = query.has("audioStream")
		? readIndex(query.get("audioStream"))
		: undefined;
	const invalid =
		invalidIdResponse(id) ??
		(findingId === null ? null : invalidIdResponse(findingId)) ??
		(compare === null ? null : invalidIdResponse(compare));
	if (invalid) return finish(invalid);
	const binding = passiveOrganizationBinding(url, req.method);
	const audition = findingId === null && query.get("series") === "audition";
	const review = req.headers.get("X-QC-Review") === "1";
	const allowedKeys = audition ? channels : previewKeys;
	if (
		binding.kind !== "bound" ||
		(audioStream !== undefined && !Number.isSafeInteger(audioStream)) ||
		[...query.keys()].some(
			(key) => !allowedKeys.has(key) || query.getAll(key).length !== 1,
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
		const readFull = () =>
			readFileQcFullPlayback(
				auth.ctx.prisma,
				viewer.organizationId,
				id,
				auth.canReadPublicationStorage,
				audioStream,
			);
		if (audition) {
			if (req.method !== "GET" || req.headers.get("X-QC-Audition") !== "1")
				return finish(jsonError(400, "Invalid audition"));
			const source = await readFull();
			if (!source) return finish(jsonError(404, "File QC preview unavailable"));
			return finish(
				await serveReviewAudition(
					auth.ctx,
					source,
					{
						audioStream: readIndex(query.get("audioStream")),
						channel: readIndex(query.get("channel")),
						atMs: readIndex(query.get("atMs")),
					},
					req,
				),
			);
		}
		const prepare = async (sources: PlaybackSource[]) => {
			const pending = sources.filter((s) => s.proxy);
			if (!pending.length) return null;
			if (!review) return finish(jsonError(404, "Review unavailable"));
			try {
				const ready = await prepareReviewGroup(auth.ctx, pending);
				return ready
					? null
					: finish(
							Response.json(
								{ preparing: true },
								{ status: 202, headers: { "Retry-After": "2" } },
							),
						);
			} catch {
				return finish(jsonError(503, "Review unavailable"));
			}
		};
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
						audioStream,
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
			const waiting = await prepare([pair.input, pair.output]);
			if (waiting) return waiting;
			return finish(
				Response.json({
					...(review
						? {
								context: pair.context,
								inputAudio: pair.input.video.audioStream,
								outputAudio: pair.output.video.audioStream,
								proxy: pair.input.proxy || pair.output.proxy,
							}
						: {}),
					inputGrant,
					outputGrant,
					range: pair.range,
					frameGrid: pair.frameGrid,
				}),
			);
		}
		const single = pair
			? null
			: findingId === null
				? await readFull()
				: await readFileQcPlayback(
						auth.ctx.prisma,
						viewer.organizationId,
						id,
						findingId,
						audioStream,
					);
		if (single && grant === null && req.method === "GET") {
			const issued = issueFileQcPlaybackGrant(viewer, single.receipt);
			if (!issued) return finish(jsonError(403, "Preview session expired"));
			if (!(await canOpenFileQcPlayback(auth.ctx, single)))
				return finish(jsonError(404, "File QC preview unavailable"));
			const waiting = await prepare([single]);
			if (waiting) return waiting;
			return finish(
				Response.json({
					grant: issued,
					range: single.range,
					...(review
						? {
								context: single.context,
								proxy: single.proxy,
								outputAudio: single.video.audioStream,
							}
						: {}),
				}),
			);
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
		if (preview.proxy)
			return finish(await serveReviewProxy(auth.ctx, preview, req));
		return finish(
			await serveObjectPreview(auth.ctx, req, preview.target, preview.storage),
		);
	} catch (error) {
		return finish(routeError(error));
	}
}
