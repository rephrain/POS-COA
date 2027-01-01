-- How each backup went. Written by the backup service, which is the superuser, so the app can
-- only read it. The worker tells platform administrators when one failed or is missing.
CREATE TABLE backup_runs (
  id          uuid        PRIMARY KEY DEFAULT uuidv7(),
  kind        text        NOT NULL CHECK (kind IN ('backup', 'dump', 'restore_test')),
  started_at  timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  ok          boolean     NOT NULL,
  -- The end of the output.
  detail      text        NOT NULL
);
CREATE INDEX ON backup_runs (kind, started_at DESC);
GRANT SELECT ON backup_runs TO pos_app;
