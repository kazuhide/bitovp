import { enumerateQcMirrorsWithoutReference } from "../vmaf/targets";
import { renditionOutputBase } from "./compiler";
import { muxingStreamKeys } from "./muxing-streams";
import type { EncodingPlan } from "./schema";
import type { PlanIssue } from "./validate";

// Run after codec and per-title checks so conflicting plans keep their original diagnostics.
export function validatePlanQc(plan: EncodingPlan, issues: PlanIssue[]) {
	// VMAF and PSNR compare an encode with the file it was encoded from. A rendition
	// that reads a stream derived from the source (a trimmed part, a concatenation,
	// a Dolby Vision input) has no such file, so it gets a mirror and no score. A
	// warning, as the encode itself is what was asked for: what is lost is the
	// measurement, and a gate rule that covers the rendition fails for the lack of
	// it, which the rule can avoid by naming the renditions it is for.
	for (const { rendition } of enumerateQcMirrorsWithoutReference(plan)) {
		const gated = (plan.qc?.gate?.rules ?? []).some(
			(rule) =>
				rule.metric !== "CAMBI_MAX" &&
				(rule.renditions === undefined ||
					rule.renditions.includes(rendition.key)),
		);
		issues.push({
			code: "PLAN_QC_NO_REFERENCE",
			level: "warning",
			path: `renditions[${plan.renditions.indexOf(rendition)}].ingestKey`,
			message: `quality control compares an encode with the source file it reads, and video rendition "${rendition.key}" reads "${rendition.ingestKey}", which is a stream derived from a source and not a source file: VMAF and PSNR will not be measured for it${
				gated
					? ", and the QC gate rule that covers it will fail for the missing score — name the renditions that rule is for, or leave this rendition out of the measurement"
					: ""
			}`,
		});
	}

	// Native HEVCv2 compiles to SMART_PASS. The provider refuses a video stream
	// attached to multiple muxing resources, including the synthesized QC MP4.
	// Storage mirrors are extra outputs on the same resource, not extra muxings.
	if (
		plan.internal?.hevcV2 &&
		!issues.some(
			(issue) =>
				issue.code === "PLAN_INTERNAL_HEVC_V2_UNSUPPORTED" ||
				issue.code === "PLAN_PER_TITLE_BITRATE",
		)
	) {
		for (const [index, rendition] of plan.renditions.entries()) {
			if (rendition.codec !== "H265") continue;
			const deliveryCount = plan.qc?.only
				? 0
				: plan.muxings.filter((muxing) =>
						muxingStreamKeys(muxing).includes(rendition.key),
					).length;
			const qcCount =
				(plan.qc?.vmaf || plan.qc?.psnr || plan.qc?.banding) &&
				renditionOutputBase(plan, rendition.key)
					? 1
					: 0;
			if (deliveryCount + qcCount > 1)
				issues.push({
					code: "PLAN_INTERNAL_HEVC_V2_MULTIPLE_MUXINGS",
					level: "error",
					path: `renditions.${index}`,
					message: `Native HEVCv2 SMART_PASS rendition "${rendition.key}" would feed ${deliveryCount + qcCount} muxings${qcCount ? " including a generated QC MP4" : ""}. SMART_PASS permits one muxing per video stream. Use qc.only:true with video-only renditions and no manifests/DRM, or disable automatic QC and keep one delivery muxing.`,
				});
		}
	}

	// QC-only encode (qc.only): the encode produces ONLY the per-video QC
	// mirror MP4s — no delivery muxings, manifests, audio, thumbnails, sprites,
	// DRM, or keyframes. Reject a plan that asks for those alongside qc.only
	// (the compiler drops them, so they would be a silent surprise) and a plan
	// that would produce nothing at all. Muxings stay ALLOWED — they carry the
	// qc mirror's destination (compiler §4). Only runs when qc.only is set, so
	// the 56 goldens (no qc) are unaffected.
	if (plan.qc?.only) {
		const qcVideoCodecs = new Set(["H264", "H265", "VP9", "AV1"]);
		if (!plan.qc.vmaf && !plan.qc.psnr && !plan.qc.banding) {
			issues.push({
				code: "PLAN_QC_ONLY_NO_METRIC",
				level: "error",
				message:
					"QC-only encode (qc.only) produces nothing unless qc.vmaf, qc.psnr or qc.banding is true",
				path: "qc",
			});
		}
		if (!plan.renditions.some((r) => qcVideoCodecs.has(r.codec))) {
			issues.push({
				code: "PLAN_QC_ONLY_NO_VIDEO",
				level: "error",
				message:
					"QC-only encode (qc.only) needs at least one video rendition to mirror",
				path: "renditions",
			});
		}
		// A qc mirror only emits for a VIDEO rendition whose muxing carries a
		// destination (compiler §4 base resolution). Without one the encode would
		// have ZERO muxings — Bitmovin rejects a start on a muxing-less encoding.
		if (
			!plan.renditions.some(
				(r) =>
					qcVideoCodecs.has(r.codec) &&
					plan.muxings.some((m) => m.streamKey === r.key && m.destination),
			)
		) {
			issues.push({
				code: "PLAN_QC_ONLY_NO_MIRROR",
				level: "error",
				message:
					"QC-only encode (qc.only) produces no QC mirror: a video rendition needs a muxing with a destination",
				path: "muxings",
			});
		}
		// Non-video renditions (audio/subtitle) score nothing in VMAF and are
		// dropped by the compiler — forbid them so the drop is never silent.
		if (plan.renditions.some((r) => !qcVideoCodecs.has(r.codec))) {
			issues.push({
				code: "PLAN_QC_ONLY_FORBIDDEN_RESOURCE",
				level: "error",
				message:
					"QC-only encodes score video only; remove non-video (audio/subtitle) renditions or disable qc.only",
				path: "renditions",
			});
		}
		// AI Scene Analysis still emits its asset-description output (not a QC
		// mirror) — forbid it under qc.only.
		if (plan.aiSceneAnalysis) {
			issues.push({
				code: "PLAN_QC_ONLY_FORBIDDEN_RESOURCE",
				level: "error",
				message:
					"QC-only encodes produce no AI scene analysis output; remove it or disable qc.only",
				path: "aiSceneAnalysis",
			});
		}
		// Resources the qc.only compiler never emits — carrying them is an error
		// (they would be silently dropped). Muxings are intentionally NOT here.
		const emptyForbidden: [keyof EncodingPlan, string][] = [
			["manifests", "manifests"],
			["thumbnails", "thumbnails"],
			["sprites", "sprites"],
			["drm", "drm"],
			["keyframes", "keyframes"],
		];
		for (const [field, label] of emptyForbidden) {
			if ((plan[field] as unknown[]).length > 0) {
				issues.push({
					code: "PLAN_QC_ONLY_FORBIDDEN_RESOURCE",
					level: "error",
					message: `QC-only encodes produce no ${label}; remove them or disable qc.only`,
					path: label,
				});
			}
		}
	}

	// QC gate rails . Errors are the
	// unsatisfiable configs; the qc.only/no-manifest cases are WARNINGS that
	// state the MARK_ONLY normalization instead of silently switching.
	if (plan.qc?.gate) {
		const gate = plan.qc.gate;
		if (
			gate.rules.some((rule) => rule.metric !== "CAMBI_MAX") &&
			!plan.qc.vmaf
		) {
			issues.push({
				code: "PLAN_QC_GATE_WITHOUT_VMAF",
				level: "error",
				message: "qc.gate is a gate over nothing unless qc.vmaf is true (C29)",
				path: "qc.gate",
			});
		}
		// review-204 I2: gte 0 cannot fail on QUALITY (VMAF and PSNR are both
		// ≥ 0) — the rule degenerates to "was it measured at all". A config
		// lie of the C29 nothing-to-block class, so it WARNS with the honest
		// residual meaning rather than erroring (measurement-presence gating
		// is a legitimate, if unusual, intent).
		if (
			gate.rules.some((rule) => rule.metric !== "CAMBI_MAX" && rule.gte === 0)
		) {
			issues.push({
				code: "PLAN_QC_GATE_GTE_ZERO",
				level: "warning",
				message:
					"a gte of 0 passes every measured rendition; only unmeasured targets can fail this rule (C29)",
				path: "qc.gate.rules",
			});
		}
		// review-204 N3: a gate over a ladder with ZERO video renditions can
		// never pass under BLOCK_MANIFESTS (every default-population rule
		// fails on an empty expected set) — fails safe, but say it at save
		// time (the qc.only precedent one screen up).
		if (
			!plan.renditions.some(
				(rendition) =>
					rendition.codec === "H264" ||
					rendition.codec === "H265" ||
					rendition.codec === "VP9" ||
					rendition.codec === "AV1",
			)
		) {
			issues.push({
				code: "PLAN_QC_GATE_NO_VIDEO",
				level: "warning",
				message:
					"qc.gate has no video renditions to judge — default-population rules can only fail (C29)",
				path: "qc.gate.rules",
			});
		}
		if (
			gate.rules.some((rule) => rule.metric === "PSNR_MEAN") &&
			!plan.qc.psnr
		) {
			issues.push({
				code: "PLAN_QC_GATE_PSNR_OFF",
				level: "error",
				message:
					"a PSNR_MEAN gate rule needs qc.psnr: true — the run would never measure it (C29)",
				path: "qc.gate.rules",
			});
		}
		if (
			gate.rules.some((rule) => rule.metric === "CAMBI_MAX") &&
			!plan.qc.banding
		) {
			issues.push({
				code: "PLAN_QC_GATE_BANDING_OFF",
				level: "error",
				path: "qc.gate.rules",
				message:
					"a CAMBI_MAX rule needs qc.banding: true; otherwise no banding score would be measured",
			});
		}
		// Rules naming renditions must name renditions the PLAN has — a rule
		// over a typo would fail as UNMEASURED at runtime; say it at save.
		const renditionKeys = new Set(plan.renditions.map((r) => r.key));
		for (const rule of gate.rules) {
			for (const key of rule.renditions ?? []) {
				if (!renditionKeys.has(key)) {
					issues.push({
						code: "PLAN_QC_GATE_UNKNOWN_RENDITION",
						level: "error",
						message: `qc.gate rule names rendition "${key}", which this plan does not define (C29)`,
						path: "qc.gate.rules",
					});
				}
			}
		}
		if (gate.onFail === "BLOCK_MANIFESTS") {
			if (plan.generation.timing !== "POST_ENCODING") {
				issues.push({
					code: "PLAN_QC_GATE_BLOCK_JIT",
					level: "error",
					message:
						"onFail: BLOCK_MANIFESTS needs generation.timing POST_ENCODING — JIT manifests exist before quality measurement can run, so blocking them is unsatisfiable (C29; composes with C1)",
					path: "qc.gate.onFail",
				});
			}
			if (plan.qc.only || plan.manifests.length === 0) {
				issues.push({
					code: "PLAN_QC_GATE_NOTHING_TO_BLOCK",
					level: "warning",
					message:
						"onFail: BLOCK_MANIFESTS has nothing to block on this plan (qc.only or no manifests) — the gate runs with MARK_ONLY semantics (C29)",
					path: "qc.gate.onFail",
				});
			}
		}
	}
}
