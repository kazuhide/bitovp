import {
	type PlanRendition,
	type TrackMetadata,
	trackMetadataSchema,
} from "./schema";

export function dashTrackProperties(identity: TrackMetadata) {
	return {
		...(identity.language ? { lang: identity.language } : {}),
		...(identity.label
			? {
					labels: [
						{
							value: identity.label,
							...(identity.labelLanguage
								? { lang: identity.labelLanguage }
								: {}),
						},
					],
				}
			: {}),
	};
}

export function subtitleTrackIdentity(
	rendition: Extract<PlanRendition, { codec: "WEBVTT" | "IMSC" }>,
) {
	return {
		label: rendition.metadata?.label ?? rendition.label,
		language: rendition.metadata?.language ?? rendition.language,
		labelLanguage: rendition.metadata?.labelLanguage,
	};
}

/** MP4 label language needs the effective label, including copied subtitle fields. */
export function streamTrackMetadata(
	rendition: PlanRendition,
): TrackMetadata | undefined {
	const { metadata } = rendition;
	if (
		!metadata?.labelLanguage ||
		(rendition.codec !== "WEBVTT" && rendition.codec !== "IMSC")
	)
		return metadata;
	const identity = subtitleTrackIdentity(rendition);
	const label = trackMetadataSchema.shape.label.safeParse(identity.label);
	const language = trackMetadataSchema.shape.language.safeParse(
		identity.language,
	);
	return {
		...metadata,
		...(label.success ? { label: label.data } : {}),
		...(language.success ? { language: language.data } : {}),
	};
}

type AudioTrack = Pick<PlanRendition, "key" | "codec" | "metadata">;

export function implicitDashAudioTracks(
	tracks: AudioTrack[],
	defaultLanguage: string,
) {
	const byIdentity = new Map<
		string,
		{ suffix: string; properties: ReturnType<typeof dashTrackProperties> }
	>();
	const byTrack = new Map<string, string>();
	for (const track of tracks) {
		if (byTrack.has(track.key)) continue;
		const identity = {
			...track.metadata,
			language: track.metadata?.language ?? defaultLanguage,
		};
		const hasMetadata = track.metadata?.language || track.metadata?.label;
		const key = JSON.stringify([
			identity.language,
			identity.label,
			identity.labelLanguage,
			hasMetadata ? track.codec : null,
		]);
		let set = byIdentity.get(key);
		if (!set) {
			set = {
				suffix: byIdentity.size ? String(byIdentity.size + 1) : "",
				properties: dashTrackProperties(identity),
			};
			byIdentity.set(key, set);
		}
		byTrack.set(track.key, set.suffix);
	}
	return { sets: [...byIdentity.values()], byTrack };
}

/** A manually authored DASH set retains explicit language and labels. */
export function dashAudioSetProperties(
	set: { lang?: string; label?: string },
	tracks: AudioTrack[],
) {
	const fields = tracks.map(({ metadata }) => metadata);
	const identity = fields[0];
	const language = fields.every(
		(field) => field?.language === identity?.language,
	)
		? identity?.language
		: undefined;
	const hasSharedLabel = fields.every(
		(field) =>
			field?.label === identity?.label &&
			field?.labelLanguage === identity?.labelLanguage,
	);
	return dashTrackProperties({
		language: set.lang ?? language,
		label: set.label ?? (hasSharedLabel ? identity?.label : undefined),
		labelLanguage:
			!set.label && hasSharedLabel ? identity?.labelLanguage : undefined,
	});
}
