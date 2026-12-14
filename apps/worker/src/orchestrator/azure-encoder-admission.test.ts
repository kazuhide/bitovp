import type { EncodingPlan, StepLogEntry } from "@bitovp/core";
import { expect, it, vi } from "vitest";
import {
	preflightAzureEncoderCredentials,
	vodAzureAccountCheck,
} from "./azure-encoder-admission";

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

const retained: Pick<EncodingPlan, "inputs" | "outputs"> = {
	inputs: [],
	outputs: [
		{
			kind: "AZURE",
			key: "archive",
			name: "Archive",
			credentialId: azureCredentialId,
			container: "media",
			expectedAccountName: "account",
		},
	],
};
const pinnedOutput = {
	...output,
	status: "DONE" as const,
	resourceId: "saved",
	payload: { ...output.payload, expectedAccountName: "account" },
};

it("checks a pin retained by either the plan or the completed step, even with a changed provider", async () => {
	for (const planPin of [true, false]) {
		const resolve = vi
			.fn()
			.mockResolvedValue({ ...sharedKey, provider: "AWS_S3" });
		const plan = planPin ? retained : { inputs: [], outputs: [] };
		const check = vodAzureAccountCheck(
			plan,
			[planPin ? { ...pinnedOutput, payload: output.payload } : pinnedOutput],
			resolve,
		);
		await expect(check?.()).rejects.toThrow(/Azure storage account changed/);
		expect(resolve).toHaveBeenCalledExactlyOnceWith(azureCredentialId);
	}
});

it("rejects conflicting pins and credential swaps without choosing a winning value", async () => {
	const resolve = vi.fn();
	for (const payload of [
		{ ...pinnedOutput.payload, expectedAccountName: "another" },
		{ ...pinnedOutput.payload, credentialId: "other" },
		{ ...pinnedOutput.payload, expectedAccountName: null },
	]) {
		const check = vodAzureAccountCheck(
			retained,
			[{ ...pinnedOutput, payload }],
			resolve,
		);
		await expect(check?.()).rejects.toThrow(/inconsistent Azure/i);
	}
	expect(resolve).not.toHaveBeenCalled();
});

it("reads a shared credential once per check and preserves unpinned legacy resources", async () => {
	const resolve = vi
		.fn()
		.mockResolvedValueOnce(sharedKey)
		.mockResolvedValue({ ...sharedKey, config: { accountName: "changed" } });
	const check = vodAzureAccountCheck(
		retained,
		[
			pinnedOutput,
			{ ...pinnedOutput, kind: "CREATE_INPUT_AZURE", step: "input:src" },
		],
		resolve,
	);
	if (!check) throw new Error("Expected Azure pin check");
	const admitted = await check();
	await expect(admitted(azureCredentialId)).resolves.toEqual(sharedKey);
	expect(resolve).toHaveBeenCalledOnce();
	await expect(check()).rejects.toThrow(/Azure storage account changed/);
	expect(
		vodAzureAccountCheck({ inputs: [], outputs: [] }, [output], resolve),
	).toBeUndefined();
	expect(resolve).toHaveBeenCalledTimes(2);
});
