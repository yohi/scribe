export interface LiveAuthorization {
  liveEnabled: boolean;
  planVerified: boolean;
  budgetVerified: boolean;
  networkSafetyVerified: boolean;
}

export interface ConsumeOnceAuthorization {
  /** Permanently consume the one approved submission; reject on every uncertainty. */
  consumeOnce(): Promise<void>;
}

export function isLiveCrawlAuthorized(preflight: LiveAuthorization): boolean {
  return preflight.liveEnabled && preflight.planVerified && preflight.budgetVerified && preflight.networkSafetyVerified;
}
