/** CHNA identifies physical tracks, while AXML describes the UIDs assigned to them.
 * A track can carry several different UIDs. Each UID must resolve exactly once. */
export type AdmAssignment = {
	index: number;
	uid: string;
	trackRef: string;
	packRef: string;
};
export type AdmUid = Omit<AdmAssignment, "index"> & { pcmMatches: boolean };
export type AdmCoverage = {
	channels: number;
	declaredTracks: number;
	chna: AdmAssignment[];
	axml: AdmUid[];
};

function uidIndex<T extends { uid: string }>(rows: T[]) {
	const index = new Map<string, T | null>();
	for (const row of rows) {
		index.set(row.uid, index.has(row.uid) ? null : row);
	}
	return index;
}

/** Receives normalized, syntactically checked metadata. See FileQc.AdmCoverage. */
export function checkAdmCoverage({
	channels,
	declaredTracks,
	chna,
	axml,
}: AdmCoverage) {
	const assignments = uidIndex(chna);
	const entries = uidIndex(axml);
	const indices = new Set(chna.map((row) => row.index));
	const issues: ("channels" | "uids" | "references")[] = [];
	const validIndex = (index: number) =>
		Number.isInteger(index) && index >= 1 && index <= channels;
	if (
		channels < 1 ||
		channels > 65535 ||
		declaredTracks !== channels ||
		indices.size !== channels ||
		chna.some((row) => !validIndex(row.index))
	) {
		issues.push("channels");
	}
	if (
		assignments.size !== chna.length ||
		entries.size !== axml.length ||
		axml.length !== chna.length ||
		axml.some(({ uid }) => !assignments.has(uid))
	) {
		issues.push("uids");
	}
	let conflicting = false;
	const tracks = chna.map((row) => {
		const entry = entries.get(row.uid);
		const equal = Boolean(
			entry?.pcmMatches &&
				row.trackRef === entry.trackRef &&
				row.packRef === entry.packRef,
		);
		if (entry && assignments.get(row.uid) && !equal) conflicting = true;
		const matched = Boolean(
			equal && assignments.get(row.uid) && validIndex(row.index),
		);
		return { ...row, matched };
	});
	if (conflicting) issues.push("references");
	return { tracks, issues };
}
