ALTER TABLE "FileQcJob" DROP CONSTRAINT "FileQcJob_reference_snapshot_check",
  ADD CONSTRAINT "FileQcJob_reference_snapshot_check" CHECK (
    "referenceSnapshot" IS NULL OR (
      "direction" = 'OUTPUT' AND "mode" = 'FULL' AND "referenceQcJobId" IS NOT NULL
      AND jsonb_typeof("referenceSnapshot") = 'object'
      AND "referenceSnapshot"->>'reportId' IS NOT DISTINCT FROM "referenceQcJobId"::text
      AND (
        "profileSnapshot"->'rules'->>'standardProfile' IS NOT DISTINCT FROM 'STRICT_DUAL_FULL'
        OR "profileSnapshot"->'rules'->>'standardProfile' IS NOT DISTINCT FROM 'FULL_SIGNAL_REVIEW'
      )
    )
  );
