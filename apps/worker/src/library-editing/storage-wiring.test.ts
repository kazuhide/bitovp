import { readFileSync } from "node:fs";
import { matchesExpectedAzureAccount, SecretDecryptError } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import {
	readStorageSecretForSnapshot,
	StorageCredentialChangedError,
} from "../tenant/storage-credential";
import { bootstrapDeclarations } from "../testing/bootstrap-declarations";
import { WatchStorageConfigurationError } from "../watch/event-identity";

const { load } = bootstrapDeclarations(
	readFileSync(new URL("../index.ts", import.meta.url), "utf8"),
);

// Exercise what the production sweep actually receives, including dependencies
// captured by the tenant service. No queue, SDK or credential store is opened.
function setup(accountName: string, changed = false, provider = "AZURE_BLOB") {
	const get = vi.fn(async () => ({
		provider,
		config: { accountName },
		updatedAt: new Date(1),
	}));
	const revealSecret = vi.fn(async () => "{}");
	const revealVersioned = vi.fn(async () => ({
		provider,
		updatedAt: new Date(changed ? 2 : 1),
		secret: "{}",
	}));
	const open = vi.fn(() => ({}));
	const service = load(
		["editingBrowserFor", "processLibraryEditing", "watchBrowser"],
		{
			process: { env: {} },
			credentials: { get, revealVersioned, revealSecret },
			prisma: {},
			gpuGate: {},
			editingShutdownController: new AbortController(),
			matchesExpectedAzureAccount,
			readStorageSecretForSnapshot,
			StorageCredentialChangedError,
			SecretDecryptError,
			WatchStorageConfigurationError,
			tenantService: (factory: () => unknown) => factory(),
			createLibraryEditingSweep: (deps: { browserFor: unknown }) =>
				deps.browserFor,
			createBrowserForCredential: open,
		},
	);
	const browserFor = service.processLibraryEditing as (
		id: string,
		expectedAccountName?: string,
	) => Promise<unknown>;
	return {
		get,
		open,
		revealSecret,
		revealVersioned,
		browserFor,
		watchBrowser: service.watchBrowser as (
			id: string,
			source: unknown,
		) => Promise<unknown>,
	};
}

it.each([
	["moved", "AZURE_BLOB"],
	["original", "AWS_S3"],
] as const)("refuses a changed account or provider before source access (%s / %s)", async (account, provider) => {
	const test = setup(account, false, provider);
	await expect(test.browserFor("source", "original")).rejects.toThrow(
		"unavailable",
	);
	expect(test.get).toHaveBeenCalledWith("source");
	expect(test.revealSecret).not.toHaveBeenCalled();
	expect(test.revealVersioned).not.toHaveBeenCalled();
	expect(test.open).not.toHaveBeenCalled();
});
it("rejects rotation between checking the account and opening the storage driver", async () => {
	const test = setup("original", true);
	await expect(test.browserFor("source", "original")).rejects.toThrow(
		"changed",
	);
	expect(test.open).not.toHaveBeenCalled();
});
it("opens the checked account and passes the worker read deadline", async () => {
	const test = setup("original");
	await test.browserFor("source", "original");
	expect(test.revealVersioned).toHaveBeenCalledWith("source");
	expect(test.open).toHaveBeenCalledWith(
		expect.objectContaining({
			provider: "AZURE_BLOB",
			config: { accountName: "original" },
		}),
		expect.objectContaining({ readTimeoutMs: 25000 }),
	);
});

it("does not create a Watch Folder reader if the confirmed Azure revision changed", async () => {
	const test = setup("original", true);
	await expect(
		test.watchBrowser("source", {
			provider: "AZURE_BLOB",
			accountName: "original",
		}),
	).rejects.toBeInstanceOf(WatchStorageConfigurationError);
	expect(test.open).not.toHaveBeenCalled();
	expect(test.revealSecret).not.toHaveBeenCalled();
});
