import "server-only";
import { version } from "../../../package.json";

/** Public identity of this Web process only, not other services or encoders. */
export type WebBuildInfo = {
	version: string;
	commit: string | null;
	previousCommit?: string;
	deployedAt?: string;
};

/** Read inside a dynamic server page, never at module initialization. */
export function getWebBuildInfo(): WebBuildInfo {
	const commit = process.env.BITOVP_COMMIT;
	const previous = process.env.BITOVP_PREVIOUS_COMMIT;
	const epoch = process.env.BITOVP_DEPLOYED_AT;
	const current =
		commit?.length === 40 && /^[0-9a-f]{40}$/i.test(commit) ? commit : null;
	return {
		version,
		commit: current,
		...(current &&
		previous &&
		previous !== current &&
		/^[0-9a-f]{40}$/i.test(previous)
			? { previousCommit: previous }
			: {}),
		...(current && epoch && /^[1-9][0-9]{9}$/.test(epoch)
			? { deployedAt: new Date(Number(epoch) * 1000).toISOString() }
			: {}),
	};
}
