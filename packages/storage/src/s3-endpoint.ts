import type { S3Client } from "@aws-sdk/client-s3";
import {
	assertStorageEndpointAllowed,
	parseStorageEndpointAllowlist,
} from "@bitovp/core";

export type S3HostnameCheck = (hostname: string) => void;

export function genericS3HostnameCheck(
	host: string,
	options: {
		endpointAllowlist?: readonly string[] | undefined;
		onWarning?: (message: string) => void;
	},
): S3HostnameCheck | undefined {
	const allowed =
		options.endpointAllowlist ??
		parseStorageEndpointAllowlist(process.env.STORAGE_ENDPOINT_ALLOWED_HOSTS);
	assertStorageEndpointAllowed(host, allowed, options.onWarning ?? (() => {}));
	if (allowed.length === 0) return undefined;
	return (hostname) =>
		assertStorageEndpointAllowed(hostname, allowed, () => {});
}

export function addS3HostnameCheck(
	client: S3Client,
	check: S3HostnameCheck | undefined,
): void {
	if (!check) return;
	client.middlewareStack.add(
		(next) => async (args) => {
			// The SDK applies virtual-host addressing during serialization. Check the
			// final hostname on the request rather than predicting its bucket rules.
			const { hostname } = args.request as { hostname?: string };
			if (!hostname) throw new Error("S3 request has no resolved hostname");
			check(hostname);
			return next(args);
		},
		{
			step: "finalizeRequest",
			priority: "low",
			name: "checkS3StorageHostname",
		},
	);
}
