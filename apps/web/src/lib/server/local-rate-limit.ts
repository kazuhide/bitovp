// Isolated unit tests and development without an explicitly configured Redis.
export function createFixedWindowLimiter(options: {
	limit: number;
	windowMs: number;
}) {
	const windows = new Map<string, { count: number; resetAt: number }>();

	function sweep(now: number) {
		if (windows.size < 10_000) {
			return;
		}
		for (const [key, value] of windows) {
			if (now >= value.resetAt) {
				windows.delete(key);
			}
		}
	}

	return {
		/** Returns false when the key exceeded the window's budget. */
		check(key: string, now: number = Date.now()): boolean {
			sweep(now);
			const window = windows.get(key);
			if (!window || now >= window.resetAt) {
				windows.set(key, { count: 1, resetAt: now + options.windowMs });
				return true;
			}
			window.count++;
			return window.count <= options.limit;
		},
	};
}

export function createTokenBucketLimiter(options: {
	capacity: number;
	refillPerMinute: number;
}) {
	const buckets = new Map<string, { tokens: number; updatedAt: number }>();
	const refillPerMs = options.refillPerMinute / 60_000;
	const fullAfterMs = options.capacity / refillPerMs;

	function sweep(now: number) {
		if (buckets.size < 10_000) {
			return;
		}
		for (const [key, bucket] of buckets) {
			if (now - bucket.updatedAt >= fullAfterMs) {
				buckets.delete(key);
			}
		}
	}

	return {
		/**
		 * Is a token available, WITHOUT consuming one?
		 *
		 * Needed because a budget charged only after the work it accounts for
		 * cannot limit that work — it only relabels the response. `take` after
		 * verification turns 401 into 429 while every guess still runs; `peek`
		 * before it is what actually stops one (review catch: 188 guesses/sec
		 * measured through a budget nominally set to 40/min).
		 *
		 * Deliberately does not refill-on-read beyond what `take` would compute, so
		 * peek and take agree about the same instant.
		 */
		peek(key: string, now: number = Date.now()): boolean {
			const bucket = buckets.get(key);
			if (!bucket) {
				return options.capacity >= 1;
			}
			const refilled = Math.min(
				options.capacity,
				bucket.tokens + Math.max(0, now - bucket.updatedAt) * refillPerMs,
			);
			return refilled >= 1;
		},

		/** Consumes one token; false when the bucket is empty. */
		take(key: string, now: number = Date.now()): boolean {
			sweep(now);
			const bucket = buckets.get(key);
			if (!bucket) {
				buckets.set(key, { tokens: options.capacity - 1, updatedAt: now });
				return true;
			}
			const refilled = Math.min(
				options.capacity,
				bucket.tokens + Math.max(0, now - bucket.updatedAt) * refillPerMs,
			);
			bucket.updatedAt = Math.max(bucket.updatedAt, now);
			if (refilled < 1) {
				bucket.tokens = refilled;
				return false;
			}
			bucket.tokens = refilled - 1;
			return true;
		},
	};
}
