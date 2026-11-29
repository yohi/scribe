import type { CrawlJob, CrawlPage, CrawlProvider, CrawlRequest, CrawlRecord } from "./crawl.ts";
import { isLiveCrawlAuthorized, type ConsumeOnceAuthorization, type LiveAuthorization } from "./preflight.ts";
import { validateScopedUrl } from "./url.ts";
import {
  MAX_CRAWL_PAGES,
  MAX_PROVIDER_RECORDS_PER_PAGE,
  MAX_PROVIDER_RESPONSE_BYTES,
  MAX_POLL_RESPONSE_BYTES,
  PROVIDER_REQUEST_DEADLINE_MS,
} from "./limits.ts";

const API_ROOT = "https://api.cloudflare.com/client/v4";
const JOB_ID = /^[A-Za-z0-9-]{1,128}$/;
const DENY_CONSUME_ONCE: ConsumeOnceAuthorization = {
  consumeOnce: async () => {
    throw new Error("live crawl blocked: no consume-once authorization was configured");
  },
};

export class CloudflareBrowserRunProvider implements CrawlProvider {
  readonly name = "cloudflare-browser-run";
  private hasSubmitted = false;
  private readonly accountId: string;
  private readonly apiToken: string;
  private readonly request: typeof fetch;
  private readonly preflight: LiveAuthorization;
  private readonly consumeOnce: ConsumeOnceAuthorization;
  private readonly requestDeadlineMs: number;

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
    consumeOnce: ConsumeOnceAuthorization = DENY_CONSUME_ONCE,
    requestDeadlineMs = PROVIDER_REQUEST_DEADLINE_MS,
  ) {
    if (!accountId || !apiToken) throw new Error("Cloudflare account ID and API token are required");
    this.accountId = accountId;
    this.apiToken = apiToken;
    this.request = request;
    this.preflight = preflight;
    this.consumeOnce = consumeOnce;
    if (!Number.isInteger(requestDeadlineMs) || requestDeadlineMs < 1 ||
      requestDeadlineMs > PROVIDER_REQUEST_DEADLINE_MS) {
      throw new Error(`request deadline must be between 1 and ${PROVIDER_REQUEST_DEADLINE_MS} ms`);
    }
    this.requestDeadlineMs = requestDeadlineMs;
  }

  async submit(input: CrawlRequest): Promise<string> {
    if (!isLiveCrawlAuthorized(this.preflight)) {
      throw new Error("live crawl blocked: complete and explicitly approve every preflight condition");
    }
    if (!isSafeCrawlRequest(input)) throw new Error("live crawl request violates the approved scope or limits");
    if (this.hasSubmitted) throw new Error("only one live crawl submission is allowed per provider instance");
    this.hasSubmitted = true;
    await this.consumeOnce.consumeOnce({
      sourceUrl: input.url,
      pageLimit: input.limit,
      depth: input.depth,
    });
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
    const response = await this.call(
      `/browser-run/crawl/${encodeURIComponent(jobId)}?limit=1`,
      {},
      MAX_POLL_RESPONSE_BYTES,
    );
    if (!isObject(response.result) || typeof response.result.status !== "string") {
      throw new Error("Cloudflare Browser Run returned an invalid job status");
    }
    const { status, id, total, finished, browserSecondsUsed } = response.result;
    return {
      status,
      id: stringOrUndefined(id),
      total: countOrUndefined(total, "total"),
      finished: countOrUndefined(finished, "finished"),
      browserSecondsUsed: numberOrUndefined(browserSecondsUsed),
    };
  }

  async page(jobId: string, cursor?: number): Promise<CrawlPage> {
    this.validateJobId(jobId);
    const query = new URLSearchParams({ limit: "20" });
    if (cursor !== undefined) query.set("cursor", String(cursor));
    const response = await this.call(`/browser-run/crawl/${encodeURIComponent(jobId)}?${query}`);
    if (!isObject(response.result)) {
      throw new Error("Cloudflare Browser Run returned malformed page results");
    }
    const result = response.result;
    const rawRecords = result.records;
    if (!Array.isArray(rawRecords)) throw new Error("Cloudflare Browser Run returned malformed page results");
    if (rawRecords.length > MAX_PROVIDER_RECORDS_PER_PAGE) {
      throw new Error("Cloudflare Browser Run page exceeded record limit");
    }
    let nextCursor: number | undefined;
    if (Object.hasOwn(result, "cursor")) {
      if (!Number.isSafeInteger(result.cursor) || (result.cursor as number) < 0) {
        throw new Error("Cloudflare Browser Run returned an invalid pagination cursor");
      }
      nextCursor = result.cursor as number;
    }
    const records = rawRecords.map(parseRecord);
    return {
      records,
      cursor: nextCursor,
      total: countOrUndefined(result.total, "total"),
      finished: countOrUndefined(result.finished, "finished"),
    };
  }

  private validateJobId(jobId: string): void {
    if (!JOB_ID.test(jobId)) throw new Error("invalid Cloudflare crawl job ID");
  }

  private async call(
    path: string,
    init: RequestInit = {},
    maxResponseBytes = MAX_PROVIDER_RESPONSE_BYTES,
  ): Promise<Record<string, unknown>> {
    const url = new URL(`${API_ROOT}/accounts/${encodeURIComponent(this.accountId)}${path}`);
    if (url.origin !== "https://api.cloudflare.com") throw new Error("invalid Cloudflare API destination");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = (async () => {
      const response = await this.request(url, {
        ...init,
        signal: controller.signal,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json",
          ...init.headers,
        },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Cloudflare API returned HTTP ${response.status}`);
      }
      const data = await readBoundedJson(response, controller.signal, maxResponseBytes);
      if (!isObject(data) || data.success !== true) {
        throw new Error("Cloudflare API returned an unsuccessful response");
      }
      return data;
    })();
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Cloudflare API request deadline exceeded after ${this.requestDeadlineMs} ms`));
      }, this.requestDeadlineMs);
    });
    try {
      return await Promise.race([operation, deadline]);
    } catch (error) {
      if (error instanceof Error && /deadline|byte limit|invalid JSON|unsuccessful response/.test(error.message)) {
        throw error;
      }
      if (init.method === "POST") {
        // The POST might have reached Cloudflare. Never retry an ambiguous submission.
        throw new Error("Cloudflare API request failed or had an ambiguous outcome; do not retry automatically");
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

function isSafeCrawlRequest(request: CrawlRequest): boolean {
  if (!request || !Array.isArray(request.formats) || !Array.isArray(request.crawlPurposes) ||
    !request.options || !Array.isArray(request.options.includePatterns)) return false;
  if (!validateScopedUrl(request.url, request.url)) return false;
  const root = new URL(request.url);
  const expectedPattern = `${root.origin}${root.pathname}**`;
  return Number.isInteger(request.limit) && request.limit >= 1 && request.limit <= MAX_CRAWL_PAGES &&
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

function countOrUndefined(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Cloudflare Browser Run returned an invalid ${field} count`);
  }
  return value as number;
}

async function readBoundedJson(
  response: Response,
  signal: AbortSignal,
  maxResponseBytes: number,
): Promise<unknown> {
  const declaredLength = response.headers.get("Content-Length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > maxResponseBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Cloudflare API response exceeded byte limit");
  }
  if (!response.body) throw new Error("Cloudflare API returned an empty response body");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  const cancelOnAbort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancelOnAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Cloudflare API response exceeded byte limit");
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancelOnAbort);
    reader.releaseLock();
  }

  const bytes = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Cloudflare API returned invalid JSON encoding");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Cloudflare API returned invalid JSON");
  }
}
