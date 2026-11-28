import type { CrawlJob, CrawlPage, CrawlProvider, CrawlRequest, CrawlRecord } from "./crawl.ts";
import { isLiveCrawlAuthorized, type LiveAuthorization } from "./preflight.ts";
import { validateScopedUrl } from "./url.ts";

const API_ROOT = "https://api.cloudflare.com/client/v4";
const JOB_ID = /^[A-Za-z0-9-]{1,128}$/;

export class CloudflareBrowserRunProvider implements CrawlProvider {
  readonly name = "cloudflare-browser-run";
  private hasSubmitted = false;
  private readonly accountId: string;
  private readonly apiToken: string;
  private readonly request: typeof fetch;
  private readonly preflight: LiveAuthorization;

  constructor(
    accountId: string,
    apiToken: string,
    request: typeof fetch = fetch,
    preflight: LiveAuthorization = {
      liveEnabled: false,
      planVerified: false,
      budgetVerified: false,
      networkSafetyVerified: false,
    },
  ) {
    if (!accountId || !apiToken) throw new Error("Cloudflare account ID and API token are required");
    this.accountId = accountId;
    this.apiToken = apiToken;
    this.request = request;
    this.preflight = preflight;
  }

  async submit(input: CrawlRequest): Promise<string> {
    if (!isLiveCrawlAuthorized(this.preflight)) {
      throw new Error("live crawl blocked: complete and explicitly approve every preflight condition");
    }
    if (!isSafeCrawlRequest(input)) throw new Error("live crawl request violates the approved scope or limits");
    if (this.hasSubmitted) throw new Error("only one live crawl submission is allowed per provider instance");
    this.hasSubmitted = true;
    const response = await this.call("/browser-run/crawl", {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (typeof response.result !== "string" || !response.result.trim()) {
      throw new Error("Cloudflare Browser Run returned an invalid job ID");
    }
    return response.result;
  }

  async poll(jobId: string): Promise<CrawlJob> {
    this.validateJobId(jobId);
    const response = await this.call(`/browser-run/crawl/${encodeURIComponent(jobId)}?limit=1`);
    if (!isObject(response.result) || typeof response.result.status !== "string") {
      throw new Error("Cloudflare Browser Run returned an invalid job status");
    }
    const { status, id, total, finished, browserSecondsUsed } = response.result;
    return { status, id: stringOrUndefined(id), total: numberOrUndefined(total), finished: numberOrUndefined(finished), browserSecondsUsed: numberOrUndefined(browserSecondsUsed) };
  }

  async page(jobId: string, cursor?: string): Promise<CrawlPage> {
    this.validateJobId(jobId);
    const query = new URLSearchParams({ limit: "20" });
    if (cursor) query.set("cursor", cursor);
    const response = await this.call(`/browser-run/crawl/${encodeURIComponent(jobId)}?${query}`);
    if (!isObject(response.result)) {
      throw new Error("Cloudflare Browser Run returned malformed page results");
    }
    const result = response.result;
    const rawRecords = result.records;
    if (!Array.isArray(rawRecords)) throw new Error("Cloudflare Browser Run returned malformed page results");
    const records = rawRecords.map(parseRecord);
    return {
      records,
      cursor: stringOrUndefined(result.cursor),
      total: numberOrUndefined(result.total),
      finished: numberOrUndefined(result.finished),
    };
  }

  private validateJobId(jobId: string): void {
    if (!JOB_ID.test(jobId)) throw new Error("invalid Cloudflare crawl job ID");
  }

  private async call(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const url = new URL(`${API_ROOT}/accounts/${encodeURIComponent(this.accountId)}${path}`);
    if (url.origin !== "https://api.cloudflare.com") throw new Error("invalid Cloudflare API destination");
    let response: Response;
    try {
      response = await this.request(url, {
        ...init,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json",
          ...init.headers,
        },
      });
    } catch {
      // The POST might have reached Cloudflare. Never retry an ambiguous submission.
      throw new Error("Cloudflare API request failed or had an ambiguous outcome; do not retry automatically");
    }
    if (!response.ok) throw new Error(`Cloudflare API returned HTTP ${response.status}`);
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error("Cloudflare API returned invalid JSON");
    }
    if (!isObject(data) || data.success !== true) throw new Error("Cloudflare API returned an unsuccessful response");
    return data;
  }
}

function isSafeCrawlRequest(request: CrawlRequest): boolean {
  if (!request || !Array.isArray(request.formats) || !Array.isArray(request.crawlPurposes) ||
    !request.options || !Array.isArray(request.options.includePatterns)) return false;
  if (!validateScopedUrl(request.url, request.url)) return false;
  const root = new URL(request.url);
  const expectedPattern = `${root.origin}${root.pathname}**`;
  return request.limit >= 1 && request.limit <= 20 &&
    request.depth >= 1 && request.depth <= 2 &&
    request.render === false &&
    request.formats.length === 1 && request.formats[0] === "markdown" &&
    request.source === "links" &&
    request.crawlPurposes.length === 1 && request.crawlPurposes[0] === "search" &&
    request.contentUse === "reference" &&
    request.options.includeExternalLinks === false &&
    request.options.includeSubdomains === false &&
    request.options.includePatterns.length === 1 &&
    request.options.includePatterns[0] === expectedPattern;
}

function parseRecord(value: unknown): CrawlRecord {
  if (!isObject(value) || typeof value.url !== "string" || typeof value.status !== "string") {
    throw new Error("Cloudflare Browser Run returned malformed record");
  }
  const metadata = isObject(value.metadata) ? value.metadata : undefined;
  if (metadata && typeof metadata.url !== "string") throw new Error("Cloudflare Browser Run returned malformed metadata");
  return {
    url: value.url,
    status: value.status,
    outcome: stringOrUndefined(value.outcome),
    markdown: typeof value.markdown === "string" ? value.markdown : undefined,
    metadata: metadata ? {
      url: metadata.url as string,
      status: numberOrUndefined(metadata.status),
      title: stringOrUndefined(metadata.title),
    } : undefined,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
