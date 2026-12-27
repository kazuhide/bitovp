import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const here = import.meta.dirname;
const repo = resolve(here, "../..");
const webRequire = createRequire(join(repo, "apps/web/package.json"));
const { loadAuthConfig } = webRequire("tsx/cjs/api").require(
	"../../apps/web/src/lib/auth/config.ts",
	import.meta.url,
);

const cpu = {
	BITOVP_LOCAL_GPU_ENABLED: "false",
	VMAF_QUEUE_OWNER: "worker",
	VMAF_DECODE_BACKEND: "cpu",
	VMAF_SCORING_BACKEND: "cpu",
	VMAF_NATIVE_PATH: "",
	BITOVP_AVC_ENCODER: "",
	BITOVP_VAAPI_DEVICE: "",
	BITOVP_LOCAL_SEMANTIC_ENABLED: "0",
	NVIDIA_VISIBLE_DEVICES: "void",
};
const stale = {
	BITOVP_LOCAL_GPU_ENABLED: "true",
	VMAF_QUEUE_OWNER: "dedicated",
	VMAF_DECODE_BACKEND: "cuda",
	VMAF_SCORING_BACKEND: "cuda",
	VMAF_NATIVE_PATH: "/native",
	BITOVP_AVC_ENCODER: "h264_nvenc",
	BITOVP_VAAPI_DEVICE: "/dev/dri/renderD128",
	BITOVP_LOCAL_SEMANTIC_ENABLED: "1",
	NVIDIA_VISIBLE_DEVICES: "all",
	AUTH_MODE: "none",
	AUTH_ALLOW_INSECURE_HTTP: "true",
	ALLOWED_ORIGIN_HOSTS: "unrelated.example",
	TRUSTED_PROXY_CIDRS: "0.0.0.0/0",
	TRUSTED_PROXY_HOPS: "9",
	INGRESS_ORIGIN_URL: "http://other:3000",
	INGRESS_QUICKTUNNEL_METRICS_URL: "http://other:20241",
};
const lanSettings = {
	LAN_BIND_IP: "192.168.1.50",
	LAN_HOST: "bitovp.lan",
	LAN_ALLOWED_CIDRS: "192.168.1.0/24,10.0.0.0/8",
	LAN_ACL_DIRECTIVES: "allow 192.168.1.0/24; allow 10.0.0.0/8; deny all;",
	LAN_TRUSTED_PROXY_CIDRS: "172.31.0.10/32",
	PUBLIC_BASE_URL: "https://bitovp.lan:8443",
};

// Use the verified-images.mjs output format with synthetic manifest identities.
// This gate exercises Compose merge semantics, never a pull or a publication.
const webImage = `ghcr.io/kazuhide/bitovp-web@sha256:${"1".repeat(64)}`;
const workerImage = `ghcr.io/kazuhide/bitovp-worker@sha256:${"2".repeat(64)}`;
function override(platform) {
	return (
		"services:\n" +
		Object.entries({ web: webImage, worker: workerImage, migrate: workerImage })
			.map(
				([service, image]) =>
					`  ${service}:\n    build: !reset null\n    platform: ${platform}\n    image: ${image}\n`,
			)
			.join("")
	);
}

// Keep both env files and all Compose interpolation independent of the checkout.
// Only the Docker CLI is required. Neither config invocation contacts the daemon.
function project(
	t,
	{ lan = false, tunnel = false, platform, settings = {} } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "bitovp-compose-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const name = `bitovp-local-${randomBytes(4).toString("hex")}`;
	const envFile = join(dir, ".env");
	const env = {
		...stale,
		COMPOSE_PROJECT_NAME: name,
		COMPOSE_DATABASE_URL:
			"postgresql://bitovp_runtime:runtime-only@postgres:5432/bitovp",
		AUTH_SESSION_SECRET: randomBytes(48).toString("base64"),
		...(tunnel ? { INGRESS_MODE: "quick-tunnel" } : {}),
		...(lan ? lanSettings : { PUBLIC_BASE_URL: "http://localhost:3000" }),
		...(lan && tunnel
			? { LAN_TRUSTED_PROXY_CIDRS: "172.31.0.10/32,172.31.0.11/32" }
			: {}),
		...settings,
	};
	writeFileSync(
		envFile,
		Object.entries(env)
			.map(([k, v]) => `${k}=${v}\n`)
			.join(""),
		{ mode: 0o600 },
	);
	writeFileSync(
		join(dir, ".env.migrate"),
		"POSTGRES_USER=bitovp\nPOSTGRES_PASSWORD=admin-only\nPOSTGRES_DB=bitovp\n" +
			"MIGRATION_DATABASE_URL=postgresql://bitovp:admin-only@postgres:5432/bitovp\n" +
			"COMPOSE_MIGRATION_DATABASE_URL=postgresql://bitovp:admin-only@postgres:5432/bitovp\n" +
			"RUNTIME_DATABASE_ROLE=bitovp_runtime\nRUNTIME_DATABASE_PASSWORD=runtime-only\n",
		{ mode: 0o600 },
	);
	const files = [
		join(repo, "docker-compose.yml"),
		join(here, "docker-compose.local-cpu.yml"),
	];
	if (lan) files.push(join(here, "docker-compose.lan-tls.yml"));
	if (platform) {
		const path = join(dir, "verified-images.yml");
		writeFileSync(path, override(platform));
		files.push(path);
	}
	function config(...args) {
		return execFileSync(
			"docker",
			[
				"compose",
				"--project-directory",
				dir,
				"--env-file",
				envFile,
				...files.flatMap((path) => ["-f", path]),
				...(tunnel ? ["--profile", "quick-tunnel"] : []),
				"config",
				...args,
			],
			{
				cwd: dir,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 15000,
				env: {
					PATH: process.env.PATH,
					HOME: process.env.HOME,
					USERPROFILE: process.env.USERPROFILE,
					SystemRoot: process.env.SystemRoot,
					...stale,
				},
			},
		);
	}
	return {
		name,
		env,
		config,
		read: () => JSON.parse(config("--format", "json")),
	};
}

function checkApplication(services, env, lan, tunnel, platform) {
	const { web, worker, migrate } = services;
	const url = lan
		? env.PUBLIC_BASE_URL
		: `http://localhost:${env.WEB_PORT ?? 3100}`;
	for (const service of [web, worker]) {
		assert.partialDeepStrictEqual(service.environment, {
			...cpu,
			AUTH_MODE: "users",
			PUBLIC_BASE_URL: url,
			INGRESS_MODE: tunnel ? "quick-tunnel" : "none",
			INGRESS_QUICKTUNNEL_METRICS_URL: "http://ingress:20241/quicktunnel",
			DATABASE_URL: env.COMPOSE_DATABASE_URL,
			REDIS_URL: "redis://redis:6379",
		});
		assert.doesNotMatch(
			JSON.stringify(service.environment),
			/admin-only|RUNTIME_DATABASE_PASSWORD|MIGRATION_DATABASE_URL/,
		);
		assert.equal(
			service.depends_on.migrate.condition,
			"service_completed_successfully",
		);
		assert.equal(service.depends_on.postgres.condition, "service_healthy");
		assert.equal(service.depends_on.redis.condition, "service_healthy");
		assert.ok(service.healthcheck.test.length);
	}
	assert.partialDeepStrictEqual(web, {
		init: true,
		working_dir: "/app/apps/web",
		command: ["node", "--import", "tsx", "runtime/ingress.ts"],
		environment: {
			AUTH_ALLOW_INSECURE_HTTP: lan ? "" : "true",
			ALLOWED_ORIGIN_HOSTS: `${lan ? "bitovp.lan," : ""}web,localhost,127.0.0.1`,
			TRUSTED_PROXY_HOPS: lan ? "1" : "0",
			TRUSTED_PROXY_CIDRS: lan ? env.LAN_TRUSTED_PROXY_CIDRS : "",
		},
	});
	const auth = loadAuthConfig(web.environment);
	assert.equal(auth.ok, true);
	assert.equal(auth.settings.mode, "users");
	assert.equal(auth.settings.sessionSecret, env.AUTH_SESSION_SECRET);
	assert.equal(
		loadAuthConfig({ ...web.environment, AUTH_SESSION_SECRET: "" }).ok,
		false,
	);
	if (lan)
		assert.equal(
			loadAuthConfig({
				...web.environment,
				PUBLIC_BASE_URL: "http://bitovp.lan",
			}).ok,
			false,
		);
	assert.equal(worker.init, true);
	assert.match(worker.stop_grace_period, /^(2m0s|120s)$/);
	assert.equal(worker.environment.VERIFY_RUN_ROOT, "/verify-runs");
	assert.equal(
		worker.depends_on["report-init"].condition,
		"service_completed_successfully",
	);
	assert.deepEqual(
		worker.volumes.map((v) => [v.type, v.source, v.target]).sort(),
		[
			["volume", "file-qc-scratch", "/file-qc-scratch"],
			["volume", "input-previews", "/vod-input-previews"],
			["volume", "reports", "/verify-runs"],
		],
	);
	const reports = services["report-init"];
	assert.equal(reports.image, services.redis.image);
	assert.equal(reports.user, "0:0");
	assert.deepEqual(reports.entrypoint, ["chown", "1000:1000", "/verify-runs"]);
	assert.equal(reports.volumes[0].source, "reports");
	assert.equal(reports.volumes[0].target, "/verify-runs");
	assert.equal(reports.restart, "no");
	assert.equal(Number(reports.mem_limit), 64 * 1024 ** 2);
	assert.equal(migrate.environment.RUNTIME_DATABASE_ROLE, "bitovp_runtime");
	assert.equal(
		new URL(migrate.environment.MIGRATION_DATABASE_URL).username,
		"bitovp",
	);
	assert.deepEqual(migrate.tmpfs, ["/tmp:rw,nosuid,nodev,size=128m"]);
	assert.deepEqual(migrate.command.slice(0, 2), ["sh", "-ec"]);
	assert.match(
		migrate.command[2],
		/db:runtime:prepare --admin-env \/tmp\/admin\.env --app-env \/tmp\/runtime\.env\nexec pnpm --filter @bitovp\/db db:migrate:deploy/,
	);
	for (const [service, image] of [
		[web, webImage],
		[worker, workerImage],
		[migrate, workerImage],
	]) {
		if (platform) {
			assert.equal(service.build, undefined);
			assert.equal(service.image, image);
			assert.equal(service.platform, platform);
		} else {
			assert.equal(
				service.build.dockerfile,
				service === web ? "Dockerfile.web" : "Dockerfile",
			);
			assert.equal(service.platform, undefined);
		}
	}
}

function checkNetwork({ services, networks }, env, lan, tunnel) {
	// Permit exactly one published listener across all services, including
	// optional profiles. LAN clients must have no alternate path to port 3100.
	const ports = Object.entries(services).flatMap(([name, s]) =>
		(s.ports ?? []).map((p) => [
			name,
			p.host_ip,
			String(p.published),
			p.target,
			p.protocol,
		]),
	);
	assert.deepEqual(ports, [
		lan
			? [
					"lan-gateway",
					env.LAN_BIND_IP,
					env.LAN_HTTPS_PORT ?? "8443",
					8443,
					"tcp",
				]
			: ["web", "127.0.0.1", env.WEB_PORT ?? "3100", 3100, "tcp"],
	]);
	if (tunnel) {
		assert.deepEqual(services.ingress.profiles, ["quick-tunnel"]);
		assert.deepEqual(services.ingress.command, [
			"tunnel",
			"--no-autoupdate",
			"--url",
			"http://web:3100",
			"--metrics",
			"0.0.0.0:20241",
		]);
	}
	if (!lan) return;
	const gateway = services["lan-gateway"];
	assert.equal(networks.default.ipam.config[0].subnet, "172.31.0.0/24");
	assert.equal(gateway.networks.default.ipv4_address, "172.31.0.10");
	if (tunnel)
		assert.equal(services.ingress.networks.default.ipv4_address, "172.31.0.11");
	assert.equal(
		gateway.image,
		"nginx:stable-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce",
	);
	assert.equal(Number(gateway.mem_limit), 256 * 1024 ** 2);
	assert.equal(gateway.user, "101:101");
	assert.equal(gateway.read_only, true);
	assert.deepEqual(gateway.cap_drop, ["ALL"]);
	assert.deepEqual(gateway.security_opt, ["no-new-privileges:true"]);
	assert.equal(gateway.depends_on.web.condition, "service_healthy");
	assert.deepEqual(gateway.entrypoint, ["/bin/sh", "-ec"]);
	assert.partialDeepStrictEqual(gateway.environment, {
		LAN_GATEWAY_CIDR_FILTER: env.LAN_GATEWAY_CIDR_FILTER ?? "enforce",
		LAN_ACL_DIRECTIVES: env.LAN_ACL_DIRECTIVES,
		LAN_ALLOWED_CIDRS: env.LAN_ALLOWED_CIDRS,
		LAN_BIND_IP: env.LAN_BIND_IP,
	});
	assert.match(gateway.command[0], /test "\$+LAN_BIND_IP" != 0\.0\.0\.0/);
	assert.match(
		gateway.command[0],
		/host-fw ]; then\s+test "\$+LAN_ACL_DIRECTIVES" = 'allow all;'/,
	);
	assert.ok(
		gateway.tmpfs.includes(
			"/var/cache/nginx:rw,noexec,nosuid,size=160m,uid=101,gid=101,mode=0700",
		),
	);
	assert.ok(gateway.volumes.every((v) => v.read_only));
	assert.equal(
		gateway.volumes.find((v) => v.target === "/etc/bitovp/tls").source,
		"lan-tls",
	);
	assert.match(
		gateway.healthcheck.test[1],
		/http:\/\/127\.0\.0\.1:8081\/healthz/,
	);
	assert.match(gateway.healthcheck.test[1], /bitovp-web/);
	assert.match(
		gateway.command[0],
		/envsubst '\$+LAN_ACL_DIRECTIVES' [^\n]+\nnginx -t -c \/tmp\/nginx\.conf\nexec nginx/,
	);
}

const modes = [
	{ mode: "L1", lan: false, tunnel: false },
	{ mode: "L2", lan: false, tunnel: true },
	{ mode: "L3", lan: true, tunnel: false },
	{ mode: "L3+L2", lan: true, tunnel: true },
];
for (const { mode, lan, tunnel } of modes) {
	for (const platform of [undefined, tunnel ? "linux/amd64" : "linux/arm64"]) {
		const source = platform ? `verified overlay (${platform})` : "source build";
		test(`${mode} with ${source}: isolated CPU deployment`, (t) => {
			const settings = {};
			if (!lan && tunnel) settings.WEB_PORT = "3510";
			if (lan && platform)
				Object.assign(settings, {
					LAN_HTTPS_PORT: "443",
					PUBLIC_BASE_URL: "https://bitovp.lan",
					LAN_GATEWAY_CIDR_FILTER: "host-fw",
					LAN_ACL_DIRECTIVES: "allow all;",
				});
			const fixture = project(t, { lan, tunnel, platform, settings });
			fixture.config("--quiet");
			const model = fixture.read();
			const { services } = model;
			assert.equal(model.name, fixture.name);
			assert.deepEqual(
				Object.keys(services).sort(),
				[
					"postgres",
					"redis",
					"migrate",
					"web",
					"worker",
					"report-init",
					...(lan ? ["lan-gateway"] : []),
					...(tunnel ? ["ingress"] : []),
				].sort(),
			);
			checkApplication(services, fixture.env, lan, tunnel, platform);
			checkNetwork(model, fixture.env, lan, tunnel);
			let budget = 0;
			for (const [name, s] of Object.entries(services)) {
				assert.ok(Number(s.mem_limit) > 0, name);
				assert.equal(s.mem_limit, s.memswap_limit, name);
				budget += Number(s.mem_limit);
			}
			assert.ok(budget < 8 * 1024 ** 3);
		});
	}
}

test("each project owns its network, database, queue, reports and TLS material", (t) => {
	const projects = [project(t, { lan: true }), project(t, { lan: true })];
	assert.notEqual(projects[0].name, projects[1].name);
	for (const p of projects) {
		const { volumes, networks } = p.read();
		for (const id of ["pgdata", "redisdata", "reports", "lan-tls"]) {
			assert.equal(volumes[id].name, `${p.name}_${id}`);
		}
		assert.equal(networks.default.name, `${p.name}_default`);
	}
});

test("LAN configuration requires explicit binding, origin, trust and access rules", (t) => {
	for (const key of Object.keys(lanSettings)) {
		const fixture = project(t, { lan: true, settings: { [key]: "" } });
		assert.throws(
			() => fixture.config("--quiet"),
			(error) => error.status !== 0 && error.stderr.includes(key),
			key,
		);
	}
});

test("LAN gateway forwards the real peer and refreshes Web DNS for HTTPS and internal readiness", () => {
	const conf = readFileSync(join(here, "nginx-lan.conf.template"), "utf8");
	assert.deepEqual(conf.match(/listen [^;]*;/g), [
		"listen 127.0.0.1:8081;",
		"listen 8443 ssl;",
	]);
	assert.match(conf, /resolver 127\.0\.0\.11 valid=\d+s ipv6=off;/);
	assert.doesNotMatch(
		conf,
		/proxy_pass http:\/\/web|\$proxy_add_x_forwarded_for/,
	);
	assert.match(
		conf,
		/location = \/healthz \{\s+proxy_set_header Host 127\.0\.0\.1;\s+proxy_pass \$backend\/api\/health;/,
	);
	assert.match(conf, /ssl_protocols TLSv1\.2 TLSv1\.3;/);
	assert.match(conf, /http2 on;/);
	assert.match(conf, /^\s+\$LAN_ACL_DIRECTIVES\s*$/m);
	assert.match(conf, /proxy_set_header X-Forwarded-For \$remote_addr;/);
	assert.match(conf, /proxy_set_header X-Forwarded-Proto https;/);
	assert.match(conf, /proxy_set_header Host \$http_host;/);
	assert.match(conf, /client_max_body_size 64m;/);
	assert.match(
		conf,
		/location \^~ \/api\/webhooks\/ \{\s+client_max_body_size 2m;/,
	);
	assert.match(conf, /location = \/api\/activity \{\s+proxy_buffering off;/);
	assert.match(
		conf,
		/location \/ \{\s+(?:#[^\n]+\s+)?proxy_read_timeout 180s;/,
	);
});

test("keep retired VMAF links closed across Web rollbacks while serving CAMBI", () => {
	const gateway = readFileSync(join(here, "nginx-lan.conf.template"), "utf8");
	assert.match(
		gateway,
		/map "\$uri:\$arg_metric" \$retired_vmaf_preview \{\s+default 0;\s+~\^\/api\/vmaf-jobs\/\[\^\/\]\+\/preview\/\?:\(banding\|vmaf2\)\$ 0;\s+~\^\/api\/vmaf-jobs\/\[\^\/\]\+\/preview\/\?: 1;/,
	);
	assert.match(gateway, /if \(\$retired_vmaf_preview\) \{ return 204; \}/);
});
