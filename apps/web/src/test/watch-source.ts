/** Synthetic versioned S3 event. No storage driver is created in API tests. */
export function watchSourceFixture() {
	return {
		id: "receipt",
		watchRuleId: "rule",
		objectKey: "in/one.mp4",
		contentId: "s3-upload",
		createdAt: new Date(2),
		mtimeMs: null,
		size: 1000n,
		s3Event: { etag: "fixture", versionId: "original" },
		watchRule: {
			triggerMode: "AWS_S3_EVENT" as const,
			credentialId: "credential",
			bucket: "input",
			prefix: "in/",
			extensions: [] as string[],
			azureAccountName: null,
			credential: { provider: "AWS_S3" as const, updatedAt: new Date(1) },
		},
	};
}

export function watchHeadFixture() {
	return { size: 1000, etag: '"fixture"', versionId: "original" };
}
