const paths = { vod: "/vod/jobs", live: "/live" } as const;
export type OperationList = keyof typeof paths;
const historyKey = "bitovpOperationList";

export type OperationListReturn = {
	list: OperationList;
	organizationId: string | undefined;
	row: string;
	pages: number;
	top: number;
	filters: Record<string, string>;
};

type HistoryEntry = { path: string; state: OperationListReturn };
let handoff:
	| { from: string; to: string; state: OperationListReturn }
	| undefined;

export function operationListPath(list: OperationList) {
	return paths[list];
}

export function operationListLinkId(list: OperationList, row: string) {
	return `operation-list-${list}-${row}`;
}

function writeEntry(path: string, state?: OperationListReturn) {
	try {
		const historyState = { ...window.history.state };
		if (state) {
			historyState[historyKey] = { path, state } satisfies HistoryEntry;
		} else if (historyState[historyKey]?.path === path) {
			delete historyState[historyKey];
		} else {
			return;
		}
		window.history.replaceState(historyState, "");
	} catch {
		// Navigation still works in browsers that refuse a history state write.
	}
}

function readEntry(path: string, organizationId: string | undefined) {
	if (handoff?.to === path && handoff.state.organizationId === organizationId) {
		const { state } = handoff;
		handoff = undefined;
		writeEntry(path, state);
		return state;
	}
	const entry = window.history.state?.[historyKey] as HistoryEntry | undefined;
	if (
		entry?.path === path &&
		entry.state &&
		entry.state.organizationId === organizationId &&
		typeof entry.state.row === "string" &&
		Number.isSafeInteger(entry.state.pages) &&
		entry.state.pages >= 1 &&
		Number.isFinite(entry.state.top) &&
		entry.state.filters &&
		typeof entry.state.filters === "object" &&
		Object.values(entry.state.filters).every(
			(value) => typeof value === "string",
		)
	) {
		return entry.state;
	}
}

/** A same-tab in-app link hands a view to its next route, without changing its URL. */
export function recordOperationListOpen(
	list: OperationList,
	organizationId: string | undefined,
	row: string,
	filters: Record<string, string>,
	pages: number,
) {
	const path = paths[list];
	const link = document.getElementById(operationListLinkId(list, row));
	const state = {
		list,
		organizationId,
		row,
		pages: Math.max(1, pages),
		top: link?.getBoundingClientRect().top ?? 0,
		filters,
	};
	writeEntry(path, state);
	handoff = { from: path, to: `${path}/${row}`, state };
}

export function readOperationListReturn(
	list: OperationList,
	organizationId: string | undefined,
) {
	const state = readEntry(paths[list], organizationId);
	return state?.list === list ? state : undefined;
}

/** A new filter or sort replaces the restored view on this history entry. */
export function discardOperationListReturn(list: OperationList) {
	const path = paths[list];
	if (handoff?.from === path || handoff?.to === path) handoff = undefined;
	writeEntry(path);
}

export function enterOperationListDetail(
	list: OperationList,
	organizationId: string | undefined,
	row: string,
) {
	const state = readEntry(`${paths[list]}/${row}`, organizationId);
	return state?.list === list && state.row === row ? state : undefined;
}

export function recordOperationListReturn(
	list: OperationList,
	organizationId: string | undefined,
	row: string,
) {
	const state = enterOperationListDetail(list, organizationId, row);
	if (state)
		handoff = { from: `${paths[list]}/${row}`, to: paths[list], state };
}

/** A handoff belongs only to its adjacent list and detail routes. */
export function closeOperationListHandoff(
	pathname: string | null,
	organizationId: string | undefined,
) {
	if (
		handoff &&
		((pathname !== handoff.from && pathname !== handoff.to) ||
			handoff.state.organizationId !== organizationId)
	)
		handoff = undefined;
}
