import {
	createPerTitleKeyMatcher,
	hasPerTitleDirectoryVariable,
} from "../live/filename-language";
import {
	PER_TITLE_SCHEMA_VERSION,
	type PerTitleResultStream,
	type PerTitleResultsSnapshot,
} from "../plan/per-title-results";
import {
	isQcMirrorOutputPath,
	QC_MIRROR_MUXING_TYPES,
	qcMirrorFilename,
	qcMirrorMuxingKind,
} from "../plan/qc-mirror";

/**
 * The per-title VMAF POPULATION, taken from the ladder the provider actually
 * built .
 *
 * A per-title rendition is ONE plan entry that the encoder expands into N
 * rungs at run time; the QC mirror follows each rung into its resolved
 * `{height}p_{bitrate}_{uuid}/qc/` directory. The runner used to discover the
 * rungs by LISTING the bucket under the template's prefix inside a time window
 * — which is a guess at the population: a rung whose mirror was never written
 * simply did not appear (so the ladder looked complete and the gate passed it),
 * and a listing that found nothing ERRORed the whole job, every other rung
 * with it.
 *
 * `CAPTURE_PER_TITLE_RESULTS` already records the ladder the provider built
 * (`PerTitleResultsSnapshot`: one stream per rung, attributed to its template
 * rendition, with every muxing's resolved output path). That is the population.
 * A rung whose snapshot carries no QC-mirror muxing is reported as UNMEASURED —
 * by name, with the reason — so the gate can hold it against the bar instead
 * of never hearing about it.
 */

/** Exact provider identity of the QC output selected for one RESULT stream. */
export type PerTitleProviderResult = {
	streamId: string;
	muxingId: string;
	outputId: string;
	/** Provider-resolved output directory, slash-terminated. */
	resolvedPath: string;
};

export type PerTitleRung =
	| {
			variant: string;
			streamId: string;
			/** The mirror's exact object key — no listing, no time window. */
			key: string;
			/**
			 * Exact RESULT → muxing → output identity retained by current captures.
			 * Absent only on legacy snapshots whose output row predates outputId
			 * capture; those snapshots cannot support exact release verification.
			 */
			providerResult?: PerTitleProviderResult;
	  }
	| {
			variant: string;
			streamId: string;
			missing: true;
			reason: string;
	  };

function normalizeDir(path: string): string {
	return path.endsWith("/") ? path : `${path}/`;
}

/**
 * Use every resolved variable-bearing component, in order, preserving its
 * boundaries. A height alone is not a rung identity. A closed fixed template
 * may have a literal destination, in which case keep its parent as the label.
 */
export function perTitleVariantFromPath(
	path: string,
	templatePath?: string,
): string | undefined {
	const parts = path.split("/");
	if (templatePath !== undefined) {
		const values = templatePath
			.split("/")
			.flatMap((part, i) =>
				hasPerTitleDirectoryVariable(part) ? [parts[i]] : [],
			);
		if (values.length && values.every(Boolean)) return values.join("/");
	}
	const directories = parts.filter(Boolean);
	const qcAt = directories.lastIndexOf("qc");
	return directories[qcAt < 0 ? directories.length - 1 : Math.max(0, qcAt - 1)];
}

/** Use the same exact template expansion for capture, listing and playback. */
export function createPerTitleQcKeyMatcher(template: string) {
	const match = createPerTitleKeyMatcher(template);
	const variables = template
		.split("/")
		.flatMap((part, i) => (hasPerTitleDirectoryVariable(part) ? [i] : []));
	return (key: string) => {
		const parts = key.split("/");
		for (const i of variables) {
			const part = parts[i];
			if (
				!part ||
				part === "." ||
				part === ".." ||
				part.includes("\\") ||
				hasPerTitleDirectoryVariable(part)
			)
				return "NO_MATCH" as const;
		}
		return match(key);
	};
}

type CapturedMuxing = PerTitleResultStream["muxings"][number];

/** A delivery file can also end up in a directory named qc. Bind both the
 * compiler's exact filename and resolved key, independent of provider order. */
export function createPerTitleMirrorMatcher(
	renditionKey: string,
	codec: string,
	template?: string,
	allowLegacyFilename = false,
) {
	const filename = qcMirrorFilename(renditionKey, codec);
	const kind = qcMirrorMuxingKind(codec);
	const match =
		template === undefined ? undefined : createPerTitleQcKeyMatcher(template);
	return (
		muxing: CapturedMuxing,
		output: CapturedMuxing["outputs"][number],
	) => {
		const type = muxing.muxingType.toUpperCase();
		if (
			!QC_MIRROR_MUXING_TYPES.has(type) ||
			(type === "MP4") !== (kind === "MP4") ||
			(muxing.filename !== filename &&
				!(allowLegacyFilename && muxing.filename === undefined)) ||
			!output.outputPath ||
			!isQcMirrorOutputPath(output.outputPath)
		)
			return false;
		return (
			!match || match(normalizeDir(output.outputPath) + filename) === "MATCH"
		);
	};
}

export function perTitleRungsFromSnapshot(
	snapshot: PerTitleResultsSnapshot,
	target: {
		renditionKey: string;
		codec: string;
		/** Provider output resource created for the target's exact outputKey. */
		providerOutputId: string;
		/** The compiler's templated mirror path — names the placeholder depth. */
		distorted?: { path: string; matchPath?: string };
	},
): PerTitleRung[] {
	const templatePath = target.distorted?.path;
	const filename = qcMirrorFilename(target.renditionKey, target.codec);
	const matches = createPerTitleMirrorMatcher(
		target.renditionKey,
		target.codec,
		target.distorted?.matchPath ?? templatePath,
		(snapshot.schemaVersion ?? 0) < PER_TITLE_SCHEMA_VERSION,
	);
	const rungs: PerTitleRung[] = [];
	const owners = new Map<string, boolean>();
	for (const stream of snapshot.streams) {
		const selected = stream.templateRendition === target.renditionKey;
		let mirror: PerTitleProviderResult | undefined;
		for (const muxing of stream.muxings) {
			for (const output of muxing.outputs) {
				if (
					output.outputId !== target.providerOutputId ||
					!output.outputPath ||
					!matches(muxing, output)
				)
					continue;
				const resolvedPath = normalizeDir(output.outputPath);
				// An unattributed RESULT could have overwritten the selected object too.
				const priorSelected = owners.get(resolvedPath);
				if (priorSelected !== undefined && (priorSelected || selected))
					throw new Error(
						"Ambiguous Per-Title QC mirror object shared by multiple RESULT outputs",
					);
				owners.set(resolvedPath, selected);
				if (!selected) continue;
				if (mirror)
					throw new Error(
						"Ambiguous Per-Title QC mirror for one RESULT on the requested output",
					);
				mirror = {
					streamId: stream.streamId,
					muxingId: muxing.muxingId,
					outputId: output.outputId,
					resolvedPath,
				};
			}
		}
		if (!selected) continue;
		if (mirror) {
			rungs.push({
				variant:
					perTitleVariantFromPath(mirror.resolvedPath, templatePath) ??
					stream.streamId,
				streamId: stream.streamId,
				key: mirror.resolvedPath + filename,
				providerResult: mirror,
			});
			continue;
		}
		const allOutputs = stream.muxings.flatMap((m) => [
			...m.outputs,
			...m.drm.flatMap((d) => d.outputs),
		]);
		const anyDir =
			allOutputs.find((o) => o.outputId === target.providerOutputId)
				?.outputPath ??
			allOutputs
				.map((o) => o.outputPath)
				.find((p): p is string => p !== undefined);
		rungs.push({
			variant:
				(anyDir && perTitleVariantFromPath(anyDir, templatePath)) ??
				stream.streamId,
			streamId: stream.streamId,
			missing: true,
			reason:
				stream.muxings.length === 0
					? "the captured rung has no muxings at all"
					: `the captured rung has ${stream.muxings.length} muxing(s) and none is a QC mirror for provider output ${target.providerOutputId} under a qc/ directory`,
		});
	}
	return rungs;
}

/**
 * Every DIRECTORY the captured per-title ladder actually wrote into — the run's
 * own rung set, taken WITHOUT attribution.
 *
 * `perTitleRungsFromSnapshot` above needs `templateRendition`, so it inherits
 * `attributeResult`'s abstention: on a ladder carrying more than one template of
 * the result's codec it returns nothing at all ( — 10 of the 14
 * per-title fixtures are that shape). That abstention is right for the question
 * it answers, "which template produced this rung?", and it is the wrong gate for
 * the question a verifier asks, which is only ever "did THIS run write this
 * object?". A rung's resolved output paths sit in the snapshot whether or not
 * anything can say which template made it, so this reads them directly and never
 * consults `templateRendition`.
 *
 * Every muxing's `outputs`, plus the outputs each DRM row routes through: a
 * DRM'd per-title muxing has no destination of its own and reaches storage only
 * through its DRM rows, so reading `muxings[].outputs` alone would miss a DRM'd
 * plan's whole ladder.
 *
 * Directories, slash-terminated, de-duplicated and sorted. The snapshot does not
 * record which output KEY a path belongs to, so a caller can only use this as a
 * superset-safe ADDITION to what the plan declares — never as a replacement.
 */
export function perTitleRungDirsFromSnapshot(
	snapshot: PerTitleResultsSnapshot,
): string[] {
	const dirs = new Set<string>();
	for (const stream of snapshot.streams) {
		for (const muxing of stream.muxings) {
			for (const output of [
				...muxing.outputs,
				...muxing.drm.flatMap((d) => d.outputs),
			]) {
				const path = output.outputPath;
				if (path !== undefined && path !== "") {
					dirs.add(normalizeDir(path));
				}
			}
		}
	}
	return [...dirs].sort();
}
