import { CREDENTIAL_PROVIDER_SHAPES } from "@bitovp/core";
import type { CredentialSummary } from "@bitovp/db";
import { pickByLabel } from "./harness-rails";

export type S3VerificationStorage = {
	s3CredentialLabel: string;
	s3RoleCredentialLabel?: string;
	inputBucket: string;
	outputBucket: string;
	outputPrefixRoot?: string;
	sourceObject: string;
};

export type S3RoleVerificationBinding = {
	roleCredentialId: string;
	observerCredentialId: string;
	inputBucket: string;
	outputBucket: string;
};

function normalizedOutputRoot(root: string): string {
	const value = root.endsWith("/") ? root.slice(0, -1) : root;
	if (
		value
			.split("/")
			.some(
				(segment) =>
					!segment ||
					segment === "." ||
					segment === ".." ||
					/[^a-zA-Z0-9._-]/.test(segment),
			)
	)
		throw new Error(
			"VERIFY_OUTPUT_PREFIX_ROOT must contain clean relative path segments.",
		);
	return value;
}

export function verificationOutputPrefix(root?: string): string {
	return root === undefined
		? "verify/"
		: `${normalizedOutputRoot(root)}/verify/`;
}

/** A scoped installation lists typed assets only within its staged source directory. */
export function verificationAssetPrefix(
	settings: S3VerificationStorage,
	configured?: string,
): string {
	return (
		configured ??
		(settings.outputPrefixRoot === undefined
			? "general/"
			: settings.sourceObject.slice(
					0,
					settings.sourceObject.lastIndexOf("/") + 1,
				))
	);
}

export function s3VerificationStorageEnv(
	env: NodeJS.ProcessEnv = process.env,
): S3VerificationStorage {
	return {
		...(env.VERIFY_OUTPUT_PREFIX_ROOT !== undefined
			? {
					outputPrefixRoot: normalizedOutputRoot(env.VERIFY_OUTPUT_PREFIX_ROOT),
				}
			: {}),
		s3CredentialLabel: env.VERIFY_S3_LABEL ?? "verify-aws",
		s3RoleCredentialLabel: env.VERIFY_S3_ROLE_BASED_LABEL?.trim() || undefined,
		inputBucket: env.VERIFY_S3_INPUT_BUCKET ?? "ap-northeast-1-input",
		outputBucket: env.VERIFY_S3_OUTPUT_BUCKET ?? "ap-northeast-1-output",
		sourceObject:
			env.VERIFY_SOURCE_OBJECT ?? "big_buck_bunny_1080p_h264_short.mov",
	};
}

export function selectS3RoleObserver(
	settings: S3VerificationStorage,
	rows: readonly CredentialSummary[],
	labelPrefix = "verify-",
):
	| { binding: S3RoleVerificationBinding; observer: CredentialSummary }
	| undefined {
	const label = settings.s3RoleCredentialLabel;
	if (!label?.startsWith(labelPrefix)) return undefined;
	const role = pickByLabel(
		rows.filter(
			(row) => row.provider === "AWS_S3_ROLE_BASED" && row.label === label,
		),
		label,
		"S3 role verification credential",
	);
	const observer = pickByLabel(
		rows.filter(
			(row) => row.provider === "AWS_S3" && row.label.startsWith(labelPrefix),
		),
		settings.s3CredentialLabel,
		"S3 verification observer",
	);
	if (
		!role ||
		!observer ||
		!CREDENTIAL_PROVIDER_SHAPES.AWS_S3_ROLE_BASED.config.safeParse(role.config)
			.success
	)
		return undefined;
	return {
		binding: {
			roleCredentialId: role.id,
			observerCredentialId: observer.id,
			inputBucket: settings.inputBucket,
			outputBucket: settings.outputBucket,
		},
		observer,
	};
}
