import { z } from "zod";

const fourCc = z
	.string()
	.length(4)
	.regex(/^[ -~]{4}$/u);
const rangeContainerSchema = z.object({
	formats: z.array(z.string()),
	mediaInfoFormat: z.string().nullable(),
	rangeEvidence: z.strictObject({
		ffprobeMajorBrand: fourCc.nullable(),
		mediaInfoMajorBrand: fourCc.nullable(),
		ffprobeCompatibleBrands: z
			.string()
			.max(1024)
			.refine((value) => value.length % 4 === 0 && !/[^ -~]/u.test(value))
			.nullable(),
		mediaInfoCompatibleBrands: z.array(fourCc).max(256).nullable(),
		mediaInfoProfile: z.string().max(100).nullable(),
		legacyQuickTimePcmTag: z.enum(["sowt", "twos"]).nullable(),
	}),
});

const mp4Brands = ["mp41", "mp42", "avc1"];
const genericMediaBrands = /^(?:iso[m2-9abc]|dash)$/u;
// Compatible feature brands used by the pinned MP4 muxer. These do not
// identify the container family by themselves.
const mp4FeatureBrands = ["aid3", "av01", "cmfc", "dby1", "iamf"];
const mp4Profiles = [
	null,
	"Base Media",
	"Base Media / Version 1",
	"Base Media / Version 2",
	"JVT",
];

/** Demuxer aliases alone cannot distinguish containers that share ISO BMFF. */
export function identifyFileQcRangeContainer(container: unknown) {
	const result = rangeContainerSchema.safeParse(container);
	if (!result.success || !result.data.formats.includes("mov")) return null;
	const { mediaInfoFormat, rangeEvidence: evidence } = result.data;
	const {
		ffprobeMajorBrand: brand,
		mediaInfoMajorBrand,
		ffprobeCompatibleBrands,
		mediaInfoCompatibleBrands,
		mediaInfoProfile: profile,
		legacyQuickTimePcmTag,
	} = evidence;
	if (brand !== mediaInfoMajorBrand) return null;
	if (brand === null) {
		// MediaInfo can label any unbranded file in this group QuickTime.
		// Require a QuickTime-only sample entry observed by both probes.
		return mediaInfoFormat === "QuickTime" &&
			profile === null &&
			ffprobeCompatibleBrands === null &&
			mediaInfoCompatibleBrands === null &&
			legacyQuickTimePcmTag !== null
			? { family: "MOV" as const, evidence }
			: null;
	}
	if (brand === "qt  ") {
		return mediaInfoFormat === "MPEG-4" && profile === "QuickTime"
			? { family: "MOV" as const, evidence }
			: null;
	}
	const recognizedProfile =
		(mediaInfoFormat === "MPEG-4" && mp4Profiles.includes(profile)) ||
		(mediaInfoFormat === brand && profile === null);
	if (!recognizedProfile) return null;
	if (!mp4Brands.includes(brand)) {
		// A generic major brand provides no family preference. Require both
		// an explicit MP4 compatibility claim and unambiguous brand evidence.
		if (!genericMediaBrands.test(brand)) return null;
		const ffprobeBrands: string[] =
			ffprobeCompatibleBrands?.match(/.{4}/gu) ?? [];
		const mediaInfoBrands = mediaInfoCompatibleBrands ?? [];
		if (
			[...ffprobeBrands, ...mediaInfoBrands].some(
				(candidate) =>
					!genericMediaBrands.test(candidate) &&
					!mp4Brands.includes(candidate) &&
					!mp4FeatureBrands.includes(candidate),
			) ||
			!mp4Brands.some(
				(candidate) =>
					ffprobeBrands.includes(candidate) &&
					mediaInfoBrands.includes(candidate),
			)
		)
			return null;
	}
	return { family: "MP4" as const, evidence };
}
