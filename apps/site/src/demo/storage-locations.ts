import type { StoragePresetWire } from "@bitovp/core";
import { DEMO_BUCKET, DEMO_STORAGE_ID } from "./fixtures";
import type { DemoRuntime } from "./runtime";
import { availableDemoStorage } from "./vod-input-samples";

export const DEMO_OUTPUT_ID = "de000000-0000-4000-8000-000000000410";
const base = {
	credentialId: DEMO_STORAGE_ID,
	bucket: DEMO_BUCKET,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};
export const defaultOutput: StoragePresetWire = {
	...base,
	id: DEMO_OUTPUT_ID,
	label: "Demo output",
	prefix: "encodings/",
	role: "OUTPUT",
};

export function demoLocations(runtime: DemoRuntime) {
	return runtime
		.read<StoragePresetWire[]>("locations", [
			{
				...base,
				id: "de000000-0000-4000-8000-000000000409",
				label: "Sample input",
				prefix: "samples/",
				role: "INPUT",
			},
			defaultOutput,
		])
		.filter((row) => availableDemoStorage(runtime, row.credentialId));
}

export function demoOutput(runtime: DemoRuntime, id?: string | null) {
	return id
		? demoLocations(runtime).find(
				(row) => row.id === id && row.role === "OUTPUT",
			)
		: undefined;
}

export function storageProvider(id: string) {
	return id === DEMO_STORAGE_ID ? "AWS_S3" : "GENERIC_S3";
}
