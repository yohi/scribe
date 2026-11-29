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
}

export interface NewPhase2Job {
  jobId: string;
  sourceId: string;
  idempotencyKey: string;
  configRevision: number;
  compatibilityFingerprint: string;
}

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

export interface Phase2Snapshot extends NewPhase2Snapshot {
  status: SnapshotStatus;
  createdAt: string;
}

export interface BudgetReservation {
  reservationId: string;
  budgetKey: string;
  amount: number;
  limit: number;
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
  ): Promise<SourceRecord>;
}

export interface JobRepository {
  createJob(input: NewPhase2Job): Promise<Phase2Job>;
  getJob(jobId: string): Promise<Phase2Job | null>;
  updateJob(jobId: string, status: Phase2JobStatus, errorCode?: string | null): Promise<Phase2Job>;
}

export interface SnapshotRepository {
  createSnapshot(input: NewPhase2Snapshot): Promise<Phase2Snapshot>;
  getSnapshot(snapshotId: string): Promise<Phase2Snapshot | null>;
  commitSnapshot(snapshotId: string, receiptSha256: string): Promise<Phase2Snapshot>;
  promoteSnapshot(sourceId: string, snapshotId: string): Promise<void>;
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
