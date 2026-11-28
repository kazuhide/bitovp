ALTER TABLE "EncodingResourceRemoval"
  ADD COLUMN "collectionDispatchUntil" TIMESTAMP(3),
  ADD COLUMN "collectionFilterIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "collectionChanged" BOOLEAN NOT NULL DEFAULT FALSE;
