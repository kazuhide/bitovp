import { bucketAddressing } from "@bitovp/core";
import type { BrowserCredential } from "./factory";
import { UnsupportedBrowseError } from "./types";

/** The object store addressed by a QC read, independent of the credential ID. */
export function fileQcStorageNamespace(
	credential: Pick<BrowserCredential, "provider" | "config">,
): string {
	const { provider, config } = credential;
	const addressing = bucketAddressing(provider, config);
	if (
		!addressing ||
		(addressing.missing && !addressing.awsManaged) ||
		provider === "AWS_S3_ROLE_BASED"
	) {
		throw new UnsupportedBrowseError(
			"File QC requires an object storage credential with a resolved endpoint",
		);
	}
	if (addressing.awsManaged) {
		const prefix = addressing.region.match(
			/^(cn|us-gov|us-iso(?:b|f)?|eu-isoe)-/,
		)?.[1];
		return `s3:${prefix ?? "aws"}`;
	}
	const endpoint = new URL(addressing.origin);
	if (
		endpoint.username ||
		endpoint.password ||
		endpoint.search ||
		endpoint.hash ||
		endpoint.pathname !== "/" ||
		!["https:", "http:"].includes(endpoint.protocol)
	) {
		throw new UnsupportedBrowseError(
			"File QC requires a resolved object storage origin",
		);
	}
	return endpoint.origin;
}
