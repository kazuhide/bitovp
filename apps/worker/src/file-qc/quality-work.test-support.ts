import { vi } from "vitest";
import { createLocalVmafResources } from "../vmaf/local-resources";
import type { LocalResources } from "../vmaf/resources";
import { createSharedVmafExecution } from "../vmaf/shared-execution";

export function sharedQualityFixture(readResources: () => LocalResources) {
	const sleep = vi.fn(async () => {
		throw new Error(
			"File QC must return to discovery before waiting for capacity",
		);
	});
	const shared = createSharedVmafExecution({
		hostKey: async () => "a".repeat(64),
		readResources,
		sleep,
		leases: {
			async run(_request, signal, work) {
				return work({
					signal,
					assertOwned: async () => signal.throwIfAborted(),
					fitsHeadroom: async () => true,
				});
			},
		},
	});
	const resources = createLocalVmafResources({
		readResources,
		execute: shared.run,
	});
	return { qualityWork: { run: resources.runCpuWork }, sleep };
}
