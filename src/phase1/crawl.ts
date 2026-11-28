import { canonicalPageUrl, normalizeMarkdown, validateScopedUrl } from "./url.ts";
import {
  MAX_CRAWL_PAGES,
  MAX_MARKDOWN_PAGE_BYTES,
  MAX_MARKDOWN_TOTAL_BYTES,
  MAX_PROVIDER_RECORDS_PER_PAGE,
  utf8ByteLength,
} from "./limits.ts";

export interface CrawlRecord {
  url: string;
  status: string;
  outcome?: string;
  markdown?: string;
  metadata?: { url?: string; status?: number; title?: string };
}

export interface CrawlRequest {
  url: string;
  limit: number;
  depth: number;
  render: false;
  formats: readonly ["markdown"];
  source: "links";
  crawlPurposes: readonly ["search"];
  contentUse: "reference";
  options: {
    includeExternalLinks: false;
    includeSubdomains: false;
    includePatterns: readonly string[];
  };
}

export interface CrawlPage {
  records: CrawlRecord[];
  cursor?: number;
  total?: number;
  finished?: number;
}

export interface CrawlJob {
  status: string;
  id?: string;
  total?: number;
  finished?: number;
  browserSecondsUsed?: number;
}

export interface CrawlProvider {
  readonly name?: string;
  submit(request: CrawlRequest): Promise<string>;
  poll(jobId: string): Promise<CrawlJob>;
  page(jobId: string, cursor?: number): Promise<CrawlPage>;
}

export interface CollectionOptions {
  maxPolls: number;
  pageLimit?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  pollIntervalMs?: number;
}

export interface CollectedCrawl {
  pages: Array<{ sourceUrl: string; finalUrl: string; markdown: string }>;
  failures: Array<{ url: string; reason: string }>;
  coverage: {
    status: "complete_within_declared_scope" | "partial";
    limitHit: boolean;
    duplicateCount: number;
    rejectedCount: number;
    providerReportedCount: number | null;
    receivedCount: number;
    successfulCount: number;
    failedCount: number;
    omittedCount: number;
    totalsConsistent: boolean;
    unresolvedCount: number;
    paginationComplete: boolean;
    paginationState: "complete" | "incomplete" | "unknown";
    explanation: string;
  };
  job: CrawlJob;
}

const TERMINAL = new Set([
  "completed",
  "errored",
  "cancelled_due_to_timeout",
  "cancelled_due_to_limits",
  "cancelled_by_user",
]);
const SUCCESSFUL_RECORD = (record: CrawlRecord) =>
  record.status === "completed" && (record.outcome === undefined || record.outcome === "success");

export async function acquirePages(
  provider: CrawlProvider,
  rootUrl: string,
  requestedLimit: number,
  options: CollectionOptions,
): Promise<CollectedCrawl> {
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > MAX_CRAWL_PAGES) {
    throw new Error(`page limit must be between 1 and ${MAX_CRAWL_PAGES}`);
  }
  if (!Number.isInteger(options.maxPolls) || options.maxPolls < 1 || options.maxPolls > 120) {
    throw new Error("maxPolls must be between 1 and 120");
  }
  if (options.pageLimit !== undefined &&
    (!Number.isInteger(options.pageLimit) || options.pageLimit < 1 || options.pageLimit > requestedLimit)) {
    throw new Error("pageLimit must be between 1 and the requested limit");
  }
  if (!validateScopedUrl(rootUrl, rootUrl)) throw new Error("root URL is outside the approved OpenCode docs scope");
  const jobId = await provider.submit({
    url: rootUrl,
    limit: requestedLimit,
    depth: 2,
    render: false,
    formats: ["markdown"],
    source: "links",
    crawlPurposes: ["search"],
    contentUse: "reference",
    options: {
      includeExternalLinks: false,
      includeSubdomains: false,
      includePatterns: [`${new URL(rootUrl).origin}${new URL(rootUrl).pathname}**`],
    },
  });
  if (typeof jobId !== "string" || jobId.trim().length === 0) throw new Error("provider returned invalid job id");

  let job: CrawlJob | undefined;
  for (let poll = 0; poll < options.maxPolls; poll += 1) {
    job = await provider.poll(jobId);
    if (!job || typeof job.status !== "string") throw new Error("provider returned invalid job status");
    if (TERMINAL.has(job.status)) break;
    if (job.status !== "running") throw new Error(`provider returned unknown job status: ${job.status}`);
    if (poll + 1 < options.maxPolls) {
      await (options.sleep ?? defaultSleep)(options.pollIntervalMs ?? 1_000);
    }
  }
  if (!job || !TERMINAL.has(job.status)) throw new Error("crawl job timed out during bounded polling");
  if (job.status !== "completed") throw new Error(`crawl job ended with ${job.status}`);

  const pageLimit = Math.min(requestedLimit, options.pageLimit ?? requestedLimit);
  const collected: CrawlRecord[] = [];
  const cursors = new Set<number>();
  let cursor: number | undefined;
  let paginationComplete = false;
  let providerReportedCount: number | null = null;
  let totalsConsistent = true;
  let receivedCount = 0;
  let duplicateCount = 0;
  let rejectedCount = 0;
  let omittedCount = 0;
  const seenUrls = new Set<string>();

  const recordReportedTotal = (value: number | undefined) => {
    if (value === undefined) return;
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("provider reported an invalid record total");
    if (providerReportedCount === null) providerReportedCount = value;
    else if (providerReportedCount !== value) totalsConsistent = false;
  };

  recordReportedTotal(job.total);
  if (job.finished !== undefined) {
    if (!Number.isSafeInteger(job.finished) || job.finished < 0) totalsConsistent = false;
    if (job.total !== undefined && job.finished !== job.total) totalsConsistent = false;
  }

  for (let pageNumber = 0; pageNumber < MAX_CRAWL_PAGES; pageNumber += 1) {
    const result = await provider.page(jobId, cursor);
    if (!result || !Array.isArray(result.records)) throw new Error("provider returned invalid pagination records");
    if (result.records.length > MAX_PROVIDER_RECORDS_PER_PAGE) {
      throw new Error("provider page exceeded record limit");
    }
    recordReportedTotal(result.total);
    if (result.finished !== undefined) {
      if (!Number.isSafeInteger(result.finished) || result.finished < 0) totalsConsistent = false;
      if (result.total !== undefined && result.finished !== result.total) totalsConsistent = false;
    }
    receivedCount += result.records.length;
    if (receivedCount > MAX_CRAWL_PAGES) throw new Error("provider result exceeded total record limit");
    for (const record of result.records) {
      if (!isCrawlRecord(record)) throw new Error("provider returned malformed record");
      if (!validateScopedUrl(rootUrl, record.url)) {
        rejectedCount += 1;
        continue;
      }
      const canonicalUrl = canonicalPageUrl(record.url);
      if (seenUrls.has(canonicalUrl)) {
        duplicateCount += 1;
        continue;
      }
      seenUrls.add(canonicalUrl);
      if (collected.length < pageLimit) collected.push(record);
      else omittedCount += 1;
    }
    if (result.cursor === undefined) {
      paginationComplete = true;
      break;
    }
    if (!Number.isSafeInteger(result.cursor) || result.cursor < 0 || cursors.has(result.cursor)) {
      throw new Error("provider pagination cursor is invalid or repeated");
    }
    cursors.add(result.cursor);
    cursor = result.cursor;
    if (collected.length >= pageLimit) break;
    if (pageNumber === MAX_CRAWL_PAGES - 1) throw new Error("provider pagination exceeded bounded page count");
  }

  const recordsToProcess = collected.slice(0, pageLimit);
  const pages: CollectedCrawl["pages"] = [];
  const failures: CollectedCrawl["failures"] = [];
  let markdownBytes = 0;
  for (const record of recordsToProcess) {
    if (!SUCCESSFUL_RECORD(record) || typeof record.markdown !== "string") {
      failures.push({ url: record.url, reason: record.outcome ?? record.status });
      continue;
    }
    if (record.markdown.length > MAX_MARKDOWN_PAGE_BYTES) throw new Error("Markdown page exceeded byte limit");
    const pageBytes = utf8ByteLength(record.markdown);
    if (pageBytes > MAX_MARKDOWN_PAGE_BYTES) throw new Error("Markdown page exceeded byte limit");
    markdownBytes += pageBytes;
    if (markdownBytes > MAX_MARKDOWN_TOTAL_BYTES) throw new Error("Markdown collection exceeded byte limit");
    const finalUrl = record.metadata?.url ?? record.url;
    if (!validateScopedUrl(rootUrl, finalUrl)) {
      rejectedCount += 1;
      continue;
    }
    pages.push({
      sourceUrl: canonicalPageUrl(record.url),
      finalUrl: canonicalPageUrl(finalUrl),
      markdown: normalizeMarkdown(record.markdown),
    });
  }
  // Reaching the configured ceiling is not evidence that no eligible page was omitted.
  const limitHit = collected.length >= pageLimit || omittedCount > 0 ||
    (providerReportedCount !== null && providerReportedCount > pageLimit);
  const unresolvedCount = failures.length + rejectedCount + omittedCount;
  if (paginationComplete && providerReportedCount !== null &&
    providerReportedCount !== receivedCount) totalsConsistent = false;
  const accountedCount = pages.length + failures.length + duplicateCount + rejectedCount + omittedCount;
  if (accountedCount !== receivedCount) totalsConsistent = false;
  const paginationState = paginationComplete ? "complete" : "incomplete";
  const complete = paginationComplete && !limitHit && unresolvedCount === 0 &&
    totalsConsistent && providerReportedCount !== null && providerReportedCount === receivedCount;
  return {
    pages,
    failures,
    job,
    coverage: {
      status: complete ? "complete_within_declared_scope" : "partial",
      limitHit,
      duplicateCount,
      rejectedCount,
      providerReportedCount,
      receivedCount,
      successfulCount: pages.length,
      failedCount: failures.length,
      omittedCount,
      totalsConsistent,
      unresolvedCount,
      paginationComplete,
      paginationState,
      explanation: complete
        ? "All provider-reported eligible records within the declared scope completed; this is not proof of site-wide completeness."
        : "Coverage is partial because counts were missing or inconsistent, results were capped, failed, rejected, or pagination was incomplete.",
    },
  };
}

export async function collectCrawl(
  records: CrawlRecord[],
  options: { rootUrl: string; pageLimit: number; paginationComplete: boolean; limitHit?: boolean },
): Promise<CollectedCrawl> {
  const provider: CrawlProvider = {
    submit: async () => "local",
    poll: async () => ({ status: "completed" }),
    page: async () => ({ records }),
  };
  const result = await acquirePages(provider, options.rootUrl, options.pageLimit, { maxPolls: 1 });
  const failures = result.failures;
  const limitHit = options.limitHit ?? result.coverage.limitHit;
  const complete = options.paginationComplete && !limitHit && failures.length === 0 &&
    result.coverage.rejectedCount === 0 && result.coverage.omittedCount === 0 &&
    result.coverage.providerReportedCount !== null &&
    result.coverage.providerReportedCount === result.coverage.receivedCount &&
    result.coverage.totalsConsistent;
  return {
    ...result,
    coverage: {
      ...result.coverage,
      status: complete ? "complete_within_declared_scope" : "partial",
      limitHit,
      paginationComplete: options.paginationComplete,
      paginationState: options.paginationComplete ? "complete" : "incomplete",
      explanation: complete
        ? "All provider-reported eligible records within the declared scope completed; this is not proof of site-wide completeness."
        : "Coverage is partial because results were capped, failed, rejected, duplicated, or pagination was incomplete.",
    },
  };
}

function isCrawlRecord(value: unknown): value is CrawlRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<CrawlRecord>;
  return typeof record.url === "string" && typeof record.status === "string" &&
    (record.markdown === undefined || typeof record.markdown === "string") &&
    (record.outcome === undefined || typeof record.outcome === "string") &&
    (record.metadata === undefined || (typeof record.metadata === "object" && record.metadata !== null));
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
