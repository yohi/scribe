export interface LiveAuthorization {
  liveEnabled: boolean;
  planVerified: boolean;
  budgetVerified: boolean;
  networkSafetyVerified: boolean;
}

export function isLiveCrawlAuthorized(preflight: LiveAuthorization): boolean {
  return preflight.liveEnabled && preflight.planVerified && preflight.budgetVerified && preflight.networkSafetyVerified;
}
