import { expect, it } from "vitest";
import { canonicalEditingJson } from "./automatic-binding";
import { editingSha256 as browserDigest } from "./editing-sha256.browser";
import { editingSha256 as nodeDigest } from "./editing-sha256.node";
import { hashEditingEvidence } from "./verify-automatic-binding";

it("keeps existing evidence hashes identical in the editor and worker", () => {
	const text = "音声の確認 🎧\n\u0000 \u2028 e\u0301";
	for (const value of [
		"",
		text,
		{ startUs: 456, captions: [{ text, id: 1 }], approved: false },
		{ text: text.repeat(4096) },
	]) {
		const json = canonicalEditingJson(value);
		const expected = nodeDigest(json);
		expect(browserDigest(json)).toBe(expected);
		expect(hashEditingEvidence(value)).toBe(expected);
	}
});
