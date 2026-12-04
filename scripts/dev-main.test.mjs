import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyCutover,
	inspectPublication,
	recoverCutover,
	retirementPlan,
	retryDeferred,
	unitFiles,
} from "./dev-main.mjs";

const previous = `${"a".repeat(40)}-10000000aa`;
const candidate = `${"b".repeat(40)}-20000000bb`;

function fixture(fail) {
	const calls = [];
	let selected = previous;
	let journal;
	let published;
	const action = (name) => {
		calls.push(name);
		if (name === fail) throw new Error(name);
	};
	const ops = {
		writeJournal(value) {
			action("journal");
			journal = value;
		},
		clearJournal() {
			action("clear");
			journal = undefined;
		},
		pause() {
			action("pause");
		},
		prepare(slot, old) {
			assert.equal(slot, candidate);
			assert.equal(old, previous);
			action("copy-and-migrate");
		},
		stage(slot) {
			assert.equal(slot, candidate);
			action("stage");
		},
		select(value) {
			action(`select ${value}`);
			selected = value;
		},
		start(slot) {
			action(`start ${slot}`);
		},
		publish(slot) {
			action("publish");
			published = slot;
		},
		current() {
			return selected;
		},
		published(slot) {
			return published === slot;
		},
	};
	return { calls, ops, selected: () => selected, journal: () => journal };
}

test("candidate is staged before the served selector changes, with writers paused before data copy", async () => {
	const { calls, ops, selected, journal } = fixture();
	await applyCutover(ops, { previous, candidate });
	assert.equal(selected(), candidate);
	assert.equal(journal(), undefined);
	assert.deepEqual(calls, [
		"journal",
		"pause",
		"copy-and-migrate",
		"stage",
		`select ${candidate}`,
		`start ${candidate}`,
		"publish",
		"clear",
	]);
});

test("failed startup restores the previous release and keeps rollback recoverable", async () => {
	const { calls, ops, selected, journal } = fixture(`start ${candidate}`);
	await assert.rejects(applyCutover(ops, { previous, candidate }), /start/);
	assert.equal(selected(), previous);
	assert.equal(journal(), undefined);
	assert.deepEqual(calls.slice(-5), [
		`start ${candidate}`,
		"pause",
		`select ${previous}`,
		`start ${previous}`,
		"clear",
	]);
});

test("recovery selects the previous healthy release after an interrupted activation and rejects unknown slots", async () => {
	const { calls, ops, selected } = fixture();
	ops.select(candidate);
	await recoverCutover(ops, { previous, candidate });
	assert.equal(selected(), previous);
	assert(calls.includes(`start ${previous}`));
	await assert.rejects(
		recoverCutover(
			{ ...ops, current: () => "unrelated" },
			{ previous, candidate },
		),
		/unexpected/,
	);
});

test("recovery completes a published change if only the journal cleanup was interrupted", async () => {
	const { calls, ops } = fixture();
	ops.select(candidate);
	ops.publish(candidate);
	await recoverCutover(ops, { previous, candidate });
	assert.deepEqual(calls, [`select ${candidate}`, "publish", "clear"]);
});

test("publication observations require health and reject a stale response", () => {
	const info = {
		status: "ok",
		service: "bitovp-web",
		commit: "a".repeat(40),
		buildId: "candidate",
	};
	assert.equal(
		inspectPublication(info, "a".repeat(40), "candidate").observedIdentity,
		true,
	);
	assert.throws(
		() => inspectPublication(info, "b".repeat(40), "candidate"),
		/revision/,
	);
	assert.throws(
		() => inspectPublication(info, "a".repeat(40), "other"),
		/build/,
	);
	assert.throws(
		() =>
			inspectPublication({ status: "degraded" }, "a".repeat(40), "candidate"),
		/health/,
	);
	const legacy = { status: "ok", service: "bitovp-web" };
	assert.throws(
		() => inspectPublication(legacy, "a".repeat(40), "candidate"),
		/revision/,
	);
	assert.deepEqual(
		inspectPublication(
			legacy,
			"bd9b4a6bd4c690238150046a2038eef6937391db",
			"candidate",
		),
		{ observedIdentity: false },
	);
});

test("all deployment units stay under the dev namespace and user script", () => {
	const units = unitFiles(
		"/home/operator/.local/share/bitovp-dev",
		"/opt/bitovp/node/bin/node",
	);
	assert.equal(Object.keys(units).length, 6);
	for (const [name, content] of Object.entries(units)) {
		assert.match(name, /^bitovp-dev-main-/);
		assert.doesNotMatch(
			content,
			/\bsudo\b|bitovp-worker\.service|bitovp-web\.service/,
		);
	}
	assert.match(units["bitovp-dev-main-update.timer"], /OnUnitInactiveSec=120s/);
	assert.match(units["bitovp-dev-main-update.service"], /flock/);
});

test("only marked owned slots may retire and current, rollback and cutover slots are preserved", () => {
	const owner = "f".repeat(32);
	const pending = `${"c".repeat(40)}-30000000cc`;
	const retired = `${"d".repeat(40)}-40000000dd`;
	const foreign = `${"e".repeat(40)}-50000000ee`;
	const records = [
		...[previous, candidate, pending, retired].map((slot) => ({
			slot,
			marker: { owner, slot },
		})),
		{ slot: foreign, marker: { owner: "e".repeat(32), slot: foreign } },
		{ slot: "published", marker: { owner, slot: "published" } },
		{ slot: `${"0".repeat(40)}-0000000000`, marker: { owner, slot: retired } },
	];
	assert.deepEqual(
		retirementPlan(records, owner, [previous, candidate, pending]),
		[retired],
	);
});

test("a failed revision backs off without holding up a newly merged commit", () => {
	const failure = { revision: "a".repeat(40), failedAt: 1_000_000 };
	assert(retryDeferred(failure, failure.revision, failure.failedAt + 1_000));
	assert(!retryDeferred(failure, "b".repeat(40), failure.failedAt + 1_000));
	assert(
		!retryDeferred(failure, failure.revision, failure.failedAt + 10 * 60_000),
	);
});
