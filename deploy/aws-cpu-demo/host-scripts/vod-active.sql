-- Predicate against one EncodingJob row j. Treat SQL NULL as missing proof.
j.status IN ('QUEUED', 'RUNNING', 'AWAITING_QC') OR j."attemptClaimedAt" IS NOT NULL
OR (j."fileQcPublicationPhase" IS NOT NULL AND NOT (
  (j."fileQcPublicationPhase" = 'PUBLISHED' AND j.status = 'FINISHED') OR
  (j."fileQcPublicationPhase" = 'CANCELED' AND j.status = 'CANCELED') OR
  (j."fileQcPublicationPhase" = 'BLOCKED' AND j.status IN ('QC_FAILED', 'ERROR'))
))
OR (j.status NOT IN ('FINISHED', 'QC_FAILED', 'DRAFT') AND EXISTS (
  WITH creates AS (
    SELECT c->>'resourceId' AS id, c->>'step' AS step
    FROM jsonb_array_elements(j."stepLog") c
    WHERE c->>'kind' = 'CREATE_ENCODING' AND NULLIF(c->>'resourceId', '') IS NOT NULL
  ), starts AS (
    SELECT s->'refs'->>'encodingId' AS step,
           (s->>'status' = 'PENDING' AND NOT (s ? 'startedAt')) AS unsent
    FROM jsonb_array_elements(j."stepLog") s WHERE s->>'kind' = 'START_ENCODING'
  ), ids AS (
    SELECT j."bitmovinEncodingId" AS e WHERE j."bitmovinEncodingId" IS NOT NULL
    UNION SELECT id FROM creates
  )
  SELECT 1 FROM ids WHERE (
    -- A reset stamp can represent CREATED or an absent resource. It does
    -- not prove that a pending START cannot still reach the provider.
    e = ANY(j."confirmedTerminalEncodingIds")
    OR (
      j.status IN ('CANCELED','ERROR') AND j."attemptClaimedAt" IS NULL
      AND e = ANY(j."confirmedNeverStartedEncodingIds")
      AND EXISTS (SELECT 1 FROM creates WHERE id = e)
      AND NOT EXISTS (
        SELECT 1 FROM creates c LEFT JOIN starts s USING (step)
        WHERE c.id = e AND s.unsent IS NOT TRUE
      )
    )
  ) IS NOT TRUE
))
