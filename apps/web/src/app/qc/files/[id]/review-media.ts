import { apiFetch } from "@/lib/api";
import { bindPassiveRequestUrl } from "@/lib/passive-request";

export function reviewMediaPath(
	jobId: string,
	findingId?: string,
	audioStream?: number,
	compare?: string,
) {
	const query = new URLSearchParams();
	if (compare) query.set("compare", compare);
	if (audioStream !== undefined) query.set("audioStream", String(audioStream));
	return `/api/file-qc/jobs/${jobId}${findingId ? `/findings/${findingId}` : ""}/preview${query.size ? `?${query}` : ""}`;
}

function retry(signal: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		signal.throwIfAborted();
		function abort() {
			window.clearTimeout(timer);
			reject(signal.reason);
		}
		const timer = window.setTimeout(() => {
			signal.removeEventListener("abort", abort);
			resolve();
		}, 2_000);
		signal.addEventListener("abort", abort, { once: true });
	});
}

export async function readReviewDescriptor(
	path: string,
	organizationId: string,
	signal: AbortSignal,
) {
	const url = bindPassiveRequestUrl(path, organizationId);
	const deadline = Date.now() + 12 * 60_000;
	while (Date.now() < deadline) {
		signal.throwIfAborted();
		const response = await apiFetch<unknown>(url, {
			signal,
			cache: "no-store",
			headers: { "X-QC-Review": "1" },
		});
		if (
			!response ||
			typeof response !== "object" ||
			!("preparing" in response) ||
			response.preparing !== true
		)
			return response;
		await retry(signal);
	}
	throw new Error("Review preparation timed out");
}
