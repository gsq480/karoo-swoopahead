-- Run once on a database made before 2026-11-30 (schema.sql already has it).
-- Adds the aggressive flag to reports: 1 when the reporter said the bird was
-- aggressive. Every report already stored counts as not aggressive.
--   wrangler d1 export swoopahead --remote --output=backup-before-0004.sql
--   wrangler d1 execute swoopahead --remote --file=migrate-0004.sql
ALTER TABLE reports ADD COLUMN aggressive INTEGER NOT NULL DEFAULT 0;
