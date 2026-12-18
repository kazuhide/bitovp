// The selected Lambda runtime supplies AWS SDK v3. Keep calls injectable for offline tests.
export function awsClient(load, name, maxAttempts = 3) {
	let service;
	return async (method, args) => {
		const api = await load();
		service ??= new api[name]({ maxAttempts });
		return service.send(new api[`${method}Command`](args));
	};
}

export const ssm = awsClient(() => import("@aws-sdk/client-ssm"), "SSMClient");
export const ec2 = awsClient(() => import("@aws-sdk/client-ec2"), "EC2Client");
export const sns = awsClient(() => import("@aws-sdk/client-sns"), "SNSClient");

// Only the immutable deployment origin may be reused by a warm Lambda.
// Never cache failed reads, launcher secrets, Watch routes or Watch tokens here.
export function createPublicBaseUrlResolver(env, read) {
	let origin = env.PUBLIC_BASE_URL;
	return async function resolvePublicBaseUrl() {
		if (origin) return origin;
		const Name = env.PUBLIC_BASE_URL_PARAMETER;
		if (!Name) throw new Error("Public endpoint not configured");
		const { Parameter } = await read({ Name, WithDecryption: false });
		const value = Parameter?.Value;
		if (
			typeof value !== "string" ||
			!/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudfront\.net$/.test(
				value,
			)
		)
			throw new Error("Invalid CloudFront endpoint");
		origin = value;
		return origin;
	};
}
