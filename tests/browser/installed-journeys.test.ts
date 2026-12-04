import { readFileSync } from "node:fs";
import { test } from "@playwright/test";
import type { InstalledJourneyFixture } from "./installed-journey";
import { verifyInstalledLiveJourney } from "./installed-live-journey";
import { verifyInstalledVodJourney } from "./installed-vod-journey";

const fixture = JSON.parse(
	readFileSync(process.env.BITOVP_GUI_JOURNEY_FIXTURE as string, "utf8"),
) as InstalledJourneyFixture;
test.describe.configure({ mode: "serial" });

test("resume installed VOD after Worker death and play the late output", async ({
	browser,
}) => {
	await verifyInstalledVodJourney(browser, fixture);
});

test("start installed Live, play its published media and reconcile stop", async ({
	browser,
}) => {
	await verifyInstalledLiveJourney(browser, fixture);
});
