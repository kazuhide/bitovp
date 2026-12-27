import { isDeepStrictEqual } from "node:util";
import {
	buildPlan,
	DEFAULT_WIZARD_STATE,
	type WizardState,
} from "@bitovp/core/wizard";
import {
	buildLiveChannelPlan,
	DEFAULT_LIVE_WIZARD_STATE,
	type LiveWizardState,
} from "@/app/live/new/build-live-plan";
import { parseImportedLivePlan } from "@/app/live/new/live-plan-import";
import { FILE_OUTPUT_DEFAULT_STATE } from "@/app/vod/new/file-output";
import { parseImportedPlan } from "@/app/vod/new/plan-import";
import {
	readWizardDraftRecord,
	restoreLiveWizardDraft,
	restoreVodWizardDraft,
	WIZARD_DRAFT_MAX_SIZE,
	WIZARD_DRAFT_TTL,
	type WizardDraftKind,
	writeWizardDraft,
} from "@/lib/wizard-draft";
import { type Input, TARGETS } from "./search";

const slot = "fixture-draft";
const unrelated = "another-customer-draft";
const now = 1_800_000_000_000;
const sourceId = "44444444-4444-4444-8444-444444444444";
const outputId = "55555555-5555-4555-8555-555555555555";

function storageWith(raw?: string) {
	const slots = new Map([[unrelated, "preserve"]]);
	if (raw !== undefined) slots.set(slot, raw);
	return {
		getItem: (key: string) => slots.get(key) ?? null,
		setItem: (key: string, value: string) => {
			slots.set(key, value);
		},
		removeItem: (key: string) => {
			slots.delete(key);
		},
	};
}

function invariant(condition: unknown, code: string): asserts condition {
	if (!condition) throw new Error(code);
}

function document(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkDraftMuxings(
	kind: WizardDraftKind,
	data: Record<string, unknown>,
) {
	function finiteDuration(length: unknown) {
		invariant(
			length === undefined ||
				(typeof length === "number" && Number.isFinite(length)),
			"malformed-muxing-duration-survived-draft-read",
		);
	}
	if (kind === "live") finiteDuration(data.segmentLength);
	for (const name of kind === "vod"
		? ["videos", "audios", "subtitles"]
		: ["videos", "audios"]) {
		const rows = data[name];
		if (!Array.isArray(rows)) continue;
		for (const row of rows) {
			if (!record(row)) continue;
			const extra =
				kind === "vod" && Array.isArray(row.extraMuxings)
					? row.extraMuxings
					: [];
			for (const muxing of [row.muxing, ...extra]) {
				if (!record(muxing)) continue;
				finiteDuration(muxing.segmentLength);
				const mode = muxing.streamConditionsMode;
				if (kind === "vod") {
					invariant(
						mode === undefined ||
							mode === "DROP_MUXING" ||
							mode === "DROP_STREAM",
						"malformed-muxing-condition-survived-draft-read",
					);
				}
			}
		}
	}
}

function checkDraft(kind: WizardDraftKind, text: string) {
	const raw = document(text);
	const storage = storageWith(text);
	const loaded = readWizardDraftRecord(slot, kind, storage, now);
	invariant(
		storage.getItem(unrelated) === "preserve",
		"changed-unrelated-draft",
	);
	if (
		!record(raw) ||
		raw.kind !== kind ||
		typeof raw.version !== "number" ||
		!(kind === "vod" ? [1, 3] : [1, 2, 3, 4]).includes(raw.version) ||
		typeof raw.savedAt !== "number" ||
		raw.savedAt > now ||
		now - raw.savedAt >= WIZARD_DRAFT_TTL ||
		text.length > WIZARD_DRAFT_MAX_SIZE
	) {
		invariant(!loaded, "accepted-invalid-draft-envelope");
	}
	if (!loaded) {
		invariant(!storage.getItem(slot), "rejected-draft-retained");
		return null;
	}
	invariant(
		record(raw) && loaded.savedAt === raw.savedAt,
		"changed-draft-timestamp",
	);
	invariant(
		loaded.serialized === storage.getItem(slot),
		"draft-storage-disagrees-with-read",
	);
	checkDraftMuxings(kind, loaded.draft.value);
	const restored =
		kind === "vod"
			? restoreVodWizardDraft(DEFAULT_WIZARD_STATE, loaded.draft)
			: restoreLiveWizardDraft(DEFAULT_LIVE_WIZARD_STATE, loaded.draft);
	const name = loaded.draft.value.name;
	invariant(
		typeof name !== "string" || restored.name === name,
		"lost-draft-name",
	);
	const repeated = readWizardDraftRecord(slot, kind, storage, now);
	invariant(isDeepStrictEqual(loaded, repeated), "unstable-draft-read");
	return restored;
}

export function checkOperations(
	operations: readonly {
		step: string;
		refs: Record<string, string | string[]>;
	}[],
) {
	const seen = new Set<string>();
	for (const { step, refs } of operations) {
		invariant(!seen.has(step), "duplicate-operation-step");
		for (const ref of Object.values(refs).flat()) {
			invariant(seen.has(ref), "operation-ref-before-definition");
		}
		seen.add(step);
	}
}

function checkPlan(target: "vod-plan" | "live-plan", text: string) {
	const raw = document(text);
	const result =
		target === "vod-plan"
			? parseImportedPlan(text)
			: parseImportedLivePlan(text);
	invariant(result.ok === record(raw), "plan-reader-object-contract");
	if (!result.ok) {
		const invalidJson = raw === undefined;
		invariant(
			(result.errorKey === "wizardX.importNotValidJson") === invalidJson,
			"incorrect-plan-rejection",
		);
		return;
	}
	const { imported } = result;
	invariant(
		isDeepStrictEqual(raw, imported.raw),
		"plan-reader-changed-raw-document",
	);
	const evaluation = imported.evaluation;
	if (!evaluation.ok) {
		invariant(
			evaluation.zodMessage.length > 0,
			"missing-plan-shape-diagnostic",
		);
		return;
	}
	const blocked = evaluation.issues.some(({ level }) => level === "error");
	invariant(
		(evaluation.ops.length === 0) === blocked,
		"plan-preview-dispatch-boundary",
	);
	checkOperations(evaluation.ops);
}

export function verifyInput({ target, raw }: Input) {
	switch (target) {
		case "vod-draft":
			return checkDraft("vod", raw);
		case "live-draft":
			return checkDraft("live", raw);
		case "vod-plan":
		case "live-plan":
			return checkPlan(target, raw);
	}
}

function vodState(base: WizardState, name: string): WizardState {
	const copied = structuredClone(base);
	return {
		...copied,
		name,
		inputFiles: [
			{
				key: "main",
				inputKey: "main",
				kind: "S3",
				credentialId: sourceId,
				bucket: "synthetic-source",
				path: "picture.mov",
			},
		],
		output: {
			...copied.output,
			credentialId: outputId,
			bucket: "synthetic-delivery",
			basePath: "exports",
		},
	};
}

function draftSeed(kind: WizardDraftKind, state: unknown): Input {
	const raw = writeWizardDraft(slot, kind, state, 4, storageWith(), now);
	invariant(raw, "draft-seed-could-not-be-saved");
	return { target: `${kind}-draft`, raw };
}

export function seedInputs(): Input[] {
	const streaming = vodState(DEFAULT_WIZARD_STATE, "Synthetic stream");
	const file = vodState(FILE_OUTPUT_DEFAULT_STATE, "Synthetic video file");
	const captions = vodState(DEFAULT_WIZARD_STATE, "Synthetic captioned stream");
	captions.inputFiles.push({
		key: "captions",
		inputKey: "main",
		kind: "S3",
		credentialId: sourceId,
		bucket: "synthetic-source",
		path: "captions-jp.vtt",
	});
	captions.sources = {
		fileStreams: [{ key: "vtt-jp", inputFile: "captions" }],
	};
	captions.subtitles = [
		{
			source: "vtt-jp",
			extras: { key: "caption-ja" },
			language: "ja",
			label: "Japanese captions",
			muxing: { kind: "CHUNKED_TEXT", path: "captions", segmentLength: 4 },
		},
	];
	const live: LiveWizardState = structuredClone(DEFAULT_LIVE_WIZARD_STATE);
	live.name = "Synthetic Live";
	live.output.credentialId = outputId;
	live.output.bucket = "synthetic-delivery";
	live.output.basePath = "live/fixture";
	const liveDraft = draftSeed("live", live);
	const legacy = {
		...JSON.parse(liveDraft.raw),
		version: 1,
		step: 4,
		renditionSettings: undefined,
		advancedOptions: undefined,
	};
	const vodPlan = JSON.stringify(buildPlan(streaming));
	const filePlan = JSON.stringify(buildPlan(file));
	const captionsPlan = JSON.stringify(buildPlan(captions));
	const livePlan = JSON.stringify(buildLiveChannelPlan(live));
	for (const [result, name] of [
		[parseImportedPlan(vodPlan), "vod-stream-seed"],
		[parseImportedPlan(filePlan), "vod-file-seed"],
		[parseImportedPlan(captionsPlan), "vod-captions-seed"],
		[parseImportedLivePlan(livePlan), "live-seed"],
	] as const) {
		invariant(
			result.ok &&
				result.imported.evaluation.ok &&
				result.imported.evaluation.ops.length > 0,
			`${name}-could-not-compile`,
		);
	}
	return [
		draftSeed("vod", streaming),
		draftSeed("vod", file),
		draftSeed("vod", captions),
		liveDraft,
		{ target: "live-draft", raw: JSON.stringify(legacy) },
		{ target: "vod-plan", raw: vodPlan },
		{ target: "vod-plan", raw: filePlan },
		{ target: "vod-plan", raw: captionsPlan },
		{ target: "live-plan", raw: livePlan },
		...TARGETS.flatMap((target) =>
			["{", "[]", "{}"].map((raw) => ({ target, raw })),
		),
	];
}
