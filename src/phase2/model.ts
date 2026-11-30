export type PermissionStatus = "pending" | "granted" | "revoked";
export type RightsStatus = "unknown" | "confirmed" | "restricted";
export type Phase2JobStatus = "queued" | "running" | "complete" | "partial" | "failed" | "blocked";
export type CoverageStatus = "complete" | "partial";
export type SnapshotStatus = "staged" | "committed";

export interface SourceConfig {
  displayName: string;
  owner: string;
  repository: string;
  ref: string;
  paths: string[];
  maxDocuments: number;
}

export interface SourceRecord extends SourceConfig {
  sourceId: string;
  permissionStatus: PermissionStatus;
  rightsStatus: RightsStatus;
  configRevision: number;
  compatibilityFingerprint: string;
  latestSnapshotId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewPhase2Source extends SourceConfig {
  sourceId: string;
}

export interface UpdatePhase2Source {
  displayName: string;
  owner: string;
  repository: string;
  ref: string;
  paths: string[];
  maxDocuments: number;
  expectedConfigRevision: number;
  expectedCompatibilityFingerprint: string;
}

export interface NewPhase2Job {
  jobId: string;
  sourceId: string;
  idempotencyKey: string;
  configRevision: number;
  compatibilityFingerprint: string;
}

export type Phase2JobClaim =
  | { outcome: "created" | "existing"; job: Phase2Job }
  | { outcome: "conflict" | "budget_exhausted" | "unauthorized" };

export interface Phase2Job {
  jobId: string;
  sourceId: string;
  idempotencyKey: string;
  status: Phase2JobStatus;
  configRevision: number;
  compatibilityFingerprint: string;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewPhase2Snapshot {
  snapshotId: string;
  sourceId: string;
  jobId: string;
  parentSnapshotId: string | null;
  commitSha: string;
  licenseIdentity: string;
  coverageStatus: CoverageStatus;
  compatibilityFingerprint: string;
  manifestSha256: string;
  objectReceiptSha256: string;
}

export interface FinalizePhase2Snapshot {
  sourceId: string;
  jobId: string;
  snapshotId: string;
  expectedParentSnapshotId: string | null;
  configRevision: number;
  compatibilityFingerprint: string;
  receiptSha256: string;
}

export interface Phase2Snapshot extends NewPhase2Snapshot {
  status: SnapshotStatus;
  createdAt: string;
}

export interface BudgetReservation {
  reservationId: string;
  budgetKey: string;
  amount: number;
  limit: number;
  authorization?: {
    sourceId: string;
    configRevision: number;
    compatibilityFingerprint: string;
  };
}

export interface SourceRepository {
  registerSource(input: NewPhase2Source): Promise<SourceRecord>;
  getSource(sourceId: string): Promise<SourceRecord | null>;
  listSources(): Promise<SourceRecord[]>;
  updateSource(sourceId: string, update: UpdatePhase2Source): Promise<SourceRecord>;
  setSourcePermission(
    sourceId: string,
    permissionStatus: PermissionStatus,
    rightsStatus: RightsStatus,
    changedBy: string,
    expectedConfigRevision: number,
    expectedCompatibilityFingerprint: string,
  ): Promise<SourceRecord>;
}

export interface JobRepository {
  claimJob(input: NewPhase2Job): Promise<Phase2JobClaim>;
  getJob(jobId: string): Promise<Phase2Job | null>;
  updateJob(jobId: string, status: Phase2JobStatus, errorCode?: string | null): Promise<Phase2Job>;
}

export interface SnapshotRepository {
  createSnapshot(input: NewPhase2Snapshot): Promise<Phase2Snapshot>;
  getSnapshot(snapshotId: string): Promise<Phase2Snapshot | null>;
  finalizeSnapshot(input: FinalizePhase2Snapshot): Promise<Phase2Snapshot>;
  listSnapshots(sourceId: string): Promise<Phase2Snapshot[]>;
}

export interface ObjectReceipt {
  sha256: string;
  committed: boolean;
}

export interface ObjectReceiptRepository {
  reserveObject(key: string, sha256: string): Promise<void>;
  commitObject(key: string, sha256: string): Promise<void>;
  getObjectReceipt(key: string): Promise<ObjectReceipt | null>;
}

export interface BudgetRepository {
  reserveBudget(input: BudgetReservation): Promise<void>;
  commitBudgetReservation(reservationId: string): Promise<void>;
}
