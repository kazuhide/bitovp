CREATE TYPE "LiveHeartbeatSource" AS ENUM ('POLL', 'PUSH');

ALTER TABLE "LiveHeartbeat"
    ADD COLUMN "source" "LiveHeartbeatSource" NOT NULL DEFAULT 'POLL';

ALTER TABLE "LiveChannelRun"
    ADD COLUMN "lastHeartbeatPushAt" TIMESTAMP(3),
    ADD COLUMN "lastHeartbeatPushWebhookId" TEXT;
