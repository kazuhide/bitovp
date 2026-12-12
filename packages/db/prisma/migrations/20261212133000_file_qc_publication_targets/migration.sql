-- The publication context keeps these canonical addresses immutable.
CREATE UNIQUE INDEX "EncodingJob_file_qc_staging_address_key" ON "EncodingJob" (
  "organizationId",
  ("fileQcPublicationContext" #>> '{staging,object,namespaceId}'),
  ("fileQcPublicationContext" #>> '{staging,object,bucket}'),
  ("fileQcPublicationContext" #>> '{staging,object,key}')
) WHERE "fileQcPublicationPhase" IS NOT NULL;

-- BLOCKED and CANCELED are reachable only before authorizing a destination write.
CREATE UNIQUE INDEX "EncodingJob_file_qc_destination_address_key" ON "EncodingJob" (
  "organizationId",
  ("fileQcPublicationContext" #>> '{destination,object,namespaceId}'),
  ("fileQcPublicationContext" #>> '{destination,object,bucket}'),
  ("fileQcPublicationContext" #>> '{destination,object,key}')
) WHERE "fileQcPublicationPhase" IN ('ADMITTED', 'AWAITING_FILE_QC', 'PROMOTING', 'PUBLISHED');
