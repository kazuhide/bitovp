/** Tolerances, in one place so a report can state them. */
/**
 * Segment count is ASYMMETRIC on purpose. A symmetric ±1 was the first version and
 * the self-test caught it immediately: on a 12s clip at 4s segments, `want` is 3, and
 * removing a segment leaves 2 — inside ±1, so a truncated ladder passed. Missing
 * segments are always a defect; ONE extra trailing segment is normal, because an
 * encoder may flush a short final fragment. So the band is [want, want + 1].
 */
export const SEGMENT_COUNT_EXTRA_ALLOWED = 1;
export const BITRATE_LOW = 0.5;
export const BITRATE_HIGH = 1.6;
/**
 * AUDIO bitrate band. Tighter than the video
 * band above, and a FAIL outside it rather than a WARN: an AAC/Dolby track is
 * (near-)CBR and lands within a few percent of target, so the "128k delivered at
 * 64k" the audit had to catch with a separate ffprobe (ratio 0.5) sits well
 * outside a defensible band, while container framing overhead is absorbed on the
 * high side. §17 P1-3's bar is that one mutated audio bitrate turns the verdict
 * red — a WARN would not.
 */
export const AUDIO_BITRATE_LOW = 0.7;
export const AUDIO_BITRATE_HIGH = 1.45;
/**
 * HLS variant BANDWIDTH band (row 272). EXT-X-STREAM-INF BANDWIDTH is the
 * variant's PEAK — the video target plus the muxed/associated audio plus
 * container overhead — so it is always ≥ the video bitrate and never a tight
 * match. The band is asymmetric and generous on the high side; the load-bearing
 * bound is the low one, which fails a variant declaring far less bandwidth than
 * its bound rendition's video bitrate (a swapped or mislabelled child).
 */
export const HLS_BANDWIDTH_LOW = 0.9;
export const HLS_BANDWIDTH_HIGH = 3.0;
/**
 * How many foreign keys `hygiene:foreign-objects` names in its detail line.
 *
 * Bounded because a genuinely contaminated prefix holds hundreds ('s
 * held 606) and a report line is read, not paged. Enough to identify the FAMILY,
 * which is the diagnosis a bare count withheld.
 */
export const FOREIGN_KEYS_NAMED = 5;
