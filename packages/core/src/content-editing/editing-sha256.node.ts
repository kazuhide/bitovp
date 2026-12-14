import { createHash } from "node:crypto";

export function editingSha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}
