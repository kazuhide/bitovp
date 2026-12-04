import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import type { InstalledJourneyFixture } from "./installed-journey";

assert(
	process.platform === "linux" &&
		process.env.GITHUB_ACTIONS === "true" &&
		process.env.RUNNER_ENVIRONMENT === "github-hosted",
	"Run the installed journeys on a GitHub-hosted Linux runner",
);
const path = process.env.BITOVP_GUI_JOURNEY_FIXTURE;
assert(path, "Run the installed GUI fixture launcher first");
const fixture = JSON.parse(
	readFileSync(path, "utf8"),
) as InstalledJourneyFixture;
assert.match(fixture.id, /^[a-f0-9]{32}$/);
assert.match(fixture.baseURL, /^http:\/\/localhost:[1-9]\d*$/);
assert.match(fixture.mediaURL, /^https:\/\/localhost:[1-9]\d*$/);
assert.notEqual(fixture.baseURL, fixture.mediaURL);

export default defineConfig({
	testDir: ".",
	testMatch: "installed-journeys.test.ts",
	workers: 1,
	retries: 0,
	forbidOnly: true,
	timeout: 150_000,
	expect: { timeout: 15_000 },
	outputDir: join(fixture.directory, "journey-output"),
	reporter: [
		["json", { outputFile: join(fixture.directory, "browser-results.json") }],
	],
	use: {
		baseURL: fixture.baseURL,
		browserName: "chromium",
		locale: "en-US",
		headless: true,
		serviceWorkers: "block",
		trace: "off",
		screenshot: "off",
		video: "off",
	},
});
