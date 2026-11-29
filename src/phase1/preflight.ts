export interface LiveAuthorization {
  liveEnabled: boolean;
  planVerified: boolean;
  budgetVerified: boolean;
  networkSafetyVerified: boolean;
}

export interface CrawlAuthorizationScope {
  sourceUrl: string;
  pageLimit: number;
  depth: number;
}

export interface ConsumeOnceAuthorization {
  /** Permanently consume the one approved submission; reject on every uncertainty. */
  consumeOnce(scope?: CrawlAuthorizationScope): Promise<void>;
}

export function isLiveCrawlAuthorized(preflight: LiveAuthorization): boolean {
  return preflight.liveEnabled && preflight.planVerified && preflight.budgetVerified && preflight.networkSafetyVerified;
}
