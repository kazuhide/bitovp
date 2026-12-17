import { describe, expect, it } from "vitest";
import { loadEnv } from "./env";

describe("loadEnv", () => {
	it("defaults QC queue ownership to the main worker and validates the shared selector", () => {
		expect(loadEnv({}).VMAF_QUEUE_OWNER).toBe("worker");
		expect(loadEnv({ VMAF_QUEUE_OWNER: "dedicated" }).VMAF_QUEUE_OWNER).toBe(
			"dedicated",
		);
		expect(() => loadEnv({ VMAF_QUEUE_OWNER: "both" })).toThrow(
			/VMAF_QUEUE_OWNER/,
		);
	});

	it("leaves GPU decoding opt-in and validates its device", () => {
		expect(loadEnv({}).VMAF_DECODE_BACKEND).toBe("cpu");
		expect(loadEnv({}).VMAF_SCORING_BACKEND).toBe("cpu");
		expect(loadEnv({}).VMAF_GPU_DEVICE).toBe(0);
		expect(loadEnv({}).VMAF_FFMPEG_PATH).toBeUndefined();
		expect(
			loadEnv({
				VMAF_DECODE_BACKEND: "auto",
				VMAF_GPU_DEVICE: "1",
				VMAF_FFMPEG_PATH: "/opt/vmaf-gpu/ffmpeg",
			}),
		).toMatchObject({ VMAF_DECODE_BACKEND: "auto", VMAF_GPU_DEVICE: 1 });
		for (const value of ["-1", "1.5", "NaN", "Infinity"])
			expect(() => loadEnv({ VMAF_GPU_DEVICE: value })).toThrow(
				/VMAF_GPU_DEVICE/,
			);
		expect(() => loadEnv({ VMAF_DECODE_BACKEND: "nvenc" })).toThrow(
			/VMAF_DECODE_BACKEND/,
		);
	});
	it("rejects retired VMAFx configuration with a migration message", () => {
		expect(() => loadEnv({ VMAF_SCORING_BACKEND: "vmafx-cuda" })).toThrow(
			/retired.*cuda.*vulkan/i,
		);
	});
	it.each([
		"cuda",
		"vulkan",
	])("requires an owned native runner for %s scoring", (backend) => {
		expect(() => loadEnv({ VMAF_SCORING_BACKEND: backend })).toThrow(
			/VMAF_NATIVE_PATH/,
		);
		expect(() =>
			loadEnv({
				VMAF_SCORING_BACKEND: backend,
				VMAF_NATIVE_PATH: "/opt/bitovp-vmaf",
			}),
		).toThrow(/VMAF_MODEL_DIR/);
		expect(
			loadEnv({
				VMAF_SCORING_BACKEND: backend,
				VMAF_NATIVE_PATH: "/opt/bitovp-vmaf",
				VMAF_MODEL_DIR: "/opt/vmaf/model",
			}).VMAF_SCORING_BACKEND,
		).toBe(backend);
		expect(() =>
			loadEnv({
				VMAF_SCORING_BACKEND: backend,
				VMAF_NATIVE_PATH: "/opt/bitovp-vmaf",
				VMAF_MODEL_DIR: "/opt/vmaf/model",
				VMAF_DECODE_BACKEND: "cuda",
			}),
		).toThrow(/CPU decoding/);
	});
	it("accepts only the unrestricted deployment and rejects retired or unknown values", () => {
		for (const value of [undefined, "", "UNRESTRICTED"]) {
			expect(loadEnv({ DEPLOYMENT_PROFILE: value }).DEPLOYMENT_PROFILE).toBe(
				"UNRESTRICTED",
			);
		}
		for (const value of ["AKAMAI_ONLY", "UNKNOWN_PROFILE"]) {
			expect(() => loadEnv({ DEPLOYMENT_PROFILE: value })).toThrow(
				/DEPLOYMENT_PROFILE/,
			);
		}
	});
	it("keeps internal HEVC v2 disabled unless an exact account UUID is configured", () => {
		expect(loadEnv({}).BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID).toBeUndefined();
		expect(
			loadEnv({ BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID: "" })
				.BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID,
		).toBeUndefined();
		expect(() =>
			loadEnv({ BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID: "main" }),
		).toThrow(/Invalid environment/);
		expect(
			loadEnv({
				BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID:
					"00000000-0000-4000-8000-0000000000aa",
			}).BITOVP_INTERNAL_HEVC_V2_ACCOUNT_ID,
		).toBe("00000000-0000-4000-8000-0000000000aa");
	});
	it("falls back to docker-compose defaults", () => {
		const env = loadEnv({});
		expect(env.NODE_ENV).toBe("development");
		expect(env.DATABASE_URL).toBe(
			"postgresql://bitovp_runtime@localhost:5432/bitovp",
		);
		expect(env.REDIS_URL).toBe("redis://localhost:6379");
	});

	it("uses provided values over defaults", () => {
		const env = loadEnv({
			NODE_ENV: "production",
			DATABASE_URL: "postgresql://u:p@db:5432/app",
			REDIS_URL: "redis://cache:6379",
		});
		expect(env.NODE_ENV).toBe("production");
		expect(env.DATABASE_URL).toBe("postgresql://u:p@db:5432/app");
		expect(env.REDIS_URL).toBe("redis://cache:6379");
	});

	it("defaults ffmpeg/ffprobe to PATH lookup and leaves the spool unset", () => {
		const env = loadEnv({});
		expect(env.FFMPEG_PATH).toBe("ffmpeg");
		expect(env.FFPROBE_PATH).toBe("ffprobe");
		expect(env.FEEDER_SPOOL_DIR).toBeUndefined();
		expect(loadEnv({ FFMPEG_PATH: "/opt/ffmpeg/bin/ffmpeg" }).FFMPEG_PATH).toBe(
			"/opt/ffmpeg/bin/ffmpeg",
		);
	});

	it("rejects an unknown NODE_ENV", () => {
		expect(() => loadEnv({ NODE_ENV: "staging" })).toThrow(
			/Invalid environment/,
		);
	});

	it("treats blank values as unset (template .env with KEY= lines)", () => {
		// Regression: a copied .env.example with BITMOVIN_WEBHOOK_SECRET=
		// (blank) crashed the worker at boot.
		const env = loadEnv({
			DATABASE_URL: "",
			BITMOVIN_WEBHOOK_SECRET: "",
			PUBLIC_BASE_URL: "",
		});
		expect(env.DATABASE_URL).toBe(
			"postgresql://bitovp_runtime@localhost:5432/bitovp",
		);
		expect(env.BITMOVIN_WEBHOOK_SECRET).toBeUndefined();
		expect(env.PUBLIC_BASE_URL).toBeUndefined();
	});

	it("still refuses blank DATABASE_URL in production (blank = unset)", () => {
		expect(() => loadEnv({ NODE_ENV: "production", DATABASE_URL: "" })).toThrow(
			/Missing required env vars in production/,
		);
	});

	it("refuses development defaults in production", () => {
		expect(() => loadEnv({ NODE_ENV: "production" })).toThrow(
			/Missing required env vars in production: DATABASE_URL, REDIS_URL/,
		);
		expect(() =>
			loadEnv({
				NODE_ENV: "production",
				DATABASE_URL: "postgresql://u:p@db:5432/app",
			}),
		).toThrow(/REDIS_URL/);
	});

	it("accepts production with explicit urls", () => {
		const env = loadEnv({
			NODE_ENV: "production",
			DATABASE_URL: "postgresql://u:p@db:5432/app",
			REDIS_URL: "redis://cache:6379",
		});
		expect(env.NODE_ENV).toBe("production");
	});
});

describe("worker history retention", () => {
	it("requires explicit decimal days and preserves the full startup profile window", () => {
		expect(loadEnv({}).ACCESS_EVENT_RETENTION_DAYS).toBeUndefined();
		expect(
			loadEnv({ ACCESS_EVENT_RETENTION_DAYS: "" }).ACCESS_EVENT_RETENTION_DAYS,
		).toBeUndefined();
		expect(
			loadEnv({
				ACCESS_EVENT_RETENTION_DAYS: "30",
				AUDIT_READ_RETENTION_DAYS: "0",
				ALERT_EVENT_RETENTION_DAYS: "90",
				STARTUP_SAMPLE_RETENTION_DAYS: "365",
			}),
		).toMatchObject({
			ACCESS_EVENT_RETENTION_DAYS: 30,
			AUDIT_READ_RETENTION_DAYS: 0,
			ALERT_EVENT_RETENTION_DAYS: 90,
			STARTUP_SAMPLE_RETENTION_DAYS: 365,
		});
		for (const value of ["-1", "1.2", "1e1", " 10", "0x10", "20days", "100000"])
			expect(() => loadEnv({ ACCESS_EVENT_RETENTION_DAYS: value })).toThrow(
				/ACCESS_EVENT_RETENTION_DAYS/,
			);
		expect(() => loadEnv({ STARTUP_SAMPLE_RETENTION_DAYS: "364" })).toThrow(
			/STARTUP_SAMPLE_RETENTION_DAYS/,
		);
		expect(
			loadEnv({ STARTUP_SAMPLE_RETENTION_DAYS: "0" })
				.STARTUP_SAMPLE_RETENTION_DAYS,
		).toBe(0);
	});
});

describe("CPU-only deployment configuration", () => {
	it.each([
		undefined,
		"",
		"true",
		"1",
		"false",
		"0",
	])("accepts explicit flag %s", (value) => {
		expect(
			loadEnv({ BITOVP_LOCAL_GPU_ENABLED: value }).BITOVP_LOCAL_GPU_ENABLED,
		).toBe(value || "true");
	});
	it.each([
		"off",
		"TRUE",
		"00",
		"yes",
		" false ",
	])("fails fast for %s", (value) => {
		expect(() => loadEnv({ BITOVP_LOCAL_GPU_ENABLED: value })).toThrow(
			/BITOVP_LOCAL_GPU_ENABLED/,
		);
	});
	it.each([
		["BITOVP_AVC_ENCODER", "h264_nvenc"],
		["BITOVP_VAAPI_DEVICE", "/dev/dri/renderD128"],
		["BITOVP_LOCAL_SEMANTIC_ENABLED", "1"],
		["VMAF_DECODE_BACKEND", "auto"],
		["VMAF_DECODE_BACKEND", "cuda"],
		["VMAF_SCORING_BACKEND", "vulkan"],
		["VMAF_SCORING_BACKEND", "cuda"],
	])("rejects %s=%s", (name, value) => {
		for (const flag of ["false", "0"])
			expect(() =>
				loadEnv({ BITOVP_LOCAL_GPU_ENABLED: flag, [name]: value }),
			).toThrow(name);
	});
});
