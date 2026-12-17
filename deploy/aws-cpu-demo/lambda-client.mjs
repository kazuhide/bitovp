// The selected Lambda runtime supplies AWS SDK v3. Keep calls injectable for offline tests.
export function awsClient(load, name) {
	let service;
	return async (method, args) => {
		const api = await load();
		service ??= new api[name]({ maxAttempts: 3 });
		return service.send(new api[`${method}Command`](args));
	};
}

export const ssm = awsClient(() => import("@aws-sdk/client-ssm"), "SSMClient");
export const ec2 = awsClient(() => import("@aws-sdk/client-ec2"), "EC2Client");
export const sns = awsClient(() => import("@aws-sdk/client-sns"), "SNSClient");
