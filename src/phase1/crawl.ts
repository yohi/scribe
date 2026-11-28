import { canonicalPageUrl, normalizeMarkdown, validateScopedUrl } from "./url.ts";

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
  formats: ["markdown"];
  source: "links";
  crawlPurposes: ["search"];
  contentUse: "reference";
  options: {
    includeExternalLinks: false;
    includeSubdomains: false;
    includePatterns: string[];
  };
}

export interface CrawlPage {
  records: CrawlRecord[];
  cursor?: string;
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
  page(jobId: string, cursor?: string): Promise<CrawlPage>;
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
    totalDiscovered: number | null;
    unresolvedCount: number;
    paginationComplete: boolean;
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
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 20) {
    throw new Error("page limit must be between 1 and 20");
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
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let paginationComplete = false;
  let totalDiscovered: number | null = Number.isSafeInteger(job.total) ? job.total! : null;
  let duplicateCount = 0;
  let rejectedCount = 0;

  for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
    const result = await provider.page(jobId, cursor);
    if (!result || !Array.isArray(result.records)) throw new Error("provider returned invalid pagination records");
    if (result.total !== undefined) {
      if (!Number.isSafeInteger(result.total) || result.total < 0) throw new Error("provider returned invalid pagination total");
      totalDiscovered = result.total;
    }
    for (const record of result.records) {
      if (!isCrawlRecord(record)) throw new Error("provider returned malformed record");
      if (!validateScopedUrl(rootUrl, record.url)) {
        rejectedCount += 1;
        continue;
      }
      if (collected.some((entry) => canonicalPageUrl(entry.url) === canonicalPageUrl(record.url))) {
        duplicateCount += 1;
        continue;
      }
      if (collected.length < pageLimit) collected.push(record);
    }
    if (result.cursor === undefined || result.cursor === "") {
      paginationComplete = true;
      break;
    }
    if (typeof result.cursor !== "string" || result.cursor.length > 2048 || cursors.has(result.cursor)) {
      throw new Error("provider pagination cursor is invalid or repeated");
    }
    cursors.add(result.cursor);
    cursor = result.cursor;
    if (collected.length >= pageLimit) break;
    if (pageNumber === 19) throw new Error("provider pagination exceeded bounded page count");
  }

  const recordsToProcess = collected.slice(0, pageLimit);
  const pages: CollectedCrawl["pages"] = [];
  const failures: CollectedCrawl["failures"] = [];
  for (const record of recordsToProcess) {
    if (!SUCCESSFUL_RECORD(record) || typeof record.markdown !== "string") {
      failures.push({ url: record.url, reason: record.outcome ?? record.status });
      continue;
    }
    const finalUrl = record.metadata?.url ?? record.url;
    if (!validateScopedUrl(rootUrl, finalUrl)) {
      rejectedCount += 1;
      failures.push({ url: record.url, reason: "final URL is outside declared scope" });
      continue;
    }
    pages.push({
      sourceUrl: canonicalPageUrl(record.url),
      finalUrl: canonicalPageUrl(finalUrl),
      markdown: normalizeMarkdown(record.markdown),
    });
  }
  // Reaching the configured ceiling is not evidence that no eligible page was omitted.
  const limitHit = collected.length >= pageLimit;
  const unresolvedCount = failures.length + rejectedCount;
  const complete = paginationComplete && !limitHit && unresolvedCount === 0;
  return {
    pages,
    failures,
    job,
    coverage: {
      status: complete ? "complete_within_declared_scope" : "partial",
      limitHit,
      duplicateCount,
      rejectedCount,
      totalDiscovered,
      unresolvedCount,
      paginationComplete,
      explanation: complete
        ? "All provider-reported eligible pages within the declared scope completed; this is not proof of site-wide completeness."
        : "Coverage is partial because results were capped, failed, rejected, duplicated, or pagination was incomplete.",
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
    result.coverage.rejectedCount === 0;
  return {
    ...result,
    coverage: {
      ...result.coverage,
      status: complete ? "complete_within_declared_scope" : "partial",
      limitHit,
      paginationComplete: options.paginationComplete,
      explanation: complete
        ? "All provider-reported eligible pages within the declared scope completed; this is not proof of site-wide completeness."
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
