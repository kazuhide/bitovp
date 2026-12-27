import { z } from "zod";

const id = z.string().trim().min(1);
export const liveVerificationTargetSchema = z.strictObject({
	channelId: id,
	runId: id,
	encodingId: id,
	generation: z.number().int().nonnegative(),
});
export const liveVerificationOperationSchema = z.strictObject({
	operation: z.enum(["feed", "record"]),
	requestId: id,
	bodySha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const liveVerificationRequestSchema = z.strictObject({
	verificationId: z.uuid(),
	target: liveVerificationTargetSchema,
	request: liveVerificationOperationSchema,
});
export type LiveVerificationRequest = z.infer<
	typeof liveVerificationRequestSchema
>;
export type LiveVerificationTarget = z.infer<
	typeof liveVerificationTargetSchema
>;
export type LiveVerificationOperation = z.infer<
	typeof liveVerificationOperationSchema
>;
export type LiveExecution = {
	verificationId: string;
	organizationId: string;
	scenario: string;
	target?: LiveVerificationTarget;
	feed?: LiveVerificationOperation & { issuedId?: string };
	record?: LiveVerificationOperation & { issuedId?: string };
};
export const LIVE_VERIFICATION_PATH = "/api/live-channels/verification/v1";
