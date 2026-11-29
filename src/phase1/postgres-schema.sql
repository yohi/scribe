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

-- Persistent caps keep repeated or concurrent probe invocations inside the Owner-approved limits.
CREATE TABLE IF NOT EXISTS scribe_phase1_probe_budget (
  budget_key text PRIMARY KEY CHECK (budget_key IN ('runtime_https', 'object_puts', 'object_gets', 'db_test_rows')),
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  max_count integer NOT NULL CHECK (max_count > 0 AND used_count <= max_count)
);

INSERT INTO scribe_phase1_probe_budget (budget_key, used_count, max_count)
VALUES
  ('runtime_https', 0, 10),
  ('object_puts', 0, 20),
  ('object_gets', 0, 30),
  ('db_test_rows', 0, 100)
ON CONFLICT (budget_key) DO NOTHING;

-- New namespace only; permanent receipts are never released or recycled after failure.
CREATE TABLE IF NOT EXISTS scribe_phase1_object_reservations (
  bucket text NOT NULL CHECK (bucket = 'scribe-phase1'),
  object_key text NOT NULL CHECK (
    length(object_key) BETWEEN 1 AND 512
    AND object_key LIKE 'probes/phase1/reserved-v1/%'
  ),
  reservation_id uuid NOT NULL UNIQUE,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  reserved_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz,
  PRIMARY KEY (bucket, object_key)
);
