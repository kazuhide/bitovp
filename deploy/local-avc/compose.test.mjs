import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

// Render only. Do not contact an engine or resolve private service files.
function render(overlay, settings = {}) {
	const files = overlay
		? ["-f", `deploy/local-avc/compose.${overlay}.yaml`]
		: [];
	const rendered = execFileSync(
		"docker",
		[
			"compose",
			"--project-name",
			"bitovp-avc-config-test",
			"-f",
			"docker-compose.yml",
			...files,
			"config",
			"--no-env-resolution",
			"--format",
			"json",
		],
		{
			cwd: resolve(import.meta.dirname, "../.."),
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				COMPOSE_DISABLE_ENV_FILE: "1",
				...settings,
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 15000,
		},
	);
	return JSON.parse(rendered).services;
}

function workerOnly(overlay, settings) {
	const { worker, ...services } = render(overlay, settings);
	const { worker: original, ...rest } = render();
	assert.deepEqual(rest, services);
	assert.deepEqual(worker.volumes, original.volumes);
	assert.deepEqual(worker.depends_on, original.depends_on);
	assert.deepEqual(worker.env_file, original.env_file);
	assert.equal(worker.privileged, undefined);
	assert.equal(worker.user, original.user);
	assert.equal(worker.command.join(" "), original.command.join(" "));
	return worker;
}

test("the source stack exposes no GPUs by default", () => {
	const services = render();
	for (const service of Object.values(services)) {
		assert.equal(service.devices, undefined);
		assert.equal(service.gpus, undefined);
		assert.equal(service.deploy?.resources?.reservations?.devices, undefined);
	}
});

test("NVENC requests only one configured NVIDIA GPU for the worker", () => {
	for (const device of ["0", "GPU-synthetic"]) {
		const worker = workerOnly(
			"nvenc",
			device === "0" ? {} : { BITOVP_NVENC_DEVICE_ID: device },
		);
		assert.deepEqual(worker.deploy.resources.reservations.devices, [
			{ driver: "nvidia", capabilities: ["gpu"], device_ids: [device] },
		]);
		assert.equal(worker.environment.BITOVP_AVC_ENCODER, "h264_nvenc");
		assert.equal(worker.environment.BITOVP_VAAPI_DEVICE, "");
		assert.match(worker.environment.NVIDIA_DRIVER_CAPABILITIES, /\bvideo\b/);
		assert.equal(worker.devices, undefined);
	}
});

test("VA-API uses one render node, with a one-way build chain and a non-root worker", () => {
	const source = render();
	assert.deepEqual(source.migrate.build, source.worker.build);
	assert.equal(source.migrate.build.additional_contexts, undefined);
	assert.deepEqual(source.web.build.additional_contexts, {
		"worker-tools": "service:worker",
	});
	const worker = workerOnly("vaapi", {
		BITOVP_VAAPI_RENDER_INDEX: "129",
		BITOVP_VAAPI_RENDER_GID: "123",
	});
	assert.deepEqual(worker.build.additional_contexts, {
		"worker-base": "service:migrate",
	});
	assert.equal(worker.build.dockerfile, undefined);
	assert.match(worker.build.dockerfile_inline, /mesa-va-drivers/);
	assert.match(worker.build.dockerfile_inline, /USER node\s*$/);
	const node = "/dev/dri/renderD129";
	assert.deepEqual(worker.devices, [
		{ source: node, target: node, permissions: "rw" },
	]);
	assert.deepEqual(worker.group_add, ["123"]);
	assert.equal(worker.environment.BITOVP_AVC_ENCODER, "h264_vaapi");
	assert.equal(worker.environment.BITOVP_VAAPI_DEVICE, node);
	assert.equal(worker.environment.LIBVA_DRIVER_NAME, "radeonsi");
	assert.equal(worker.deploy?.resources?.reservations?.devices, undefined);
});

test("VA-API requires both the node and its group", () => {
	assert.throws(
		() => render("vaapi", { BITOVP_VAAPI_RENDER_GID: "123" }),
		/BITOVP_VAAPI_RENDER_INDEX/,
	);
	assert.throws(
		() => render("vaapi", { BITOVP_VAAPI_RENDER_INDEX: "129" }),
		/BITOVP_VAAPI_RENDER_GID/,
	);
});
