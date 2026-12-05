/** @vitest-environment jsdom */

import { afterEach, expect, it } from "vitest";
import {
	closeOperationListHandoff,
	discardOperationListReturn,
	operationListLinkId,
	readOperationListReturn,
	recordOperationListOpen,
	recordOperationListReturn,
} from "./operation-list-return";

const organizationId = "a-tenant";
const row = "earlier-channel";
const state = { query: "archive", filter: "error", sort: "anomaly" };

afterEach(() => {
	window.history.replaceState(null, "");
	closeOperationListHandoff("/dashboard", organizationId);
});

it("restores the original history entry and carries the same view through an explicit return", () => {
	const rowLink = document.createElement("a");
	rowLink.id = operationListLinkId("live", row);
	document.body.appendChild(rowLink);
	try {
		window.history.replaceState({ nextState: true }, "");
		recordOperationListOpen("live", organizationId, row, state, 2);
		const listHistory = window.history.state;
		expect(listHistory.nextState).toBe(true);
		expect(readOperationListReturn("live", organizationId)).toMatchObject({
			row,
			pages: 2,
			filters: state,
		});

		window.history.replaceState({ detailState: true }, "");
		closeOperationListHandoff(`/live/${row}`, organizationId);
		recordOperationListReturn("live", organizationId, row);
		expect(window.history.state.detailState).toBe(true);
		window.history.replaceState(null, "");
		expect(readOperationListReturn("live", organizationId)).toMatchObject({
			row,
			pages: 2,
			filters: state,
		});

		window.history.replaceState(null, "");
		expect(readOperationListReturn("live", organizationId)).toBeUndefined();
	} finally {
		rowLink.remove();
	}
});

it("discards a handoff on unrelated routes and rejects history state from another organization", () => {
	recordOperationListOpen(
		"vod",
		organizationId,
		"job",
		{ status: "FINISHED" },
		1,
	);
	expect(readOperationListReturn("vod", "other-tenant")).toBeUndefined();
	expect(readOperationListReturn("live", organizationId)).toBeUndefined();
	closeOperationListHandoff("/qc", organizationId);
	window.history.replaceState(null, "");
	recordOperationListReturn("vod", organizationId, "job");
	window.history.replaceState(null, "");
	expect(readOperationListReturn("vod", organizationId)).toBeUndefined();
});

it("removes an obsolete list snapshot and preserves unrelated history state", () => {
	window.history.replaceState({ routerState: true }, "");
	recordOperationListOpen("live", organizationId, row, state, 2);
	discardOperationListReturn("vod");
	expect(readOperationListReturn("live", organizationId)?.filters).toEqual(
		state,
	);
	discardOperationListReturn("live");
	expect(readOperationListReturn("live", organizationId)).toBeUndefined();
	expect(window.history.state).toEqual({ routerState: true });
});

it("an explicit return from the wrong record or tenant cannot restore the list", () => {
	recordOperationListOpen(
		"vod",
		organizationId,
		"job",
		{ status: "FINISHED" },
		1,
	);
	window.history.replaceState(null, "");
	recordOperationListReturn("vod", organizationId, "different-job");
	recordOperationListReturn("vod", "other-tenant", "job");
	expect(readOperationListReturn("vod", organizationId)).toBeUndefined();
});
