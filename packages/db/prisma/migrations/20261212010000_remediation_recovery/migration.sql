ALTER TABLE "RemediationJob"
    ADD COLUMN "recoveryAttempts" INTEGER NOT NULL DEFAULT 0,
    ADD CONSTRAINT "RemediationJob_recoveryAttempts_check"
        CHECK ("recoveryAttempts" BETWEEN 0 AND 3);
