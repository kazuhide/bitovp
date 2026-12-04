import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type { Browser, BrowserContext } from "@playwright/test";
import { expect } from "@playwright/test";

import type { InstalledDatabase } from "./installed-postgres";

export type InstalledJourneyFixture = InstalledDatabase & {
	directory: string;
	baseURL: string;
	mediaURL: string;
	code: string;
	email: string;
	password: string;
	providerContainer: string;
	workerContainer: string;
	redisContainer: string;
};

const docker = (args: string[]) =>
	execFileSync("docker", ["--host", "unix:///var/run/docker.sock", ...args], {
		encoding: "utf8",
		timeout: 22_000,
	}).trim();

export function journeyContainer(
	fixture: InstalledJourneyFixture,
	service: "journey-provider" | "worker" | "redis",
) {
	assert.match(fixture.id, /^[a-f0-9]{32}$/);
	const id =
		service === "journey-provider"
			? fixture.providerContainer
			: service === "worker"
				? fixture.workerContainer
				: fixture.redisContainer;
	assert.match(id, /^[a-f0-9]{64}$/);
	const labels = JSON.parse(
		docker(["container", "inspect", "--format", "{{json .Config.Labels}}", id]),
	);
	assert.equal(labels?.["io.bitovp.gui-smoke"], fixture.id);
	assert.equal(
		labels?.["com.docker.compose.project"],
		`bitovp-gui-${fixture.id}`,
	);
	assert.equal(labels?.["com.docker.compose.service"], service);
	return id;
}

export function journeyControl<T = unknown>(
	fixture: InstalledJourneyFixture,
	lane: "vod" | "live",
	action: "state" | "finish" | "publish",
) {
	return JSON.parse(
		docker([
			"exec",
			journeyContainer(fixture, "journey-provider"),
			"node",
			"/app/scripts/installed-journey-bridge.mjs",
			"control",
			lane,
			action,
		]),
	) as T;
}

export async function openInstalledJourney(
	browser: Browser,
	fixture: InstalledJourneyFixture,
) {
	assert.match(fixture.baseURL, /^http:\/\/localhost:[1-9]\d*$/);
	assert.match(fixture.mediaURL, /^https:\/\/localhost:[1-9]\d*$/);
	const context = await browser.newContext({
		baseURL: fixture.baseURL,
		locale: "en-US",
		serviceWorkers: "block",
		// The only HTTPS origin allowed below is this owned local gateway
		// with its transient self-signed certificate.
		ignoreHTTPSErrors: true,
	});
	try {
		const outside: string[] = [];
		await context.route("**/*", (route) => {
			const url = new URL(route.request().url());
			if (url.origin === fixture.baseURL || url.origin === fixture.mediaURL)
				return route.continue();
			outside.push(url.hostname);
			return route.abort("blockedbyclient");
		});
		const headers = { origin: fixture.baseURL };
		const options = { headers, maxRedirects: 0 };
		const unauthed = await context.request.get(
			"/api/encoding-jobs?limit=1",
			options,
		);
		if (unauthed.status() === 503) {
			const setup = await context.request.post("/api/auth/setup", {
				...options,
				data: {
					code: fixture.code,
					email: fixture.email,
					displayName: "Installed journey administrator",
					password: fixture.password,
				},
			});
			expect(setup.status()).toBe(201);
		} else {
			expect(unauthed.status()).toBe(401);
			const login = await context.request.post("/api/auth/login", {
				...options,
				data: { email: fixture.email, password: fixture.password },
			});
			expect(login.status()).toBe(200);
		}
		const loggedIn = await context.request.get("/api/auth/session", options);
		expect(loggedIn.status()).toBe(200);
		expect(await loggedIn.json()).toMatchObject({
			authenticated: true,
			role: "ADMIN",
		});
		const page = await context.newPage();
		return { context, page, outside };
	} catch (error) {
		await context.close();
		throw error;
	}
}

export async function createInstalledJourneyAccount(
	context: BrowserContext,
	fixture: InstalledJourneyFixture,
	lane: "vod" | "live",
): Promise<string> {
	const response = await context.request.post("/api/bitmovin-accounts", {
		headers: { origin: fixture.baseURL },
		maxRedirects: 0,
		data: {
			label: `Installed ${lane.toUpperCase()} journey`,
			apiKey: `installed-${lane}-journey`,
		},
	});
	expect(response.status()).toBe(201);
	const { id } = await response.json();
	expect(id).toMatch(/^[a-f0-9-]{36}$/);
	return id;
}
