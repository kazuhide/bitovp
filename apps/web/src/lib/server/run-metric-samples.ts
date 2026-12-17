import "server-only";
import { type AppPrismaClient, dbSql, type Prisma } from "@bitovp/db";
import type { MetricKey } from "@/lib/run-metrics";

/** Same numeric and timestamp admission as deploy/observability/sql/views.sql.
 * Only checked fields from a scoped receipt reach the application. */
function numberValue(field: Prisma.Sql) {
	return dbSql`CASE WHEN jsonb_typeof(${field}) = 'number'
		THEN CASE WHEN (${field})::numeric BETWEEN 0 AND 1.7976931348623157e308
			THEN (${field})::numeric END END`;
}
function sampleTime(field: Prisma.Sql) {
	return dbSql`CASE WHEN (${field}) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
		AND pg_input_is_valid(${field}, 'timestamptz') THEN (${field})::timestamptz END`;
}

export type SampleWindow = {
	organizationId: string;
	channelId: string;
	runId: string;
	encodingId: string | null;
	fromMs: number;
	toMs: number;
	nowMs: number;
	keys: MetricKey[];
	streamId?: string;
};

export type HeartbeatKey = Exclude<MetricKey, "views" | "rebuf">;
export type MetricSamples = {
	streamIds: string[];
	points: {
		key: HeartbeatKey;
		at: number;
		source: "poll" | "push";
		value: number | null;
		intervalMs: number | null;
		reason: string | null;
	}[];
};

export const MAX_SERIES_POINTS = 3600;

// The clock on a delayed receipt can predate its arrival. For ordinary windows
// the earliest possible arrival is the left edge. Counters also need the
// previous observations and overlapping Push intervals outside the window.
function observations(
	input: Omit<SampleWindow, "keys" | "streamId">,
	includeHistory: boolean,
) {
	return dbSql`
	selected AS (
		SELECT r.id, r."liveChannelId", r."organizationId", r."bitmovinEncodingId",
			r."createdAt" AT TIME ZONE 'UTC' AS created,
			${new Date(input.fromMs).toISOString()}::timestamptz AS lo,
			${new Date(input.toMs).toISOString()}::timestamptz AS hi,
			${new Date(input.nowMs).toISOString()}::timestamptz AT TIME ZONE 'UTC' AS as_of,
			CASE WHEN ${includeHistory} THEN r."createdAt"
				ELSE ${new Date(input.fromMs).toISOString()}::timestamptz AT TIME ZONE 'UTC' END AS since
		FROM "LiveChannelRun" r
		WHERE r."organizationId" = ${input.organizationId}::uuid
			AND r."liveChannelId" = ${input.channelId}::uuid AND r.id = ${input.runId}::uuid
			AND r."bitmovinEncodingId" IS NOT DISTINCT FROM ${input.encodingId}::text
	), receipts AS (
		SELECT h.id, 'poll' AS src, h.raw AS v, r.created,
			h."createdAt" AT TIME ZONE 'UTC' AS received, h.at AT TIME ZONE 'UTC' AS started
		FROM selected r JOIN "LiveHeartbeat" h ON h."liveChannelRunId" = r.id
			AND h."organizationId" = r."organizationId" AND h."liveChannelId" = r."liveChannelId"
		WHERE h.source = 'POLL' AND h."createdAt" BETWEEN r.since AND r.as_of
		UNION ALL
		SELECT e.id, 'push', e.raw->'value', r.created, e."receivedAt" AT TIME ZONE 'UTC', NULL
		FROM selected r JOIN "WebhookEvent" e ON e."liveChannelRunId" = r.id
			AND e."organizationId" = r."organizationId"
		WHERE e."receivedAt" BETWEEN r.since AND r.as_of
			AND e.source = 'bitmovin' AND e."signatureValid" AND e."receiverTokenHash" IS NOT NULL
			AND e."eventType" = 'LIVE_ENCODING_HEARTBEAT' AND e.raw->>'eventType' = 'LIVE_ENCODING_HEARTBEAT'
			AND jsonb_typeof(e.raw->'value') = 'object'
			AND e.raw->>'webhookId' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
			AND e.raw #>> '{encoding,id}' = r."bitmovinEncodingId"
	), clocked AS (
		SELECT *, ${sampleTime(dbSql`v->>'timestamp'`)} AS stamp FROM receipts
	), samples AS NOT MATERIALIZED (
		SELECT *, CASE WHEN stamp BETWEEN created AND received THEN stamp
			WHEN src = 'poll' AND jsonb_typeof(v) = 'object' AND NOT (v ? 'timestamp')
				AND started BETWEEN created AND received THEN started END AS observed
		FROM clocked
	)`;
}

/** A sample newer than the known clock must also have arrived after it.
 * Ceiling keeps a final submillisecond observation inside an inclusive JS window. */
export async function latestMetricObservation(
	prisma: AppPrismaClient,
	input: Omit<SampleWindow, "keys" | "streamId">,
) {
	const [row] = await prisma.$queryRaw<{ atMs: number | null }[]>(dbSql`
		WITH ${observations(input, false)}
		-- The health timeline uses the recorded Poll start. Include its
		-- last point even when the provider returned an older observation.
		SELECT ceil(extract(epoch FROM max(greatest(observed,
			CASE WHEN src = 'poll' AND started BETWEEN created AND received THEN started END
		))) * 1000)::double precision AS "atMs" FROM samples`);
	return row?.atMs == null ? null : new Date(row.atMs);
}

// Provider IDs survive reordering. Reject duplicate IDs even across media,
// and never combine unidentified videos if another video shares that receipt.
const videoStreams = dbSql`
	streams AS (
		SELECT s.id, s.src, s.observed, s.received, s.stamp, data,
			upper(data->>'mediaType') AS media,
			CASE WHEN coalesce(data->>'streamId',data->>'id') ~ '^[0-9]{1,10}$'
				THEN coalesce(data->>'streamId',data->>'id') END AS sid
		FROM visible s CROSS JOIN LATERAL jsonb_path_query(s.v, 'strict $.ingest.streams[*]', '{}', true) data
		WHERE jsonb_typeof(data) = 'object'
	), labeled AS (
		SELECT *, CASE
			WHEN sid IS NOT NULL AND count(*) OVER (PARTITION BY src,id,sid) = 1 THEN sid
			WHEN sid IS NULL AND count(*) OVER (PARTITION BY src,id,media) = 1 THEN 'single'
			END AS label
		FROM streams
	), videos AS (
		SELECT * FROM labeled WHERE media = 'VIDEO' AND label IS NOT NULL
	)`;

/** Resolve an explicitly selected input during a gap, without mistaking another
 * run's stream for it. Only needed when the requested window omits that input. */
export async function hasRunInput(
	prisma: AppPrismaClient,
	input: SampleWindow,
) {
	const [row] = await prisma.$queryRaw<{ found: boolean }[]>(dbSql`
		WITH ${observations(input, true)},
		visible AS (SELECT * FROM samples WHERE observed IS NOT NULL),
		${videoStreams}
		SELECT EXISTS (SELECT 1 FROM videos WHERE label = ${input.streamId}) AS found`);
	return row?.found === true;
}

// Dashboard panel 13. Compute the full predecessor chain only for the optional
// counter. Push covers an interval iff its counter delta exists, including zero.
// A Push beginning at the Poll end shares no time with that Poll.
const counters = dbSql`
	counts AS (
		SELECT DISTINCT ON (src,observed) src,observed,n AS count_value
		FROM samples
		CROSS JOIN LATERAL (SELECT ${numberValue(dbSql`v #> '{ingest,corruptPacketsVideo}'`)} AS n) c
		WHERE observed IS NOT NULL
		ORDER BY src,observed,n IS NULL,stamp IS NULL,received DESC,id DESC
	), deltas AS (
		SELECT *, lag(observed) OVER seq AS prev,
			count_value - lag(count_value) OVER seq AS increase
		FROM counts WINDOW seq AS (PARTITION BY src ORDER BY observed)
	), coverage AS (
		SELECT *, max(observed) FILTER (WHERE src='push' AND increase >= 0) OVER (
			ORDER BY CASE WHEN src='push' AND increase >= 0 THEN prev ELSE observed END, src='push'
			ROWS UNBOUNDED PRECEDING
		) AS push_end
		FROM deltas
	), checked AS (
		SELECT *, CASE WHEN prev IS NULL THEN 'baseline'
			WHEN increase IS NULL THEN 'missing'
			WHEN increase < 0 THEN 'reset'
			WHEN src='poll' AND push_end > prev THEN 'overlap' END AS reason
		FROM coverage CROSS JOIN selected WHERE observed BETWEEN lo AND hi
	), increments AS (
		SELECT DISTINCT ON (observed) 'corrupt' AS key,observed,src,
			CASE WHEN reason IS NULL THEN increase END AS val,
			CASE WHEN reason IS NULL THEN extract(epoch FROM observed - prev) * 1000 END AS interval_ms,reason
		FROM checked ORDER BY observed,reason IS NOT NULL,src <> 'push'
	)`;

const hlsTime = sampleTime(dbSql`u #>> '{}'`);
// Panel 7 takes the latest valid update in this single observation.
const hlsAge = dbSql`(
	SELECT extract(epoch FROM s.observed - max(updated))
	FROM jsonb_path_query(s.v, 'strict $.output.manifests.hls[*].manifestUpdates[*].manifestUpdateWallClockTime', '{}', true) u
	CROSS JOIN LATERAL (SELECT ${hlsTime} AS updated) parsed
	WHERE updated BETWEEN s.created AND s.observed
)`;

/** Match panels 6/9/10/12, including group-level ranking: the max of a
 * partial Push must never be joined to the mean of a different Poll. */
export async function readMetricSamples(
	prisma: AppPrismaClient,
	input: SampleWindow,
) {
	const counter = input.keys.includes("corrupt");
	const [result] = await prisma.$queryRaw<MetricSamples[]>(dbSql`
		WITH ${observations(input, counter)},
		visible AS (
			SELECT s.* FROM samples s CROSS JOIN selected r WHERE s.observed BETWEEN r.lo AND r.hi
		),
		${videoStreams},
		ids AS (SELECT ARRAY(SELECT DISTINCT label FROM videos ORDER BY label) AS labels),
		chosen AS (
			SELECT coalesce(${input.streamId ?? null}::text,
				CASE WHEN cardinality(labels) = 1 THEN labels[1] END) AS stream_label FROM ids
		), video AS (
			SELECT s.id,s.src,s.observed,s.stamp,s.received,
				${numberValue(dbSql`data->'incomingBitrate'`)} * 8 / 1000000 AS mbps,
				${numberValue(dbSql`data->'rate'`)} AS rate,
				${numberValue(dbSql`data->'keyFrameIntervalAvg'`)} AS avg_ms,
				${numberValue(dbSql`data->'keyFrameIntervalMax'`)} AS max_ms
			-- Preserve a missing selected video as a gap at the observation
			-- clock, including a disconnect with an empty streams array.
			FROM visible s CROSS JOIN chosen
			LEFT JOIN videos v ON v.id=s.id AND v.src=s.src AND v.label=chosen.stream_label
			WHERE chosen.stream_label IS NOT NULL
		), encoder AS (
			SELECT s.id,s.src,s.observed,s.stamp,s.received,
				${numberValue(dbSql`stats->'mean'`)} AS mean_ms,
				${numberValue(dbSql`stats->'min'`)} AS min_ms,
				${numberValue(dbSql`stats->'max'`)} AS max_ms,
				${input.keys.includes("hls") ? hlsAge : dbSql`NULL::numeric`} AS age
			FROM visible s CROSS JOIN LATERAL (SELECT s.v #> '{output,segments,totalProcessingStatsMs}' AS stats) t
		), readings AS (
			SELECT id,src,observed,stamp,received,k.* FROM video
			CROSS JOIN LATERAL (VALUES
				('bit',mbps,mbps IS NOT NULL),('fps',rate,rate IS NOT NULL),
				('key',avg_ms,num_nonnulls(avg_ms,max_ms)>0)
			) k(key,val,present)
			UNION ALL
			SELECT id,src,observed,stamp,received,k.* FROM encoder
			CROSS JOIN LATERAL (VALUES
				('seg',mean_ms,num_nonnulls(mean_ms,min_ms,max_ms)>0),
				('hls',age,age IS NOT NULL)
			) k(key,val,present)
		), best AS (
			SELECT DISTINCT ON (key,observed) key,observed,src,val,NULL::numeric AS interval_ms,
				CASE WHEN val IS NULL THEN 'missing' END AS reason
			FROM readings WHERE key = ANY(${input.keys}::text[])
			ORDER BY key,observed,present DESC,stamp IS NULL,src <> 'push',received DESC,id DESC
		),
		${counter ? dbSql`${counters},` : dbSql``}
		ranked AS (
			SELECT *, row_number() OVER (PARTITION BY key ORDER BY observed DESC) AS position
			FROM (SELECT * FROM best ${counter ? dbSql`UNION ALL SELECT * FROM increments` : dbSql``}) merged
		)
		SELECT (SELECT labels FROM ids) AS "streamIds", coalesce(jsonb_agg(jsonb_build_object(
			'key',key,'at',extract(epoch FROM observed)*1000,'source',src,
			'value',val,'intervalMs',interval_ms,'reason',reason
		) ORDER BY observed),'[]') AS points
		FROM ranked WHERE position <= ${MAX_SERIES_POINTS + 1}`);
	if (!result) throw new Error("Run metrics unavailable");
	return result;
}
