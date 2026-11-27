-- Run once on a database made before 2026-11-27 (schema.sql already allows it).
-- Adds 'magpiealert' to the sources a report may have. SQLite can't change a
-- CHECK in place, so the reports table is copied into a new one.
--   wrangler d1 export swoopahead --remote --output=backup-before-0003.sql
--   wrangler d1 execute swoopahead --remote --file=migrate-0003.sql
PRAGMA defer_foreign_keys = true;

CREATE TABLE reports_new (
  id          INTEGER PRIMARY KEY,
  spot_id     INTEGER NOT NULL REFERENCES spots(id) ON DELETE CASCADE,
  install     TEXT,
  lat         REAL NOT NULL,
  lng         REAL NOT NULL,
  heading_deg REAL,
  at          TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('karoo', 'web', 'hand', 'datavic', 'magpiealert')),
  uid         TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  activity    TEXT,
  cancel      TEXT
);

INSERT INTO reports_new (id, spot_id, install, lat, lng, heading_deg, at, source, uid, created_at, activity, cancel)
  SELECT id, spot_id, install, lat, lng, heading_deg, at, source, uid, created_at, activity, cancel FROM reports;

DROP TABLE reports;
ALTER TABLE reports_new RENAME TO reports;

CREATE INDEX IF NOT EXISTS idx_reports_spot ON reports(spot_id, at);
CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at);
