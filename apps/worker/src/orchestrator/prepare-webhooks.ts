type Target = { encodingJobId: string } | { liveChannelRunId: string };

/** Give short jobs a chance to subscribe before START without making
 * provider notification latency a dependency of the encoding. If the
 * budget expires, the in-flight claim and the registrar still own cleanup.
 */
export async function prepareWebhooks(
	register: (target: Target) => Promise<void>,
	target: Target,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			register(target),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 5000);
			}),
		]);
	} catch {
		console.warn(
			"[webhook-registrar] pre-start registration unavailable, sweep will retry",
		);
	} finally {
		clearTimeout(timer);
	}
}
