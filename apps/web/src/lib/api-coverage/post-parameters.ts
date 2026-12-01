type PostEndpoint = {
	sdkMethod: string;
	httpVerb: string;
	path: string;
	family: string;
};

type PostInventory = {
	schemaVersion: number;
	sdkVersion: string;
	reviewedAt: string;
	operations: {
		sdkMethod: string;
		path: string;
		status: string;
		fields: string[];
	}[];
};

type ParameterAudit = {
	sdkVersion: string;
	entries: {
		sdkMethod: string;
		access: string;
		target: { location: string; propertyPath: string[] };
	}[];
};

type Counts = {
	postOperations: number;
	documentedOperations: number;
	writableFields: number;
	guiConfirmedFields: number;
	automaticConfirmedFields: number;
};

export type PostParameterCoverage = {
	sdkVersion: string;
	reviewedAt: string;
	summary: Counts;
	families: ({ family: string } & Counts)[];
};

const emptyCounts = (): Counts => ({
	postOperations: 0,
	documentedOperations: 0,
	writableFields: 0,
	guiConfirmedFields: 0,
	automaticConfirmedFields: 0,
});

function postFieldInScope(sdkMethod: string, field: string): boolean {
	const name = field.slice(field.lastIndexOf(".") + 1);
	if (name === "name" || name === "description") return false;
	if (name === "customData") return sdkMethod === "encoding.encodings.create";
	if (
		sdkMethod.startsWith("encoding.manifests.smooth.") ||
		sdkMethod === "encoding.inputs.sftp.create" ||
		sdkMethod === "encoding.outputs.sftp.create" ||
		sdkMethod.startsWith("encoding.encodings.muxings.progressiveWebm.drm.") ||
		(sdkMethod === "encoding.manifests.hls.media.subtitles.create" &&
			field === "drmId") ||
		(sdkMethod === "encoding.encodings.streams.create" &&
			field.startsWith("outputs[].")) ||
		sdkMethod ===
			"encoding.manifests.dash.periods.adaptationsets.representations.cmaf.contentprotection.create" ||
		(sdkMethod === "encoding.encodings.start" && field.startsWith("trimming."))
	)
		return false;
	if (!sdkMethod.startsWith("encoding.encodings.muxings.")) return true;
	if (
		sdkMethod.endsWith(".drm.marlin.create") ||
		sdkMethod.endsWith(".drm.primetime.create") ||
		(sdkMethod.endsWith(".drm.cenc.create") &&
			(field === "marlin" || field === "enablePiffCompatibility"))
	)
		return false;
	// Bitmovin's Progressive TS AES POST requires iv to be omitted or empty.
	return !(
		sdkMethod === "encoding.encodings.muxings.progressiveTs.drm.aes.create" &&
		field === "iv"
	);
}

export function buildPostParameterCoverage(
	census: { provenance: { sdkVersion: string }; endpoints: PostEndpoint[] },
	inventory: PostInventory,
	audit: ParameterAudit,
	installedSdkVersion: string,
): PostParameterCoverage | null {
	if (
		[census.provenance.sdkVersion, inventory.sdkVersion, audit.sdkVersion].some(
			(version) => version !== installedSdkVersion,
		)
	) {
		return null;
	}

	const posts = census.endpoints.filter(({ httpVerb }) => httpVerb === "POST");
	const byMethod = new Map(
		inventory.operations.map((row) => [row.sdkMethod, row]),
	);
	if (
		inventory.schemaVersion !== 1 ||
		byMethod.size !== inventory.operations.length ||
		byMethod.size !== posts.length
	) {
		throw new Error(
			"POST inventory must enumerate each SDK POST operation once",
		);
	}

	const supportedFields = new Map<string, Map<string, "gui" | "automatic">>();
	for (const { sdkMethod, access, target } of audit.entries) {
		if (target.location !== "body") continue;
		if (access !== "gui-confirmed" && access !== "automatic-confirmed")
			continue;
		const path = target.propertyPath.join(".").replaceAll(".[]", "[]");
		const fields = supportedFields.get(sdkMethod) ?? new Map();
		if (fields.get(path) !== "gui") {
			fields.set(path, access === "gui-confirmed" ? "gui" : "automatic");
		}
		supportedFields.set(sdkMethod, fields);
	}

	const families = new Map<string, { family: string } & Counts>();
	for (const endpoint of posts) {
		const row = byMethod.get(endpoint.sdkMethod);
		if (
			!row ||
			row.path !== endpoint.path ||
			!["documented", "unavailable"].includes(row.status) ||
			(row.status === "unavailable" && row.fields.length > 0) ||
			new Set(row.fields).size !== row.fields.length
		) {
			throw new Error(`Invalid POST inventory row for ${endpoint.sdkMethod}`);
		}
		const counts = families.get(endpoint.family) ?? {
			family: endpoint.family,
			...emptyCounts(),
		};
		const confirmed = supportedFields.get(endpoint.sdkMethod);
		counts.postOperations++;
		counts.documentedOperations += Number(row.status === "documented");
		for (const field of row.fields) {
			if (!postFieldInScope(endpoint.sdkMethod, field)) continue;
			counts.writableFields++;
			const mode = confirmed?.get(field);
			counts.guiConfirmedFields += Number(mode === "gui");
			counts.automaticConfirmedFields += Number(mode === "automatic");
		}
		families.set(endpoint.family, counts);
	}

	const summary = emptyCounts();
	for (const counts of families.values()) {
		summary.postOperations += counts.postOperations;
		summary.documentedOperations += counts.documentedOperations;
		summary.writableFields += counts.writableFields;
		summary.guiConfirmedFields += counts.guiConfirmedFields;
		summary.automaticConfirmedFields += counts.automaticConfirmedFields;
	}
	return {
		sdkVersion: inventory.sdkVersion,
		reviewedAt: inventory.reviewedAt,
		summary,
		families: [...families.values()].sort((a, b) =>
			a.family.localeCompare(b.family),
		),
	};
}
