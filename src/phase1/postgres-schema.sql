-- Prepared schema only. This file is not applied by tests or deployment tooling.
CREATE TABLE IF NOT EXISTS scribe_phase1_approvals (
  approval_id uuid PRIMARY KEY,
  token_sha256 char(64) NOT NULL UNIQUE,
  approved_source_url text NOT NULL,
  page_limit integer NOT NULL CHECK (page_limit BETWEEN 1 AND 20),
  depth integer NOT NULL CHECK (depth BETWEEN 1 AND 2),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  approved_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scribe_phase1_jobs (
  job_id text PRIMARY KEY CHECK (length(job_id) BETWEEN 1 AND 128),
  source_url text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'failed', 'blocked')),
  object_key text,
  bundle_sha256 char(64),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status <> 'complete') OR (object_key IS NOT NULL AND bundle_sha256 IS NOT NULL))
);

-- A partial unique index serializes active jobs across Functions and isolates.
CREATE UNIQUE INDEX IF NOT EXISTS scribe_phase1_one_active_job
  ON scribe_phase1_jobs ((true))
  WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS scribe_phase1_jobs_created_at
  ON scribe_phase1_jobs (created_at DESC);
