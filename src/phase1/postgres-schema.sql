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

-- Phase 2 additive schema. Prepared only; this file is never applied by tests or deployment tooling.
CREATE TABLE IF NOT EXISTS scribe_phase2_sources (
  source_id text PRIMARY KEY CHECK (length(source_id) BETWEEN 1 AND 128),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  github_owner text NOT NULL CHECK (github_owner ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'),
  github_repository text NOT NULL CHECK (github_repository ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'),
  git_ref text NOT NULL CHECK (length(git_ref) BETWEEN 1 AND 255),
  paths jsonb NOT NULL CHECK (jsonb_typeof(paths) = 'array' AND jsonb_array_length(paths) BETWEEN 1 AND 5),
  max_documents integer NOT NULL CHECK (max_documents BETWEEN 1 AND 5),
  permission_status text NOT NULL DEFAULT 'pending'
    CHECK (permission_status IN ('pending', 'granted', 'revoked')),
  rights_status text NOT NULL DEFAULT 'unknown'
    CHECK (rights_status IN ('unknown', 'confirmed', 'restricted')),
  permission_changed_by text,
  config_revision integer NOT NULL DEFAULT 1 CHECK (config_revision > 0),
  compatibility_fingerprint char(64) NOT NULL CHECK (compatibility_fingerprint ~ '^[a-f0-9]{64}$'),
  latest_snapshot_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scribe_phase2_jobs (
  job_id text PRIMARY KEY CHECK (length(job_id) BETWEEN 1 AND 128),
  source_id text NOT NULL REFERENCES scribe_phase2_sources(source_id),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  status text NOT NULL CHECK (status IN ('queued', 'running', 'complete', 'partial', 'failed', 'blocked')),
  config_revision integer NOT NULL CHECK (config_revision > 0),
  compatibility_fingerprint char(64) NOT NULL CHECK (compatibility_fingerprint ~ '^[a-f0-9]{64}$'),
  error_code text CHECK (error_code IS NULL OR error_code ~ '^[A-Za-z0-9_-]{1,64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS scribe_phase2_one_active_job_per_source
  ON scribe_phase2_jobs (source_id)
  WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS scribe_phase2_jobs_source_created
  ON scribe_phase2_jobs (source_id, created_at DESC);

CREATE TABLE IF NOT EXISTS scribe_phase2_snapshots (
  snapshot_id text PRIMARY KEY CHECK (length(snapshot_id) BETWEEN 1 AND 128),
  source_id text NOT NULL REFERENCES scribe_phase2_sources(source_id),
  job_id text NOT NULL UNIQUE REFERENCES scribe_phase2_jobs(job_id),
  parent_snapshot_id text REFERENCES scribe_phase2_snapshots(snapshot_id),
  commit_sha char(40) NOT NULL CHECK (commit_sha ~ '^[a-f0-9]{40}$'),
  license_identity text NOT NULL CHECK (length(license_identity) BETWEEN 1 AND 512),
  coverage_status text NOT NULL CHECK (coverage_status IN ('complete', 'partial')),
  compatibility_fingerprint char(64) NOT NULL CHECK (compatibility_fingerprint ~ '^[a-f0-9]{64}$'),
  manifest_sha256 char(64) NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  receipt_sha256 char(64) NOT NULL CHECK (receipt_sha256 ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('staged', 'committed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz,
  CHECK ((status <> 'committed') OR committed_at IS NOT NULL)
);

ALTER TABLE scribe_phase2_sources
  DROP CONSTRAINT IF EXISTS scribe_phase2_latest_snapshot_fk;
ALTER TABLE scribe_phase2_sources
  ADD CONSTRAINT scribe_phase2_latest_snapshot_fk
  FOREIGN KEY (latest_snapshot_id) REFERENCES scribe_phase2_snapshots(snapshot_id);

CREATE INDEX IF NOT EXISTS scribe_phase2_snapshots_source_created
  ON scribe_phase2_snapshots (source_id, created_at DESC);

CREATE TABLE IF NOT EXISTS scribe_phase2_budgets (
  budget_key text PRIMARY KEY CHECK (length(budget_key) BETWEEN 1 AND 128),
  limit_count integer NOT NULL CHECK (limit_count > 0),
  reserved_count integer NOT NULL DEFAULT 0 CHECK (reserved_count >= 0),
  committed_count integer NOT NULL DEFAULT 0 CHECK (committed_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (reserved_count + committed_count <= limit_count)
);

CREATE TABLE IF NOT EXISTS scribe_phase2_budget_reservations (
  reservation_id text PRIMARY KEY CHECK (length(reservation_id) BETWEEN 1 AND 128),
  budget_key text NOT NULL REFERENCES scribe_phase2_budgets(budget_key),
  amount integer NOT NULL CHECK (amount > 0),
  state text NOT NULL CHECK (state IN ('reserved', 'committed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz,
  CHECK ((state <> 'committed') OR committed_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS scribe_phase2_object_receipts (
  object_key text PRIMARY KEY CHECK (
    length(object_key) BETWEEN 1 AND 512
    AND object_key LIKE 'phase2/snapshots/%'
  ),
  reservation_id uuid NOT NULL UNIQUE,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  reserved_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz
);

INSERT INTO scribe_phase2_budgets (budget_key, limit_count)
VALUES
  ('global:github_https', 20),
  ('global:jobs', 2),
  ('global:object_puts', 10),
  ('global:object_gets', 40),
  ('global:db_rows', 100)
ON CONFLICT (budget_key) DO NOTHING;

-- Never alter/delete Phase 1 budget rows, receipts, approvals, jobs, or objects from Phase 2.
