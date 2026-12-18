import {
	createHash,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import { readFileSync } from "node:fs";
import {
	createPublicBaseUrlResolver,
	ec2,
	sns,
	ssm,
} from "../lambda-client.mjs";

const ui = readFileSync(new URL("./launcher.html", import.meta.url), "utf8");
const base = "/_launcher";
const cookieName = "__Secure-bitovp-launcher";
const cookieTtl = 4 * 60 * 60;
const safeStop =
	"/opt/bitovp/deploy/aws-cpu-demo/host-scripts/bitovp-aws-safe-stop.sh --poweroff";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function sign(key, text) {
	return createHmac("sha256", key).update(text).digest("hex");
}
function equal(a, b) {
	if (
		!a ||
		!b ||
		a.length !== b.length ||
		!/^[a-f0-9]{64}$/.test(a) ||
		!/^[a-f0-9]{64}$/.test(b)
	)
		return false;
	return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function cookie(value, age) {
	return (
		cookieName +
		"=" +
		value +
		"; Path=" +
		base +
		"; HttpOnly; Secure; SameSite=Strict; Max-Age=" +
		age
	);
}
function validSession(cookies, key, now) {
	const session = cookies
		?.find((c) => c.startsWith(`${cookieName}=`))
		?.slice(cookieName.length + 1);
	if (!session) return false;
	const parts = session.split(".");
	if (parts.length !== 3) return false;
	const [until, nonce, mac] = parts;
	return (
		Number(until) > now &&
		Number(until) <= now + cookieTtl &&
		equal(sign(key, `${until}.${nonce}`), mac)
	);
}

function headers() {
	return {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"referrer-policy": "no-referrer",
		"strict-transport-security": "max-age=31536000",
		"x-frame-options": "DENY",
	};
}
function page() {
	const nonce = randomBytes(18).toString("base64url");
	return {
		statusCode: 200,
		headers: {
			...headers(),
			"content-type": "text/html; charset=utf-8",
			"content-security-policy":
				"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; style-src 'nonce-" +
				nonce +
				"'; script-src 'nonce-" +
				nonce +
				"'",
		},
		body: ui.replaceAll("NONCE_VALUE", nonce),
	};
}
function json(statusCode, data, cookies) {
	return {
		statusCode,
		headers: headers(),
		body: JSON.stringify(data),
		...(cookies ? { cookies } : {}),
	};
}

// Run Command is eventually consistent. Never display command text, arbitrary stdout,
// stack traces, or results for an invocation outside this signed launcher session.
function stopResult(command) {
	const state = command.Status;
	const result = { state };
	try {
		const message = JSON.parse(command.StandardOutputContent);
		if (
			typeof message.code === "string" &&
			/^[A-Z0-9_:-]{1,64}$/.test(message.code)
		)
			result.code = message.code;
		if (Array.isArray(message.blockers)) {
			result.blockers = message.blockers.slice(0, 10).map((item) => {
				const reason = typeof item === "string" ? item : item?.code;
				return typeof reason === "string" &&
					/^[a-zA-Z0-9_ :-]{1,80}$/.test(reason)
					? reason
					: "確認が必要な処理";
			});
		}
	} catch {
		// A command can finish after the instance's shutdown transition.
	}
	return result;
}

export function createHandler({
	env = process.env,
	compute = ec2,
	control = ssm,
	publish = sns,
	health = fetch,
	clock = () => Math.floor(Date.now() / 1000),
} = {}) {
	const app = env.APP_INSTANCE_ID,
		nat = env.NAT_INSTANCE_ID;
	const resolvePublicBaseUrl = createPublicBaseUrlResolver(env, (input) =>
		control("GetParameter", input),
	);
	async function secret(name) {
		const { Parameter } = await control("GetParameter", {
			Name: `/bitovp/${env.TENANT_CODE}/launcher/${name}`,
			WithDecryption: true,
		});
		if (!Parameter?.Value) throw new Error("Secret not ready");
		return Parameter.Value;
	}
	async function state(id) {
		if (!id) return "managed";
		const response = await compute("DescribeInstances", { InstanceIds: [id] });
		const instance = response.Reservations?.[0]?.Instances?.[0];
		if (instance?.InstanceId !== id || !instance.State?.Name)
			throw new Error("No state");
		return instance.State.Name;
	}
	const change = (action, id) =>
		compute(`${action}Instances`, { InstanceIds: [id] });
	async function ensureNat() {
		if (nat && (await state(nat)) === "stopped") await change("Start", nat);
	}
	async function reconcile() {
		if (!nat) return;
		const appState = await state(app);
		if (["running", "pending"].includes(appState)) return ensureNat();
		if (
			appState === "stopped" &&
			(await state(nat)) === "running" &&
			(await state(app)) === "stopped"
		) {
			await change("Stop", nat);
			// If restarting raced StopInstances, recover now when possible. The scheduled
			// pass also handles missed transitions and a NAT still in the stopping state.
			if (["running", "pending"].includes(await state(app))) await ensureNat();
		}
	}
	async function stop() {
		const { Command } = await control("SendCommand", {
			DocumentName: "AWS-RunShellScript",
			InstanceIds: [app],
			Parameters: {
				commands: [`cd /opt/bitovp && exec ${safeStop}`],
				executionTimeout: ["600"],
			},
			TimeoutSeconds: 60,
		});
		if (!Command?.CommandId || !uuid.test(Command.CommandId))
			throw new Error("Stop was not acknowledged");
		return Command.CommandId;
	}
	async function automation(event) {
		if (event.action === "nightly-stop") {
			if ((await state(app)) === "running") await stop();
		} else if (
			event.action === "reconcile" ||
			(event.source === "aws.ec2" &&
				event["detail-type"] === "EC2 Instance State-change Notification" &&
				event.detail?.["instance-id"] === app &&
				["pending", "stopped"].includes(event.detail?.state))
		) {
			await reconcile();
		}
	}
	async function request(event) {
		const method = event.requestContext.http.method;
		const path = event.rawPath;
		if (
			(path === base || path === `${base}/`) &&
			["GET", "HEAD"].includes(method)
		)
			return page();
		if (
			method === "POST" &&
			(event.headers?.origin !== (await resolvePublicBaseUrl()) ||
				!/^application\/json(;|$)/i.test(
					event.headers?.["content-type"] ?? "",
				) ||
				!event.body ||
				event.body.length > 512 ||
				event.isBase64Encoded)
		)
			return json(403, {});
		const key = await secret("cookie-signing-key");
		if (method === "POST" && path === `${base}/login`) {
			let code;
			try {
				code = JSON.parse(event.body).code;
			} catch {
				return json(400, {});
			}
			if (
				typeof code !== "string" ||
				!equal(
					createHash("sha256").update(code).digest("hex"),
					await secret("access-code-hash"),
				)
			) {
				return json(401, {});
			}
			const body = `${clock() + cookieTtl}.${randomBytes(16).toString("base64url")}`;
			return json(200, {}, [cookie(`${body}.${sign(key, body)}`, cookieTtl)]);
		}
		if (!validSession(event.cookies, key, clock())) return json(401, {});
		if (method === "POST" && path === `${base}/logout`)
			return json(200, {}, [cookie("", 0)]);
		if (method === "POST" && path === `${base}/start`) {
			const current = await state(app);
			if (!["stopped", "pending", "running"].includes(current))
				return json(409, {});
			await ensureNat();
			if (current === "stopped") await change("Start", app);
			return json(202, { starting: true });
		}
		const ticket = (id) =>
			sign(
				key,
				"stop:" +
					app +
					":" +
					id +
					":" +
					event.cookies.find((c) => c.startsWith(`${cookieName}=`)),
			);
		if (method === "POST" && path === `${base}/stop`) {
			if ((await state(app)) !== "running") return json(409, {});
			const commandId = await stop();
			return json(202, { commandId, proof: ticket(commandId) });
		}
		if (method !== "GET" || path !== `${base}/status`) return json(404, {});
		const params = event.queryStringParameters ?? {};
		if (
			params.commandId &&
			(!uuid.test(params.commandId) ||
				!equal(ticket(params.commandId), event.headers?.["x-stop-proof"]))
		)
			return json(403, {});
		const [appState, natState] = await Promise.all([state(app), state(nat)]);
		const answer = {
			app: appState,
			nat: natState,
			healthy: false,
			tenant: env.TENANT_CODE,
		};
		if (params.commandId) {
			try {
				answer.command = stopResult(
					await control("GetCommandInvocation", {
						CommandId: params.commandId,
						InstanceId: app,
					}),
				);
			} catch (error) {
				if (error.name !== "InvocationDoesNotExist") throw error;
				answer.command = { state: "Pending" };
			}
		}
		if (appState === "running") {
			// Endpoint configuration errors are HTTP 503, not a negative health probe.
			const origin = await resolvePublicBaseUrl();
			try {
				const result = await health(`${origin}/api/health`, {
					headers: { "x-bitovp-launcher-probe": "1" },
					signal: AbortSignal.timeout(3500),
					redirect: "error",
				});
				// A Web-only response (including an old origin during rollout) is insufficient.
				answer.healthy =
					result.status === 200 &&
					result.headers.get("x-bitovp-launcher-ready") === "1";
				await result.body?.cancel();
			} catch {
				// Running does not imply the application is healthy.
			}
		}
		return json(200, answer);
	}
	return async (event) => {
		if (event.requestContext?.http) {
			try {
				return await request(event);
			} catch {
				return json(503, {});
			}
		}
		try {
			await automation(event);
		} catch {
			if (env.TOPIC_ARN)
				await publish("Publish", {
					TopicArn: env.TOPIC_ARN,
					Message:
						env.TENANT_CODE +
						" の自動停止または NAT の照合に失敗しました。状態を確認してください。",
				});
			throw new Error("Automation failed");
		}
	};
}

export const handler = createHandler();
