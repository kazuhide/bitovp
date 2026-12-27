import "server-only";
import { sameTimelineObject } from "@bitovp/storage";
import type { getServerContext } from "./context";
import { browserForCredentialId } from "./storage";
import { previewDescriptor, resolveVmafPreview } from "./vmaf-preview";

type Context = Awaited<ReturnType<typeof getServerContext>>;
type PreviewArgs = Parameters<typeof previewDescriptor>;

/** Preflight each displayed object once. The media route still conditions every
 * range on the stored identity, including after credential or object rotation. */
export async function checkedPreview(
	ctx: Context,
	signal: AbortSignal,
	...args: PreviewArgs
) {
	const [id, job, result] = args;
	const target = resolveVmafPreview({ ...job, id }, result);
	if ("unavailableReason" in target) return target;
	const unavailable = { unavailableReason: "MISSING_PROVENANCE" as const };
	if (signal.aborted || process.env.BITOVP_DISABLE_VMAF_PREVIEW === "1")
		return unavailable;
	try {
		const browser = await browserForCredentialId(
			ctx,
			target.credentialId,
			undefined,
			{ readTimeoutMs: 4000, expectedAccountName: target.expectedAccountName },
		);
		try {
			if (signal.aborted || !browser?.headObject) return unavailable;
			const current = await browser.headObject({
				bucket: target.bucket,
				key: target.key,
				signal,
			});
			if (signal.aborted || !sameTimelineObject(target.expect, current))
				return unavailable;
			return previewDescriptor(...args);
		} finally {
			browser?.dispose?.();
		}
	} catch {
		return unavailable;
	}
}
