import { expect, it } from "vitest";
import { z } from "zod";

it("uses interpreted validation before the first client object schema", async () => {
	const previous = z.config().jitless;
	try {
		z.config({ jitless: false });
		await import("./instrumentation-client");
		expect(z.config().jitless).toBe(true);
		const schema = z.object({ id: z.string().min(1) });
		expect(schema.safeParse({ id: "order-1" }).success).toBe(true);
		expect(schema.safeParse({ id: "" }).success).toBe(false);
	} finally {
		z.config({ jitless: previous });
	}
});
