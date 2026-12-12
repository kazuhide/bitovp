import { S3Client } from "@aws-sdk/client-s3";
import {
	assertStorageEndpointAllowed,
	bucketAddressing,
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

/** Check the same bucket endpoint the S3 SDK will use without making a request. */
export async function assertGenericS3ObjectEndpointAllowed(
	config: Record<string, unknown>,
	bucket: string,
	endpointAllowlist?: readonly string[],
): Promise<void> {
	const addressing = bucketAddressing("GENERIC_S3", config);
	if (!addressing || typeof config.host !== "string")
		throw new Error("Invalid S3 endpoint");
	const check = genericS3HostnameCheck(config.host, { endpointAllowlist });
	if (!check) return;

	const client = new S3Client({
		endpoint: addressing.origin,
		region: addressing.region,
		forcePathStyle: addressing.pathStyle,
	});
	try {
		const [useFips, useDualStack] = await Promise.all([
			client.config.useFipsEndpoint(),
			client.config.useDualstackEndpoint(),
		]);
		const endpoint = client.config.endpointProvider(
			{
				Bucket: bucket,
				Endpoint: addressing.origin,
				ForcePathStyle: addressing.pathStyle,
				Region: addressing.region,
				UseFIPS: useFips,
				UseDualStack: useDualStack,
			},
			{},
		);
		check(endpoint.url.hostname);
	} finally {
		client.destroy();
	}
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
