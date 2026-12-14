import type { CredentialStore } from "@bitovp/db";
import { expect, it, vi } from "vitest";
import { createWorkerStorageCredentialResolver } from "./worker-context";

function storage(provider: string, updatedAt: number, secret = "{}") {
	const get = vi.fn(async () => ({
		provider: "AZURE_BLOB",
		updatedAt: new Date(1),
		config: { accountName: "original" },
	}));
	const revealVersioned = vi.fn(async () => ({
		id: "id",
		provider,
		updatedAt: new Date(updatedAt),
		secret,
	}));
	const revealSecret = vi.fn(async () => secret);
	const resolve = createWorkerStorageCredentialResolver({
		get,
		revealVersioned,
		revealSecret,
	} as unknown as CredentialStore);
	return { resolve, revealSecret, revealVersioned };
}
it.each([
	["AZURE_BLOB", 2],
	["AWS_S3", 1],
] as const)("cannot pair account configuration with another revision (%s / %s)", async (provider, stamp) => {
	const deps = storage(provider, stamp);
	await expect(deps.resolve("id")).rejects.toThrow("changed");
	expect(deps.revealSecret).not.toHaveBeenCalled();
});
it("never includes the stored JSON text in a decode error", async () => {
	const deps = storage("AZURE_BLOB", 1, "fixture-secret");
	await expect(deps.resolve("id")).rejects.toThrow(
		/^Invalid storage credential data$/,
	);
});
it("uses the selected revision for both configuration and storage data", async () => {
	const deps = storage("AZURE_BLOB", 1, '{"field":"value"}');
	await expect(deps.resolve("id")).resolves.toMatchObject({
		provider: "AZURE_BLOB",
		updatedAt: new Date(1),
		config: { accountName: "original" },
		secret: { field: "value" },
	});
	expect(deps.revealVersioned).toHaveBeenCalledExactlyOnceWith("id");
});
