import type { StepLogEntry } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import { preflightAzureEncoderCredentials } from "./azure-encoder-admission";

const azureEntra = {
	tenantId: "2a1b4f67-149e-4871-90a4-a65bae17a3bd",
	clientId: "74b7454b-814b-418c-8203-07c1572c97b8",
	clientSecret: "fixture-secret",
};
const azureCredentialId = "00000000-0000-4000-8000-000000000014";

const sharedKey = {
	provider: "AZURE_BLOB" as const,
	config: { accountName: "account" },
	secret: { accountKey: "fixture-key" },
};
const entra = { ...sharedKey, secret: azureEntra };
const older: StepLogEntry = {
	step: "encoding:older",
	kind: "CREATE_ENCODING",
	payload: { encoderVersion: "2.272.9" },
	refs: {},
	status: "PENDING",
};
const newer: StepLogEntry = {
	...older,
	step: "encoding:newer",
	payload: { encoderVersion: "2.273.0" },
};
const output: StepLogEntry = {
	step: "output:archive",
	kind: "CREATE_OUTPUT_AZURE",
	payload: { credentialId: azureCredentialId },
	refs: {},
	status: "PENDING",
};
function muxing(encodingId: string): StepLogEntry {
	return {
		step: "mux",
		kind: "CREATE_MUXING_FMP4",
		payload: {},
		refs: { encodingId, mirrorOutputIds: [output.step] },
		status: "PENDING",
	};
}

it("keeps the admitted shared key for this attempt and sees rotation on the next attempt", async () => {
	const resolve = vi
		.fn()
		.mockResolvedValueOnce(sharedKey)
		.mockResolvedValue(entra);
	const entries = [older, output, muxing(older.step)];
	const admitted = await preflightAzureEncoderCredentials(entries, resolve);
	await expect(admitted(azureCredentialId)).resolves.toEqual(sharedKey);
	expect(resolve).toHaveBeenCalledTimes(1);
	await expect(
		preflightAzureEncoderCredentials(entries, resolve),
	).rejects.toThrow(/2\.273\.0/);
	expect(resolve).toHaveBeenCalledTimes(2);
});

it("uses the owning encoding version and leaves completed Azure resources bound on recovery", async () => {
	const resolve = vi.fn().mockResolvedValue(entra);
	const sibling = [older, newer, output, muxing(newer.step)];
	await expect(
		preflightAzureEncoderCredentials(sibling, resolve),
	).resolves.toBe(resolve);
	const completed = [
		older,
		{ ...output, status: "DONE" as const, resourceId: "existing-output" },
		muxing(older.step),
	];
	await expect(
		preflightAzureEncoderCredentials(completed, resolve),
	).resolves.toBe(resolve);
	expect(resolve).not.toHaveBeenCalled();
	await expect(
		preflightAzureEncoderCredentials(
			[older, output, muxing(older.step)],
			resolve,
		),
	).rejects.toThrow(/2\.273\.0/);
});
