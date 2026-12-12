-- A storage key cannot serve both encoder staging and delivery across any jobs.
ALTER TABLE "EncodingJob"
  ADD CONSTRAINT "EncodingJob_file_qc_publication_key_roles" CHECK (
    "fileQcPublicationPhase" IS NULL OR (
      starts_with("fileQcPublicationContext" #>> '{staging,object,key}', 'bitovp-file-qc-staging/')
      AND NOT starts_with("fileQcPublicationContext" #>> '{destination,object,key}', 'bitovp-file-qc-staging/')
      AND NOT starts_with("fileQcPublicationContext" #>> '{referenceTarget,key}', 'bitovp-file-qc-staging/')
    ) IS TRUE
  );
