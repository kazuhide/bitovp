import { z } from "zod";
import {
	AVC_ENCODERS,
	isLocalGpuEnabled,
	resolveAvcHardware,
} from "./local-avc";

// Invalid retention values must never shorten an existing history.
function optionalRetentionDays(minimum = 1) {
	return z
		.string()
		.regex(/^(0|[1-9][0-9]{0,4})$/)
		.transform(Number)
		.refine(
			(days) => days === 0 || days >= minimum,
			`Use 0 to disable or at least ${minimum} days`,
		)
		.optional();
}

/**
 * Server-side environment. Local URLs name the restricted runtime role;
 * db:runtime:prepare supplies its private password. Secrets (Bitmovin API keys, storage
 * credentials) are NOT env vars — they live encrypted in Postgres
 * (ARCHITECTURE §10); only the MASTER_KEY that wraps them is env-provided,
 * and it is validated where it is consumed (packages/core crypto, P0 PR2).
 */
const envSchema = z.object({
	BITOVP_AWS_WATCH_SYNC_SOCKET: z.string().optional(),
	BITOVP_AWS_WATCH_LAMBDA_ARN: z.string().optional(),
	NODE_ENV: z
		.enum(["development", "test", "production"])
		.default("development"),
	DATABASE_URL: z
		.string()
		.min(1)
		.default("postgresql://bitovp_runtime@localhost:5432/bitovp"),
	REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
	/**
	 * Webhook signature MASTER secret (WP-G G-1). Optional on purpose: when
	 * unset, the app generates 32 random bytes at first use and keeps them
	 * AES-encrypted under MASTER_KEY in `AppSetting` — the env value wins
	 * whenever it is present. Per-registration keys are derived from it
	 * (`packages/core/src/webhooks/keys.ts`); it is also the key the LEGACY
	 * receiver at `/api/webhooks/bitmovin` verifies hand-registered hooks with.
	 */
	BITMOVIN_WEBHOOK_SECRET: z.string().min(1).optional(),
	/**
	 * Public base URL — the `static` ingress mode's answer (WP-G G-1). Read by
	 * the WORKER's ingress monitor, which persists the resolved value under
	 * `AppSetting[ingress.current]`; the web app reads that row, never this
	 * variable, so registration, the Host allowlist and the settings screen
	 * cannot disagree. Also the users-mode TLS commitment (apps/web auth
	 * config) and the notify bus's absolute-link base.
	 */
	PUBLIC_BASE_URL: z.string().min(1).optional(),
	/**
	 * How the public ingress is discovered (WP-G G-1): `static` (default —
	 * PUBLIC_BASE_URL as-is), `quick-tunnel` (ask the cloudflared sidecar's
	 * metrics endpoint for its *.trycloudflare.com hostname), `named-tunnel`
	 * (INGRESS_HOSTNAME, https), `none`. Validated where it is consumed
	 * (`parseIngressConfig`) so a typo fails the worker loudly rather than
	 * silently turning webhooks off.
	 */
	INGRESS_MODE: z.string().min(1).optional(),
	/** `named-tunnel`: the public hostname the tunnel serves (no scheme). */
	INGRESS_HOSTNAME: z.string().min(1).optional(),
	/**
	 * `quick-tunnel`: where the sidecar's `/quicktunnel` endpoint is. Default
	 * `http://ingress:20241/quicktunnel` (the compose service); a host
	 * `pnpm dev` worker beside a compose sidecar uses the published loopback
	 * port, `http://127.0.0.1:20241/quicktunnel`.
	 */
	INGRESS_QUICKTUNNEL_METRICS_URL: z.string().min(1).optional(),
	/** ffmpeg/ffprobe binaries (P3 feeder, P4 VMAF). PATH lookup by default. */
	FFMPEG_PATH: z.string().min(1).default("ffmpeg"),
	FFPROBE_PATH: z.string().min(1).default("ffprobe"),
	BITOVP_LOCAL_GPU_ENABLED: z.enum(["true", "false", "1", "0"]).default("true"),
	BITOVP_AVC_ENCODER: z.enum(AVC_ENCODERS).optional(),
	BITOVP_VAAPI_DEVICE: z.string().optional(),
	MEDIAINFO_PATH: z
		.string()
		.min(1)
		.default("/usr/local/bin/bitovp-file-qc-mediainfo"),
	/** Keep the patched Linux tools together without replacing shared GPU tools. */
	FILE_QC_BIN_DIR: z
		.string()
		.startsWith("/")
		.refine((dir) => !dir.includes("\0") && !dir.split("/").includes(".."))
		.optional(),
	/** Override with an absolute path on the local QC scratch volume. */
	FILE_QC_WORKDIR: z.string().min(1).optional(),
	/** Feeder source spool directory (default: <os tmpdir>/bitovp-feeder). */
	FEEDER_SPOOL_DIR: z.string().min(1).optional(),
	/** VMAF runner working directory (default: <os tmpdir>/bitovp-vmaf). */
	VMAF_WORKDIR: z.string().min(1).optional(),
	/**
	 * Directory holding the libvmaf model JSONs (Dockerfile sets it to
	 * /opt/vmaf/model). The runner uses `model=version=` (compiled-in models)
	 * by default; this is only needed if a plan ever names a model the build
	 * does not embed, addressed by `model=path=$VMAF_MODEL_DIR/<model>.json`.
	 */
	VMAF_MODEL_DIR: z.string().min(1).optional(),
	/** Experimental local VOD decoding; CPU is unchanged unless explicitly enabled. */
	VMAF_DECODE_BACKEND: z.enum(["cpu", "auto", "cuda"]).default("cpu"),
	/** Owned experimental GPU scoring; bundled libvmaf CPU scoring remains the default. */
	VMAF_SCORING_BACKEND: z.enum(["cpu", "cuda", "vulkan"]).default("cpu"),
	/** Separate owned native scorer; never used by Live or cloud execution. */
	VMAF_NATIVE_PATH: z.string().min(1).optional(),
	/** Reuse whole-frame CPU-verified owned scores on eligible manual retries. */
	VMAF_REUSE_VERIFIED_NATIVE_RESULTS: z.enum(["0", "1"]).default("0"),
	/** Both worker entrypoints must agree on the VMAF queue's owner. */
	VMAF_QUEUE_OWNER: z.enum(["worker", "dedicated"]).default("worker"),
	/** Device index among GPUs visible to the selected local backend. */
	VMAF_GPU_DEVICE: z.coerce.number().int().nonnegative().safe().default(0),
	/** Optional local VOD binary, independent of the Live feeder and cloud image. */
	VMAF_FFMPEG_PATH: z.string().min(1).optional(),
	/** Native HDR scoring uses an independently pinned, color-aware runtime. */
	VMAF_HDR_FFMPEG_PATH: z.string().min(1).optional(),
	VMAF_HDR_FFPROBE_PATH: z.string().min(1).optional(),
	VMAF_HDR_MODEL_DIR: z.string().min(1).optional(),
	/**
	 * Local quality settings: CONCURRENCY caps simultaneous mirrors and THREADS
	 * fixes libvmaf threads per pair. Missing values are selected from the CPU
	 * quota, memory headroom and probed video metadata. Neither changes quality
	 * settings or frame sampling; memory admission can reduce actual overlap.
	 */
	VMAF_CONCURRENCY: z.coerce.number().int().positive().optional(),
	/**
	 * How many worker deaths a long-running job survives before BullMQ retires
	 * it . Validated here rather than parsed with bare `Number`
	 * at the call site: `Number("")` is 0, which BullMQ reads as "never fail" —
	 * the exact inverse of the invariant the stall policy states — and `??`
	 * does not catch the empty string a `KEY=` line in a .env produces. That is
	 * what `loadEnv`'s own blank-stripping above exists for.
	 */
	WORKER_MAX_STALLED_COUNT: z.coerce.number().int().positive().optional(),
	VMAF_THREADS: z.coerce.number().int().positive().optional(),
	/** : age-based prune of StorageInspection rows (days). The rows
	    hold CUSTOMER data (bucket, key, probed media metadata) and accumulated
	    forever; the prune rides the heartbeat sweep. 0 disables. */
	INSPECTION_RETENTION_DAYS: z.coerce.number().int().nonnegative().optional(),
	ACCESS_EVENT_RETENTION_DAYS: optionalRetentionDays(),
	AUDIT_READ_RETENTION_DAYS: optionalRetentionDays(),
	ALERT_EVENT_RETENTION_DAYS: optionalRetentionDays(),
	// Startup profiles expose a full year of history.
	STARTUP_SAMPLE_RETENTION_DAYS: optionalRetentionDays(365),
	/**
	 * Frame subsample stride (libvmaf `n_subsample`); default unset = full
	 * precision. When > 1, libvmaf scores every Nth frame — faster, but a sparser
	 * per-frame series and a less-reliable min (the pooled mean is barely
	 * affected). Opt-in: scoring accuracy is unchanged unless this is set.
	 */
	VMAF_SUBSAMPLE: z.coerce.number().int().positive().optional(),
	/**
	 * Hostnames allowed to receive vaulted credentials (COVERAGE C22): the
	 * encoder POSTs the Kantar login/password and ESAM POIS pair to whatever
	 * host the plan names, so this is the only setting that stops a plan author
	 * choosing the destination. Comma-separated; exact hostnames, or
	 * `.example.com` for subdomains. Unset = no restriction, and plan validation
	 * says so out loud rather than passing quietly (see plan/egress.ts).
	 */
	SECRET_EGRESS_ALLOWED_HOSTS: z.string().optional(),
	/** Internal deployment opt-in; never inferred from an account label. */
	BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID: z.uuid().optional(),
	/** Retained to reject retired or unknown deployment configuration at startup. */
	DEPLOYMENT_PROFILE: z.literal("UNRESTRICTED").default("UNRESTRICTED"),
});

export type Env = z.infer<typeof envSchema>;

/** Validate only the capability at Web startup, without changing legacy startup requirements. */
export function validateLocalGpuEnvironment(
	source: NodeJS.ProcessEnv = process.env,
) {
	const enabled = envSchema.shape.BITOVP_LOCAL_GPU_ENABLED.safeParse(
		source.BITOVP_LOCAL_GPU_ENABLED || undefined,
	);
	if (!enabled.success)
		throw new Error(
			"Invalid environment: BITOVP_LOCAL_GPU_ENABLED must be true, false, 1 or 0",
		);
	if (isLocalGpuEnabled({ BITOVP_LOCAL_GPU_ENABLED: enabled.data })) return;
	const conflicts = [
		source.BITOVP_AVC_ENCODER && "BITOVP_AVC_ENCODER",
		source.BITOVP_VAAPI_DEVICE && "BITOVP_VAAPI_DEVICE",
		source.VMAF_SCORING_BACKEND &&
			source.VMAF_SCORING_BACKEND !== "cpu" &&
			"VMAF_SCORING_BACKEND",
		source.VMAF_DECODE_BACKEND &&
			source.VMAF_DECODE_BACKEND !== "cpu" &&
			"VMAF_DECODE_BACKEND",
		source.BITOVP_LOCAL_SEMANTIC_ENABLED === "1" &&
			"BITOVP_LOCAL_SEMANTIC_ENABLED",
	].filter(Boolean);
	if (conflicts.length)
		throw new Error(
			`BITOVP_LOCAL_GPU_ENABLED=false conflicts with ${conflicts.join(", ")}`,
		);
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
	// Blank lines in .env templates (KEY=) mean "unset", not "empty string"
	// — otherwise copying .env.example crashes on optional vars.
	const cleaned = Object.fromEntries(
		Object.entries(source).filter(
			([, value]) => value !== undefined && value !== "",
		),
	) as NodeJS.ProcessEnv;
	validateLocalGpuEnvironment(cleaned);
	if (cleaned.VMAF_SCORING_BACKEND === "vmafx-cuda")
		throw new Error(
			"VMAF_SCORING_BACKEND=vmafx-cuda is retired; use cuda or vulkan with VMAF_NATIVE_PATH and create a new measurement",
		);
	const parsed = envSchema.safeParse(cleaned);
	if (!parsed.success) {
		throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
	}
	if (
		parsed.data.VMAF_SCORING_BACKEND !== "cpu" &&
		(!parsed.data.VMAF_NATIVE_PATH || !parsed.data.VMAF_MODEL_DIR)
	)
		throw new Error(
			"GPU scoring requires explicit VMAF_NATIVE_PATH and VMAF_MODEL_DIR",
		);
	if (
		parsed.data.VMAF_SCORING_BACKEND !== "cpu" &&
		parsed.data.VMAF_DECODE_BACKEND !== "cpu"
	)
		throw new Error(
			"Owned GPU scoring currently requires CPU decoding (VMAF_DECODE_BACKEND=cpu)",
		);
	if (parsed.data.NODE_ENV === "production") {
		const missing = (["DATABASE_URL", "REDIS_URL"] as const).filter(
			(key) => !cleaned[key],
		);
		if (missing.length > 0) {
			throw new Error(
				`Missing required env vars in production: ${missing.join(", ")} ` +
					"(development defaults are never used in production)",
			);
		}
	}
	if (isLocalGpuEnabled(parsed.data)) resolveAvcHardware(parsed.data);
	return parsed.data;
}
