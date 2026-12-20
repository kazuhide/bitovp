import { describe, expect, it, vi } from "vitest";
import {
	DEMO_ACCOUNT_ID,
	DEMO_BUCKET,
	DEMO_ORGANIZATION_ID,
	DEMO_USER_ID,
} from "./fixtures";
import { DEMO_OUTPUT_ID } from "./storage-locations";
import { createDemoTransport } from "./transport";

function fixture() {
	const saved = new Map<string, string>();
	const storage = {
		getItem: (k: string) => saved.get(k) ?? null,
		setItem: (k: string, v: string) => saved.set(k, v),
		removeItem: (k: string) => saved.delete(k),
	};
	const external = vi.fn<typeof fetch>();
	function open() {
		const tab = createDemoTransport({ storage, assetFetch: external });
		const call = (path: string, method = "GET", raw?: unknown) =>
			tab.fetch(`/api/${path}`, { method, body: JSON.stringify(raw) });
		const get = async (path: string) => (await call(path)).json();
		return { call, get, tab };
	}
	return { open, ...open(), saved, external };
}
describe("sample administration in a single tab", () => {
	it("gives action-specific receipts and rejects real secret inputs before storage", async () => {
		const { call, get, saved, external } = fixture();
		const path = "encoding-native/operations";
		const { scopeVersion } = await get(path);
		const scope = { bitmovinAccountId: DEMO_ACCOUNT_ID, scopeVersion };
		const local = await (
			await call(path, "POST", {
				...scope,
				action: "create-local-input",
				name: "Studio",
				path: "/demo",
			})
		).json();
		expect(local).toMatchObject({
			state: "ACCEPTED",
			action: "create-local-input",
			passed: null,
			targetId: null,
		});
		const target = {
			resourceId: local.providerId,
			confirmId: local.providerId,
		};
		const removed = await (
			await call(path, "POST", {
				...scope,
				action: "delete-local-input",
				...target,
			})
		).json();
		expect(removed).toMatchObject({
			state: "ACCEPTED",
			targetId: local.providerId,
			providerId: local.providerId,
			passed: null,
		});
		const check = {
			...scope,
			action: "check-s3-output",
			path: "reports",
			acceptWrite: true,
		};
		expect((await call(path, "POST", { ...check, ...target })).ok).toBe(false);
		const probe = await (
			await call(path, "POST", {
				...check,
				resourceId: DEMO_OUTPUT_ID,
				confirmId: DEMO_OUTPUT_ID,
			})
		).json();
		expect(probe).toMatchObject({
			state: "ACCEPTED",
			passed: true,
			providerId: DEMO_OUTPUT_ID,
		});
		const http = {
			...scope,
			action: "create-http-input",
			host: "input.example.invalid",
			name: "Studio",
			username: "demo",
		};
		expect(
			(await call(path, "POST", { ...http, password: "would-escape" })).status,
		).toBe(400);
		expect(
			(await call(path, "POST", { ...http, password: "demo-only" })).ok,
		).toBe(true);
		expect(JSON.stringify([...saved.values()])).not.toMatch(
			/would-escape|demo-only|input.example.invalid/,
		);
		expect(external).not.toHaveBeenCalled();
	});
	it("copies the original watch folder ID from start and stop receipts across reloads", async () => {
		const { call, get, open, external } = fixture();
		const path = "encoding-native/operations";
		const { scopeVersion } = await get(path);
		const scope = { bitmovinAccountId: DEMO_ACCOUNT_ID, scopeVersion };
		const folder = await (
			await call(path, "POST", {
				...scope,
				action: "create-watch-folder",
				name: "Ingest",
				inputId: crypto.randomUUID(),
				inputPath: "incoming",
				outputId: DEMO_OUTPUT_ID,
				outputPath: "encoded",
			})
		).json();
		expect(folder.providerId).toBeTruthy();
		for (const action of [
			"start-watch-folder",
			"stop-watch-folder",
			"delete-watch-folder",
		]) {
			const reopened = open();
			const {
				rows: [last],
			} = await reopened.get(path);
			// The Recent operations control copies this value, even after reload.
			const copied = last.providerId ?? last.id;
			expect(copied).toBe(folder.providerId);
			const receipt = await (
				await reopened.call(path, "POST", {
					...scope,
					action,
					resourceId: copied,
					confirmId: copied,
					...(action === "start-watch-folder" && { acceptCharges: true }),
				})
			).json();
			expect(receipt.id).not.toBe(folder.providerId);
			expect(receipt).toMatchObject({
				action,
				state: "ACCEPTED",
				providerId: folder.providerId,
				targetId: folder.providerId,
			});
		}
		expect((await open().get(path)).rows).toHaveLength(4);
		expect(external).not.toHaveBeenCalled();
	});

	it("rejects unrelated, stale and out-of-order watch folder commands without recording them", async () => {
		const { call, get } = fixture();
		const path = "encoding-native/operations";
		const { scopeVersion } = await get(path);
		const scope = { bitmovinAccountId: DEMO_ACCOUNT_ID, scopeVersion };
		const create = async (data: object) =>
			(await call(path, "POST", { ...scope, ...data })).json();
		const input = await create({
			action: "create-local-input",
			name: "Studio",
			path: "/demo",
		});
		const folder = await create({
			action: "create-watch-folder",
			name: "Ingest",
			inputId: crypto.randomUUID(),
			inputPath: "incoming",
			outputId: DEMO_OUTPUT_ID,
			outputPath: "encoded",
		});
		const command = (action: string, id = folder.providerId) =>
			call(path, "POST", {
				...scope,
				action,
				resourceId: id,
				confirmId: id,
				...(action === "start-watch-folder" && { acceptCharges: true }),
			});
		expect((await command("start-watch-folder", input.providerId)).status).toBe(
			404,
		);
		expect((await command("stop-watch-folder")).status).toBe(409);
		const starts = await Promise.all([
			command("start-watch-folder"),
			command("start-watch-folder"),
		]);
		expect(starts.map((result) => result.status).sort()).toEqual([200, 409]);
		const started = await starts.find((result) => result.ok)?.json();
		expect((await command("stop-watch-folder", started.id)).status).toBe(404);
		expect((await command("delete-watch-folder")).status).toBe(409);
		expect((await command("start-watch-folder")).status).toBe(409);
		expect((await command("delete-local-input")).status).toBe(404);
		expect((await command("stop-watch-folder")).ok).toBe(true);
		expect((await command("delete-watch-folder")).ok).toBe(true);
		for (const action of [
			"start-watch-folder",
			"stop-watch-folder",
			"delete-watch-folder",
		])
			expect((await command(action)).status).toBe(404);
		expect((await get(path)).rows).toHaveLength(5);
	});

	it("retains the simulated codec id across delete confirmation and refuses mismatches", async () => {
		const { call, get } = fixture();
		const path = "encoding-native/codecs";
		const { scopeVersion } = await get(path);
		const scope = { bitmovinAccountId: DEMO_ACCOUNT_ID, scopeVersion };
		const row = await (
			await call(path, "POST", {
				...scope,
				codec: "dts-passthrough",
				name: "Demo",
			})
		).json();
		expect(row).toMatchObject({ state: "ACTIVE", canAct: true });
		const command = { ...scope, id: row.id };
		expect(
			(
				await call(path, "DELETE", {
					...command,
					confirmProviderId: DEMO_ACCOUNT_ID,
				})
			).status,
		).toBe(409);
		expect(
			(
				await call(path, "DELETE", {
					...command,
					confirmProviderId: row.providerId,
				})
			).ok,
		).toBe(true);
		const { rows } = await get(path);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: row.id,
			state: "REMOVED",
			canAct: false,
		});
	});

	it("only switches new QC work and recording in this tab, including after a reload", async () => {
		const { call, get, tab, open, saved, external } = fixture();
		await call("settings/features", "PATCH", {
			qcVmaf: false,
			operationAnalytics: false,
		});
		expect((await call("vmaf-jobs")).status).toBe(404);
		expect((await get("operation-analytics")).isCollecting).toBe(false);
		const restored = open();
		expect(restored.tab.runtime.qcVmaf()).toBe(false);
		expect(fixture().tab.runtime.qcVmaf()).toBe(true);
		await restored.call("settings/features", "PATCH", {
			operationAnalytics: true,
		});
		expect(await restored.get("settings/features")).toEqual({
			operationAnalytics: true,
			qcVmaf: false,
		});
		tab.reset();
		expect(saved.size).toBe(0);
		expect(await open().get("settings/features")).toMatchObject({
			qcVmaf: true,
		});
		expect(external).not.toHaveBeenCalled();
	});
	it("keeps sensitive values, personal information, credentials and access rules out of storage", async () => {
		const { call, get, saved, external, open } = fixture();
		const secret = "sampleInputThatMustNotBeStored";
		for (const [path, body] of [
			[
				"bitmovin-accounts",
				{ label: "Demo · Studio · Bitmovin", apiKey: secret },
			],
			["credentials", { label: "Demo · News · AWS_S3", secret }],
			["settings/vmaf-credentials", { secret }],
			["infrastructure/cloud-connect/aws", { account: { key: secret } }],
		] as const)
			expect((await call(path, "POST", body)).status).toBe(400);
		await call("settings/branding", "PATCH", {
			displayName: "Demo News",
			iconDataUrl: secret,
		});
		await call("settings/player", "PATCH", {
			provider: "bitmovin",
			playerLicenseKey: secret,
		});
		await call("users", "POST", {
			displayName: secret,
			email: `${secret}@example.invalid`,
			role: "OPERATOR",
		});
		await call(`organizations/${DEMO_ORGANIZATION_ID}`, "PATCH", {
			allowedIpCidrs: [secret],
		});
		const made = await call("api-tokens", "POST", {
			name: "Feed",
			scope: "encoding-experiments",
			role: "VIEWER",
			expiresDays: 1,
		});
		expect(await made.json()).toMatchObject({ secret: "demo-only-no-access" });
		const [token] = await get("api-tokens");
		expect(token).toMatchObject({ role: "VIEWER", revokedAt: null });
		await call(`api-tokens/${token.id}`, "DELETE");
		expect((await open().get("api-tokens"))[0].revokedAt).toBeTruthy();
		expect(await get("settings/branding")).toMatchObject({
			displayName: "Demo News",
			iconDataUrl: null,
		});
		expect(await get("settings/player")).toMatchObject({
			provider: "bitmovin",
			playerLicenseKey: "demo-only",
		});
		expect(JSON.stringify([...saved.values()])).not.toMatch(
			/sampleInputThatMustNotBeStored|demo-only-no-access/,
		);
		expect(
			(await call(`users/${DEMO_USER_ID}`, "PATCH", { active: false })).status,
		).toBe(409);
		expect(external).not.toHaveBeenCalled();
	});
	it("keeps examples out of the operational account selector and supports sample storage, notification toggles and read-only tests", async () => {
		const { call, get, open, external } = fixture();
		const sample = await (
			await call("bitmovin-accounts", "POST", {
				label: "Demo · Studio · Bitmovin",
			})
		).json();
		expect(await get("bitmovin-accounts?examples=1")).toHaveLength(2);
		expect((await get("bitmovin-accounts"))[0].id).toBe(DEMO_ACCOUNT_ID);
		expect(await get("bitmovin-accounts")).toHaveLength(1);
		expect(
			await (await call(`bitmovin-accounts/${sample.id}/test`, "POST")).json(),
		).toMatchObject({ ok: true });
		await call(`bitmovin-accounts/${sample.id}`, "DELETE");
		const target = await (
			await call("credentials", "POST", {
				label: "Demo · Studio · GENERIC_S3",
				provider: "GENERIC_S3",
			})
		).json();
		expect(await get(`credentials/${target.id}/storage/buckets`)).toEqual({
			buckets: [DEMO_BUCKET],
		});
		await call("notifications/channels/alerts", "PATCH", { enabled: false });
		expect((await open().get("notifications/channels"))[0].enabled).toBe(false);
		expect(external).not.toHaveBeenCalled();
	});
	it("scopes an infrastructure example and disables a cloud measurement profile across views", async () => {
		const { call, get, open, tab, external } = fixture();
		const path = "infrastructure/cloud-connect/aws";
		const sample = await (
			await call(path, "POST", { account: { sample: true } })
		).json();
		expect((await open().get(path)).items).toHaveLength(1);
		await call(`${path}/${sample.id}`, "DELETE");
		expect((await get(path)).items).toHaveLength(0);
		await call("settings/vmaf-profiles/demo-cloud", "DELETE");
		expect((await get("vmaf-compute-profiles")).items).toHaveLength(0);
		await call("settings/vmaf-profiles", "POST", { sample: true });
		expect((await get("vmaf-compute-profiles")).items).toHaveLength(1);
		tab.runtime.setFlags({ gpu: false });
		expect(await get("settings/clip-editing")).toMatchObject({
			configuration: "DISABLED",
			worker: { readyCount: 0 },
		});
		expect(external).not.toHaveBeenCalled();
	});
	it("uses the bundled API inventory, applies CSV filters locally and never loads provider evidence", async () => {
		const { call, get, external } = fixture();
		const { current } = await get("settings/api-coverage");
		expect(current.endpoints.length).toBe(current.summary.totalOperations);
		const family = current.endpoints[0].family;
		const res = await call(
			`settings/api-coverage?format=csv&family=${encodeURIComponent(family)}`,
		);
		expect(res.headers.get("content-type")).toContain("text/csv");
		expect((await res.text()).split("\r\n")).toHaveLength(
			1 +
				current.endpoints.filter((e: { family: string }) => e.family === family)
					.length,
		);
		expect(
			(await call("settings/api-coverage?format=csv&q=no_such_path_1729"))
				.status,
		).toBe(200);
		expect(external).not.toHaveBeenCalled();
	});
});
