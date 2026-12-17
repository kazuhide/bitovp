import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Script } from "node:vm";
import { createHandler } from "./index.mjs";

const env = {
	TENANT_CODE: "dev01",
	PUBLIC_BASE_URL: "https://dev01.eval.example.org",
	APP_INSTANCE_ID: "app",
	NAT_INSTANCE_ID: "nat",
	TOPIC_ARN: "alerts",
};
const commandId = "51cab0de-0403-4479-9eae-8fc88450f8f8";
function request(action, cookie, body) {
	return {
		rawPath: `/_launcher${action}`,
		requestContext: { http: { method: body ? "POST" : "GET" } },
		headers: {
			"content-type": "application/json",
			origin: env.PUBLIC_BASE_URL,
		},
		cookies: cookie ? [cookie] : [],
		body: JSON.stringify(body),
	};
}
function system(overrides = {}) {
	const calls = [];
	const state = { app: "stopped", nat: "stopped" };
	const now = { value: 123400 };
	const compute = async (method, { InstanceIds: [id] }) => {
		calls.push([method, id]);
		if (method === "DescribeInstances")
			return {
				Reservations: [
					{ Instances: [{ State: { Name: state[id] }, InstanceId: id }] },
				],
			};
		state[id] = method === "StartInstances" ? "pending" : "stopping";
		return {};
	};
	const control = async (method, args) => {
		calls.push([method, args]);
		if (method === "GetParameter") {
			const field = args.Name.slice("/bitovp/dev01/launcher/".length);
			assert.equal(args.WithDecryption, true);
			assert.ok(["access-code-hash", "cookie-signing-key"].includes(field));
			return {
				Parameter: {
					Value:
						field === "access-code-hash"
							? createHash("sha256").update("good").digest("hex")
							: "key",
				},
			};
		}
		if (method === "SendCommand") return { Command: { CommandId: commandId } };
		if (method === "GetCommandInvocation")
			return {
				Status: "Failed",
				StandardOutputContent: JSON.stringify({
					code: "ACTIVE_WORK",
					blockers: ["EncodingJob"],
					private: "omit",
				}),
			};
		throw new Error(method);
	};
	const handle = createHandler({
		env,
		clock: () => now.value,
		compute,
		control,
		publish: async (...args) => calls.push(args),
		health: async (url, { headers }) => {
			assert.equal(url, `${env.PUBLIC_BASE_URL}/api/health`);
			assert.equal(headers["x-bitovp-launcher-probe"], "1");
			return new Response(null, {
				headers: { "x-bitovp-launcher-ready": "1" },
			});
		},
		...overrides,
	});
	const login = async () => {
		const response = await handle(request("/login", null, { code: "good" }));
		assert.equal(response.statusCode, 200);
		assert.match(
			response.cookies[0],
			/Path=\/_launcher; HttpOnly; Secure; SameSite=Strict; Max-Age=14400/,
		);
		return response.cookies[0].split(";")[0];
	};
	return { handle, login, calls, state, now };
}
test("launcher has nonce-only content and hashes the exact request payload", async () => {
	const { handle } = system();
	for (const path of ["", "/"]) {
		const { statusCode, headers, body } = await handle(request(path));
		assert.equal(statusCode, 200);
		const nonce = body.match(/<script nonce="([^"]+)">/)[1];
		assert.ok(headers["content-security-policy"].includes(`'nonce-${nonce}'`));
		assert.ok(!body.includes("NONCE_VALUE"));
		assert.equal(headers["cache-control"], "no-store");
		const script = body.match(/<script [^>]*>(.*?)<\/script>/s)[1];
		assert.doesNotThrow(() => new Script(script));
		assert.match(script, /crypto\.subtle\.digest\("SHA-256", bytes\)/);
		assert.match(script, /x-amz-content-sha256/);
	}
});
test("login rejects wrong code and origins; expired or altered cookies cannot trigger actions", async () => {
	const { handle, login, calls, now } = system();
	assert.equal(
		(await handle(request("/login", null, { code: "bad" }))).statusCode,
		401,
	);
	const cookie = await login();
	const invalid = request("/start", cookie, {});
	invalid.headers.origin = "https://other.example";
	assert.equal((await handle(invalid)).statusCode, 403);
	assert.equal(
		(await handle(request("/stop", `${cookie}A`, {}))).statusCode,
		401,
	);
	const logout = await handle(request("/logout", cookie, {}));
	assert.match(logout.cookies[0], /Max-Age=0/);
	now.value += 4 * 3600;
	assert.equal((await handle(request("/start", cookie, {}))).statusCode, 401);
	assert.ok(
		!calls.some(([m]) => m === "StartInstances" || m === "SendCommand"),
	);
});
test("202 start orders NAT first, polls until HTTP healthy and never checks health when stopped", async () => {
	let probes = 0;
	const { handle, login, calls, state } = system({
		health: async (url, { headers }) => {
			probes++;
			if (
				url !== `${env.PUBLIC_BASE_URL}/api/health` ||
				headers["x-bitovp-launcher-probe"] !== "1"
			)
				return new Response(null);
			return new Response(null, {
				status: probes === 1 ? 503 : 200,
				headers: probes === 2 ? {} : { "x-bitovp-launcher-ready": "1" },
			});
		},
	});
	const cookie = await login();
	const status = async () =>
		JSON.parse((await handle(request("/status", cookie))).body);
	assert.equal((await status()).healthy, false);
	assert.equal((await handle(request("/start", cookie, {}))).statusCode, 202);
	assert.deepEqual(
		calls.filter(([m]) => m === "StartInstances").map(([, id]) => id),
		["nat", "app"],
	);
	assert.equal((await status()).app, "pending");
	assert.equal(probes, 0);
	state.app = "running";
	assert.equal((await status()).healthy, false); // Drain or stale holder.
	assert.equal((await status()).healthy, false); // HTTP 200 from a Web-only origin.
	assert.equal((await status()).healthy, true);
});
test("202 stop returns before command completion; proof binds status to its session", async () => {
	const { handle, login, calls, state } = system();
	state.app = "running";
	const cookie = await login();
	const response = await handle(request("/stop", cookie, {}));
	assert.equal(response.statusCode, 202);
	const ticket = JSON.parse(response.body);
	assert.equal(ticket.commandId, commandId);
	assert.ok(
		!calls.some(([m]) => m === "GetCommandInvocation" || m === "StopInstances"),
	);
	const send = calls.find(([m]) => m === "SendCommand")[1];
	assert.deepEqual(send.InstanceIds, ["app"]);
	assert.equal(send.DocumentName, "AWS-RunShellScript");
	assert.match(
		send.Parameters.commands[0],
		/bitovp-aws-safe-stop\.sh --poweroff$/,
	);
	const poll = request("/status", cookie);
	poll.queryStringParameters = { commandId };
	assert.equal((await handle(poll)).statusCode, 403);
	poll.headers["x-stop-proof"] = ticket.proof;
	assert.equal(
		(await handle({ ...poll, cookies: [await login()] })).statusCode,
		403,
	);
	const data = JSON.parse((await handle(poll)).body);
	assert.deepEqual(data.command, {
		state: "Failed",
		code: "ACTIVE_WORK",
		blockers: ["EncodingJob"],
	});
});
test("read-after-send lag is pending rather than command failure", async () => {
	const initial = system();
	const result = system({
		control: async (method) => {
			if (method === "GetParameter") return { Parameter: { Value: "key" } };
			if (method === "SendCommand")
				return { Command: { CommandId: commandId } };
			throw Object.assign(new Error(), { name: "InvocationDoesNotExist" });
		},
	});
	result.state.app = "running";
	const cookie = await initial.login();
	const ticket = JSON.parse(
		(await result.handle(request("/stop", cookie, {}))).body,
	);
	const poll = request("/status", cookie);
	poll.headers["x-stop-proof"] = ticket.proof;
	poll.queryStringParameters = { commandId };
	assert.equal(
		JSON.parse((await result.handle(poll)).body).command.state,
		"Pending",
	);
});
test("reconciliation is idempotent and changes NAT only for a stable app state (all 16 combinations)", async () => {
	const states = ["stopped", "stopping", "pending", "running"];
	for (const app of states)
		for (const nat of states) {
			const { handle, calls, state } = system();
			Object.assign(state, { app, nat });
			for (let i = 0; i < 2; i++) await handle({ action: "reconcile" });
			const changes = calls.filter(
				([method]) => method !== "DescribeInstances",
			);
			const expected =
				app === "stopped" && nat === "running"
					? [["StopInstances", "nat"]]
					: ["pending", "running"].includes(app) && nat === "stopped"
						? [["StartInstances", "nat"]]
						: [];
			assert.deepEqual(changes, expected);
		}
});
test("stopped event rechecks the app immediately after NAT stop and restarts it when possible", async () => {
	const ops = [];
	let stopping = false;
	const { handle } = system({
		compute: async (method, { InstanceIds: [id] }) => {
			ops.push(`${method} ${id}`);
			if (method === "StopInstances") stopping = true;
			const active = stopping ? id === "app" : id === "nat";
			return {
				Reservations: [
					{
						Instances: [
							{
								InstanceId: id,
								State: { Name: active ? "running" : "stopped" },
							},
						],
					},
				],
			};
		},
	});
	const event = {
		source: "aws.ec2",
		"detail-type": "EC2 Instance State-change Notification",
		detail: { state: "stopped", "instance-id": "app" },
	};
	await handle({
		...event,
		detail: { ...event.detail, "instance-id": "other" },
	});
	assert.equal(ops.length, 0);
	await handle(event);
	assert.deepEqual(ops.slice(-4), [
		"StopInstances nat",
		"DescribeInstances app",
		"DescribeInstances nat",
		"StartInstances nat",
	]);
});
test("pending event starts NAT; nightly stop uses the same safe path even for a managed gateway", async () => {
	const pending = system();
	pending.state.app = "pending";
	await pending.handle({
		source: "aws.ec2",
		"detail-type": "EC2 Instance State-change Notification",
		detail: { state: "pending", "instance-id": "app" },
	});
	assert.equal(pending.state.nat, "pending");
	const { handle, state, calls } = system({
		env: { ...env, NAT_INSTANCE_ID: "" },
	});
	state.app = "running";
	await handle({ action: "reconcile" });
	await handle({ action: "nightly-stop" });
	assert.deepEqual(
		calls.map(([m]) => m),
		["DescribeInstances", "SendCommand"],
	);
});
