import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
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
	target: { bucket: string; key: string },
	endpointAllowlist?: readonly string[],
): Promise<void> {
	const addressing = bucketAddressing("GENERIC_S3", config);
	if (!addressing || typeof config.host !== "string")
		throw new Error("Invalid S3 endpoint");
	const check = genericS3HostnameCheck(config.host, { endpointAllowlist });
	if (!check) return;

	const checked = new Error("S3 object endpoint checked locally");
	const client = new S3Client({
		endpoint: addressing.origin,
		region: addressing.region,
		forcePathStyle: addressing.pathStyle,
		// The real GET preprocessing can change the addressing style. Resolve
		// it with the normal command but keep both identity and transport local.
		defaultsMode: "standard",
		credentials: { accessKeyId: "offline", secretAccessKey: "offline" },
		disableS3ExpressSessionAuth: true,
		maxAttempts: 1,
		requestHandler: {
			async handle({ hostname }: { hostname: string }) {
				if (!hostname) throw new Error("S3 request has no resolved hostname");
				check(hostname);
				throw checked;
			},
		},
	});
	try {
		await client.send(
			new GetObjectCommand({ Bucket: target.bucket, Key: target.key }),
		);
		throw new Error("S3 request bypassed the endpoint check");
	} catch (error) {
		if (error !== checked) throw error;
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
