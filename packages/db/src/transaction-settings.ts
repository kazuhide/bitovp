import type { AppTransactionClient } from "./client";

/** Keep the application option out of Prisma's native transaction options. */
export function transactionSettings(options: unknown): {
	nativeOptions: unknown;
	statementTimeoutMs?: number;
	lockTimeoutMs?: number;
} {
	if (
		!options ||
		typeof options !== "object" ||
		!("statementTimeoutMs" in options || "lockTimeoutMs" in options)
	)
		return { nativeOptions: options };
	const { statementTimeoutMs, lockTimeoutMs, ...nativeOptions } =
		options as Record<string, unknown>;
	if (
		statementTimeoutMs !== undefined &&
		(typeof statementTimeoutMs !== "number" ||
			!Number.isInteger(statementTimeoutMs) ||
			statementTimeoutMs < 1 ||
			statementTimeoutMs > 5000)
	)
		throw new Error("statementTimeoutMs must be an integer from 1 to 5000");
	if (
		lockTimeoutMs !== undefined &&
		(typeof lockTimeoutMs !== "number" ||
			!Number.isInteger(lockTimeoutMs) ||
			lockTimeoutMs < 1 ||
			statementTimeoutMs === undefined ||
			lockTimeoutMs > statementTimeoutMs)
	)
		throw new Error(
			"lockTimeoutMs must be an integer from 1 to statementTimeoutMs",
		);
	return { nativeOptions, statementTimeoutMs, lockTimeoutMs };
}

/** Return the native lazy promise so it can also lead a native batch. */
export function setStatementTimeout(
	tx: Pick<AppTransactionClient, "$queryRaw">,
	milliseconds: number,
	lockTimeoutMs?: number,
) {
	if (lockTimeoutMs !== undefined)
		return tx.$queryRaw`SELECT set_config('statement_timeout', ${`${milliseconds}ms`}, true),
			set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`;
	return tx.$queryRaw`SELECT set_config('statement_timeout', ${`${milliseconds}ms`}, true)`;
}
