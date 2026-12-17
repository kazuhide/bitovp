import { createHash, randomBytes } from "node:crypto";
import { ec2, ssm } from "../lambda-client.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A crash between writes must not produce an access code with a different hash on retry.
// Stage only during explicit rotation. Clean up even on duplicate Update after a completed rotation.
export function secretsStore(tenant, call = ssm) {
	const base = `/bitovp/${tenant}`;
	const path = (name) => `${base}/${name}`;
	async function get(name) {
		try {
			const { Parameter } = await call("GetParameter", {
				Name: path(name),
				WithDecryption: true,
			});
			if (!Parameter?.Value) throw new Error("Parameter empty");
			return Parameter.Value;
		} catch (err) {
			if (err.name === "ParameterNotFound") return undefined;
			throw err;
		}
	}
	async function put(name, value, overwrite) {
		await call("PutParameter", {
			Name: path(name),
			Type: "SecureString",
			Value: value,
			Overwrite: overwrite,
		});
		return value;
	}
	async function remove(name) {
		try {
			await call("DeleteParameter", { Name: path(name) });
		} catch (err) {
			if (err.name !== "ParameterNotFound") throw err;
		}
	}
	const origin = "bootstrap/origin-verify",
		signing = "launcher/cookie-signing-key";
	const initial = "launcher/initial-access-code",
		hash = "launcher/access-code-hash";
	const marker = "bootstrap/rotation-id";
	const random = (n) => randomBytes(n).toString("base64url");
	async function ensure(name, value) {
		const old = await get(name);
		if (old) return old;
		try {
			return await put(name, value, false);
		} catch (err) {
			if (err.name !== "ParameterAlreadyExists") throw err;
			const stored = await get(name);
			if (!stored) throw err;
			return stored;
		}
	}
	return {
		async create() {
			const verify = await ensure(origin, random(32));
			await ensure(signing, random(32));
			if (!(await get(hash)))
				await ensure(hash, digest(await ensure(initial, random(18))));
			return verify;
		},
		async update(event) {
			const version = event.ResourceProperties.RotateSecretsVersion;
			if (version !== event.OldResourceProperties?.RotateSecretsVersion) {
				const request = digest(`${event.StackId}/${event.RequestId}`);
				const staging = `bootstrap/rotation-${request}`;
				if ((await get(marker)) !== request) {
					const next = JSON.parse(
						await ensure(
							staging,
							JSON.stringify({
								code: random(18),
								signing: random(32),
								verify: random(32),
							}),
						),
					);
					await put(initial, next.code, true);
					await put(hash, digest(next.code), true);
					await put(signing, next.signing, true);
					await put(origin, next.verify, true);
					await put(marker, request, true);
				}
				await remove(staging);
			}
			const verify = await get(origin);
			if (!verify || !(await get(hash)) || !(await get(signing)))
				throw new Error("Bootstrap is incomplete");
			return verify;
		},
		async clear() {
			for (const root of ["bootstrap", "launcher", "watch-routes"]) {
				// Collect all pages before deleting, since deletion may invalidate the cursor.
				let NextToken;
				const names = [];
				do {
					const page = await call("GetParametersByPath", {
						Path: path(root),
						Recursive: true,
						WithDecryption: false,
						NextToken,
					});
					for (const item of page.Parameters ?? []) {
						if (!item.Name?.startsWith(`${path(root)}/`))
							throw new Error("Unexpected parameter");
						names.push(item.Name);
					}
					NextToken = page.NextToken;
				} while (NextToken);
				for (let i = 0; i < names.length; i += 10) {
					const Names = names.slice(i, i + 10);
					const result = await call("DeleteParameters", { Names });
					if (result.InvalidParameters?.length) {
						for (const name of result.InvalidParameters) {
							if (!Names.includes(name))
								throw new Error("Unexpected parameter");
							await remove(name.slice(base.length + 1));
						}
					}
				}
			}
		},
	};
}

export function resourceHandler({
	call = ec2,
	params = ssm,
	wait = sleep,
	tenant = process.env.TENANT_CODE,
} = {}) {
	return async (event) => {
		const props = event.ResourceProperties;
		const deleting = event.RequestType === "Delete";
		if (!/^(dev|t)[0-9]{2,6}$/.test(tenant)) throw new Error("Invalid tenant");
		switch (event.ResourceType) {
			case "Custom::BitovpSecrets": {
				const store = secretsStore(tenant, params);
				if (deleting) {
					await store.clear();
					return {};
				}
				const OriginVerify =
					event.RequestType === "Create"
						? await store.create()
						: await store.update(event);
				return { OriginVerify };
			}
			case "Custom::BitovpAvailabilityZone": {
				if (deleting) return {};
				const { AvailabilityZones } = await call("DescribeAvailabilityZones", {
					ZoneNames: [props.AvailabilityZone],
				});
				const zone = AvailabilityZones?.[0];
				if (
					zone?.State !== "available" ||
					zone.ZoneType !== "availability-zone" ||
					!zone.ZoneId ||
					zone.ZoneId === "apne1-az3" ||
					zone.RegionName !== "ap-northeast-1"
				)
					throw new Error("Unsupported Tokyo zone");
				return { Zone: zone.ZoneName };
			}
			case "Custom::BitovpOriginGroup": {
				if (deleting) return {};
				for (let attempt = 0; attempt < 30; attempt++) {
					const { SecurityGroups } = await call("DescribeSecurityGroups", {
						Filters: [
							{ Name: "vpc-id", Values: [props.VpcId] },
							{
								Name: "group-name",
								Values: ["CloudFront-VPCOrigins-Service-SG*"],
							},
						],
					});
					const groups =
						SecurityGroups?.filter(
							(sg) =>
								sg.VpcId === props.VpcId &&
								sg.GroupId &&
								sg.GroupName?.startsWith("CloudFront-VPCOrigins-Service-SG"),
						) ?? [];
					if (groups.length === 1)
						return { SecurityGroupId: groups[0].GroupId };
					if (groups.length > 1)
						throw new Error("Ambiguous managed service group");
					await wait(2000);
				}
				throw new Error("Managed service group unavailable");
			}
			default:
				throw new Error("Unsupported resource");
		}
	};
}

export function createHandler(run = resourceHandler(), reply = fetch) {
	return async (event) => {
		const response = {
			StackId: event.StackId,
			RequestId: event.RequestId,
			LogicalResourceId: event.LogicalResourceId,
			PhysicalResourceId:
				event.PhysicalResourceId ??
				digest(`${event.StackId}/${event.LogicalResourceId}`),
			NoEcho: event.ResourceType === "Custom::BitovpSecrets",
		};
		try {
			response.Data = await run(event);
			response.Status = "SUCCESS";
		} catch (err) {
			response.Status = "FAILED";
			response.Reason =
				"Provisioning failed for " +
				event.LogicalResourceId +
				" (" +
				err.name +
				")";
		}
		// Never log ResponseURL, ResourceProperties, parameters or the response body.
		try {
			const result = await reply(event.ResponseURL, {
				method: "PUT",
				headers: { "Content-Type": "" },
				body: JSON.stringify(response),
				signal: AbortSignal.timeout(15000),
			});
			if (!result.ok) throw new Error("CloudFormation response rejected");
		} catch {
			throw new Error("CloudFormation response could not be delivered");
		}
	};
}

export const handler = createHandler();
