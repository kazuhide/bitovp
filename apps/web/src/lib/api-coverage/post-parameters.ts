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
});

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

	const guiFields = new Map<string, Set<string>>();
	for (const { sdkMethod, access, target } of audit.entries) {
		if (access !== "gui-confirmed" || target.location !== "body") continue;
		const path = target.propertyPath.join(".").replaceAll(".[]", "[]");
		const fields = guiFields.get(sdkMethod) ?? new Set<string>();
		fields.add(path);
		guiFields.set(sdkMethod, fields);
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
		const confirmed = guiFields.get(endpoint.sdkMethod);
		counts.postOperations++;
		counts.documentedOperations += Number(row.status === "documented");
		counts.writableFields += row.fields.length;
		counts.guiConfirmedFields += row.fields.filter((field) =>
			confirmed?.has(field),
		).length;
		families.set(endpoint.family, counts);
	}

	const summary = emptyCounts();
	for (const counts of families.values()) {
		summary.postOperations += counts.postOperations;
		summary.documentedOperations += counts.documentedOperations;
		summary.writableFields += counts.writableFields;
		summary.guiConfirmedFields += counts.guiConfirmedFields;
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
