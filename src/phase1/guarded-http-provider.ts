import { lookup } from "node:dns/promises";
import { request as httpsRequest, Agent } from "node:https";
import type { IncomingMessage } from "node:http";
import { connect as tlsConnect, checkServerIdentity } from "node:tls";
import ipaddr from "ipaddr.js";
import type { CrawlJob, CrawlPage, CrawlProvider, CrawlRecord, CrawlRequest } from "./crawl.ts";
import { isLiveCrawlAuthorized, type ConsumeOnceAuthorization, type LiveAuthorization } from "./preflight.ts";
import {
  MAX_CRAWL_PAGES,
  MAX_CRAWL_DEPTH,
  MAX_MARKDOWN_PAGE_BYTES,
  MAX_MARKDOWN_TOTAL_BYTES,
  MAX_PROVIDER_RECORDS_PER_PAGE,
  MAX_PROVIDER_RESPONSE_BYTES,
  PROVIDER_REQUEST_DEADLINE_MS,
  utf8ByteLength,
} from "./limits.ts";
import { decodeText, extractPageLinks, isNativeMarkdown, sanitizeFetchedMarkdown, convertHtmlToMarkdown } from "./html-markdown.ts";
import { canonicalPageUrl, validateScopedUrl } from "./url.ts";

export const MAX_CRAWL_JOB_DURATION_MS = 5 * 60 * 1_000;
const MAX_REDIRECTS = 5;
const ROBOTS_URL = "https://opencode.ai/robots.txt";
const MAX_ROBOTS_BYTES = 64 * 1024;
const REGEX_META_CHARACTERS = new Set([".", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);
const DENY_CONSUME_ONCE: ConsumeOnceAuthorization = {
  consumeOnce: async () => {
    throw new Error("live acquisition blocked: no persistent consume-once authorization is configured");
  },
};

export interface GuardedHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  remoteAddress: string;
  tlsAuthorized: boolean;
}

export interface GuardedHttpRequestOptions {
  pinnedAddress: string;
  maxBytes: number;
  signal: AbortSignal;
}

export interface GuardedHttpTransport {
  resolve(hostname: string): Promise<readonly string[]>;
  request(url: URL, options: GuardedHttpRequestOptions): Promise<GuardedHttpResponse>;
}

export interface GuardedHttpProviderOptions {
  transport?: GuardedHttpTransport;
  preflight?: LiveAuthorization;
  runtimeSafetyVerified?: boolean;
  consumeOnce?: ConsumeOnceAuthorization;
  respectRobots?: boolean;
  reserveHttpsRequest?: () => Promise<unknown>;
  jobTimeoutMs?: number;
  maxResponseBytes?: number;
}

interface QueuedUrl {
  url: string;
  depth: number;
}

interface CompletedJob {
  records: CrawlRecord[];
  total: number;
  finished: number;
}

class CrawlJobDeadlineError extends Error {
  constructor() {
    super("guarded HTTP job exceeded its total execution deadline");
    this.name = "CrawlJobDeadlineError";
  }
}

class HttpsRequestBudgetError extends Error {
  constructor() {
    super("runtime HTTPS request budget reservation failed");
    this.name = "HttpsRequestBudgetError";
  }
}

interface RobotsRule {
  allow: boolean;
  path: string;
}

export class GuardedHttpProvider implements CrawlProvider {
  readonly name = "guarded-http";
  private readonly transport: GuardedHttpTransport;
  private readonly preflight: LiveAuthorization;
  private readonly runtimeSafetyVerified: boolean;
  private readonly consumeOnce: ConsumeOnceAuthorization;
  private readonly respectRobots: boolean;
  private readonly reserveHttpsRequest?: () => Promise<unknown>;
  private readonly jobTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private hasSubmitted = false;
  private jobId?: string;
  private result?: CompletedJob;
  private robotsRules: RobotsRule[] = [];

  constructor(options: GuardedHttpProviderOptions = {}) {
    this.transport = options.transport ?? new NodePinnedHttpsTransport();
    this.preflight = options.preflight ?? {
      liveEnabled: false,
      planVerified: false,
      budgetVerified: false,
      networkSafetyVerified: false,
    };
    this.runtimeSafetyVerified = options.runtimeSafetyVerified ?? false;
    this.consumeOnce = options.consumeOnce ?? DENY_CONSUME_ONCE;
    this.respectRobots = options.respectRobots ?? false;
    this.reserveHttpsRequest = options.reserveHttpsRequest;
    this.jobTimeoutMs = options.jobTimeoutMs ?? MAX_CRAWL_JOB_DURATION_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_PROVIDER_RESPONSE_BYTES;
    if (!Number.isInteger(this.jobTimeoutMs) || this.jobTimeoutMs < 1 ||
      this.jobTimeoutMs > MAX_CRAWL_JOB_DURATION_MS) {
      throw new Error(`job deadline must be between 1 and ${MAX_CRAWL_JOB_DURATION_MS} ms`);
    }
    if (!Number.isInteger(this.maxResponseBytes) || this.maxResponseBytes < 1 ||
      this.maxResponseBytes > MAX_PROVIDER_RESPONSE_BYTES) {
      throw new Error(`response byte limit must be between 1 and ${MAX_PROVIDER_RESPONSE_BYTES}`);
    }
  }

  async submit(request: CrawlRequest): Promise<string> {
    if (!isLiveCrawlAuthorized(this.preflight) || !this.runtimeSafetyVerified) {
      throw new Error("live acquisition blocked: explicit preflight and runtime safety verification are required");
    }
    if (!isSafeRequest(request)) throw new Error("acquisition request violates the approved OpenCode docs scope or limits");
    if (this.hasSubmitted) throw new Error("only one live job is allowed per provider instance");
    const approvedRequest = snapshotCrawlRequest(request);
    if (!isSafeRequest(approvedRequest)) throw new Error("acquisition request changed while being validated");
    this.hasSubmitted = true;
    await this.consumeOnce.consumeOnce({
      sourceUrl: approvedRequest.url,
      pageLimit: approvedRequest.limit,
      depth: approvedRequest.depth,
    });

    const jobId = `guarded-${crypto.randomUUID()}`;
    this.jobId = jobId;
    this.result = await this.runBoundedCrawl(approvedRequest);
    return jobId;
  }

  async poll(jobId: string): Promise<CrawlJob> {
    this.assertJobId(jobId);
    if (!this.result) throw new Error("guarded HTTP job is not complete");
    return {
      status: "completed",
      id: jobId,
      total: this.result.total,
      finished: this.result.finished,
    };
  }

  async page(jobId: string, cursor?: number): Promise<CrawlPage> {
    this.assertJobId(jobId);
    if (cursor !== undefined) throw new Error("guarded HTTP provider has no additional result pages");
    if (!this.result) throw new Error("guarded HTTP job is not complete");
    return {
      records: this.result.records,
      total: this.result.total,
      finished: this.result.finished,
    };
  }

  private assertJobId(jobId: string): void {
    if (!this.jobId || jobId !== this.jobId) throw new Error("invalid guarded HTTP job ID");
  }

  private async runBoundedCrawl(request: CrawlRequest): Promise<CompletedJob> {
    const startedAt = Date.now();
    this.robotsRules = this.respectRobots ? await this.fetchRobotsPolicy(startedAt) : [];
    const queue: QueuedUrl[] = [{ url: canonicalPageUrl(request.url), depth: 0 }];
    const discovered = new Set([canonicalPageUrl(request.url)]);
    const records: CrawlRecord[] = [];
    let discoveryCapped = false;
    let totalMarkdownBytes = 0;

    while (queue.length > 0 && records.length < request.limit) {
      assertJobDeadline(startedAt, this.jobTimeoutMs);
      const current = queue.shift()!;
      try {
        const fetched = await this.fetchWithRedirects(current.url, request.url, startedAt);
        assertJobDeadline(startedAt, this.jobTimeoutMs);
        const markdown = fetched.markdown;
        const pageBytes = utf8ByteLength(markdown);
        if (pageBytes > MAX_MARKDOWN_PAGE_BYTES) throw new Error("Markdown page exceeded byte limit");
        if (pageBytes > MAX_MARKDOWN_TOTAL_BYTES - totalMarkdownBytes) {
          throw new Error("Markdown collection exceeded byte limit");
        }

        let links: string[] = [];
        if (current.depth < request.depth) {
          links = extractPageLinks(
            fetched.source,
            request.url,
            fetched.finalUrl,
            fetched.contentType,
          );
        }
        assertJobDeadline(startedAt, this.jobTimeoutMs);
        totalMarkdownBytes += pageBytes;
        records.push({
          url: current.url,
          status: "completed",
          outcome: "success",
          markdown,
          metadata: { url: fetched.finalUrl, status: fetched.status },
        });
        if (current.depth < request.depth) {
          for (const url of links) {
            const canonical = canonicalPageUrl(url);
            if (discovered.has(canonical)) continue;
            discovered.add(canonical);
            if (discovered.size <= request.limit) {
              queue.push({ url: canonical, depth: current.depth + 1 });
            } else {
              discoveryCapped = true;
            }
          }
        }
      } catch (error) {
        if (error instanceof CrawlJobDeadlineError || error instanceof HttpsRequestBudgetError) throw error;
        records.push({
          url: current.url,
          status: "errored",
          outcome: error instanceof Error ? error.message.slice(0, 256) : "fetch failed",
        });
      }
    }

    assertJobDeadline(startedAt, this.jobTimeoutMs);
    const total = discoveryCapped
      ? Math.max(discovered.size, request.limit + 1)
      : discovered.size;
    return { records, total, finished: records.length };
  }

  private async fetchWithRedirects(
    initialUrl: string,
    rootUrl: string,
    startedAt: number,
  ): Promise<{ finalUrl: string; status: number; markdown: string; source: string; contentType: string }> {
    let current = initialUrl;
    const visited = new Set<string>();
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
      if (!validateScopedUrl(rootUrl, current)) throw new Error("redirect or page URL is outside the approved scope");
      if (visited.has(current)) throw new Error("redirect loop detected");
      visited.add(current);

      const target = new URL(current);
      if (target.protocol !== "https:") throw new Error("only HTTPS acquisition is allowed");
      if (this.respectRobots && !robotsAllows(this.robotsRules, target.pathname + target.search)) {
        throw new Error("robots.txt disallows this document URL");
      }
      const response = await this.requestPinnedHttps(target, startedAt, this.maxResponseBytes);

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (redirectCount === MAX_REDIRECTS) throw new Error("redirect count exceeded limit");
        const location = response.headers.location;
        if (!location) throw new Error("redirect response has no location");
        let next: URL;
        try {
          next = new URL(location, target);
        } catch {
          throw new Error("redirect location is invalid");
        }
        if (!validateScopedUrl(rootUrl, next.href)) {
          throw new Error("redirect is outside the approved scope");
        }
        current = next.href;
        continue;
      }
      if (response.status === 206) {
        throw new Error("partial content response (HTTP 206) cannot be treated as a complete page");
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`source returned HTTP ${response.status}`);
      }

      const contentType = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (!isNativeMarkdown(contentType) && contentType !== "text/html" && contentType !== "application/xhtml+xml") {
        throw new Error("source returned an unsupported content type");
      }
      if (response.headers["content-encoding"] &&
        response.headers["content-encoding"].toLowerCase() !== "identity") {
        throw new Error("compressed HTTP responses are not accepted");
      }
      const source = decodeText(response.body);
      const markdown = isNativeMarkdown(contentType)
        ? sanitizeFetchedMarkdown(source)
        : convertHtmlToMarkdown(source);
      if (utf8ByteLength(markdown) > MAX_MARKDOWN_PAGE_BYTES) {
        throw new Error("Markdown page exceeded byte limit");
      }
      return {
        finalUrl: canonicalPageUrl(current),
        status: response.status,
        markdown,
        source,
        contentType,
      };
    }
    throw new Error("redirect count exceeded limit");
  }

  private async fetchRobotsPolicy(startedAt: number): Promise<RobotsRule[]> {
    const target = new URL(ROBOTS_URL);
    const response = await this.requestPinnedHttps(target, startedAt, MAX_ROBOTS_BYTES);
    if (response.status >= 300 && response.status < 400) {
      throw new Error("robots.txt redirect is not allowed");
    }
    if (response.status !== 200) throw new Error("robots.txt policy could not be confirmed");
    const contentType = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "text/plain") throw new Error("robots.txt returned an unsupported content type");
    return parseRobotsRules(decodeText(response.body));
  }

  private async requestPinnedHttps(
    target: URL,
    startedAt: number,
    maxBytes: number,
  ): Promise<GuardedHttpResponse> {
    const remainingJobMs = this.jobTimeoutMs - (Date.now() - startedAt);
    if (remainingJobMs <= 0) throw new CrawlJobDeadlineError();
    if (this.reserveHttpsRequest) {
      try {
        await this.reserveHttpsRequest();
      } catch {
        throw new HttpsRequestBudgetError();
      }
    }
    const controller = new AbortController();
    const deadlineMs = Math.min(PROVIDER_REQUEST_DEADLINE_MS, remainingJobMs);
    const jobDeadlineControlsRequest = remainingJobMs <= PROVIDER_REQUEST_DEADLINE_MS;
    const timer = setTimeout(() => controller.abort(), deadlineMs);
    let pinnedAddress: string;
    let response: GuardedHttpResponse;
    try {
      const addresses = await withAbort(
        this.transport.resolve(target.hostname),
        controller.signal,
      );
      if (!Array.isArray(addresses) || addresses.length === 0 ||
        addresses.some((address) => !isPublicAddress(address))) {
        throw new Error("DNS returned an unsafe, reserved, or invalid destination address");
      }
      pinnedAddress = addresses[0]!;
      response = await withAbort(
        this.transport.request(target, {
          pinnedAddress,
          maxBytes,
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted) {
        if (jobDeadlineControlsRequest) throw new CrawlJobDeadlineError();
        throw new Error("guarded HTTP request deadline exceeded during DNS resolution or request");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (!sameAddress(response.remoteAddress, pinnedAddress)) {
      throw new Error("connected peer address did not match the pinned DNS address");
    }
    if (!response.tlsAuthorized) throw new Error("TLS certificate or hostname verification failed");
    if (response.body.byteLength > maxBytes) throw new Error("provider response exceeded byte limit");
    return response;
  }
}

function parseRobotsRules(contents: string): RobotsRule[] {
  if (contents.length > MAX_ROBOTS_BYTES) throw new Error("robots.txt exceeded byte limit");
  const groups: Array<{ agents: string[]; rules: RobotsRule[] }> = [];
  let group: { agents: string[]; rules: RobotsRule[] } = { agents: [], rules: [] };
  let hasDirective = false;
  for (const rawLine of contents.split(/\r?\n/)) {
    const commentStart = rawLine.indexOf("#");
    const line = (commentStart < 0 ? rawLine : rawLine.slice(0, commentStart)).trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 1) throw new Error("robots.txt contains a malformed directive");
    const name = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (name === "user-agent") {
      if (hasDirective) {
        groups.push(group);
        group = { agents: [], rules: [] };
        hasDirective = false;
      }
      if (!value) throw new Error("robots.txt contains an empty user-agent");
      group.agents.push(value.toLowerCase());
      continue;
    }
    if (name === "allow" || name === "disallow") {
      if (group.agents.length === 0) throw new Error("robots.txt rule has no user-agent");
      hasDirective = true;
      if (value) group.rules.push({ allow: name === "allow", path: value });
    }
  }
  if (group.agents.length > 0) groups.push(group);
  const matching = groups.filter((item) => item.agents.includes("*"));
  return matching.flatMap((item) => item.rules);
}

function robotsAllows(rules: readonly RobotsRule[], path: string): boolean {
  let selected: RobotsRule | undefined;
  let selectedSpecificity = -1;
  for (const rule of rules) {
    const anchored = rule.path.endsWith("$");
    const rulePath = anchored ? rule.path.slice(0, -1) : rule.path;
    const pattern = [...rulePath].map((character) => {
      if (character === "*") return ".*";
      return REGEX_META_CHARACTERS.has(character) ? `\\${character}` : character;
    }).join("");
    const expression = new RegExp(`^${pattern}${anchored ? "$" : ""}`);
    if (!expression.test(path)) continue;
    const specificity = [...rulePath].filter((character) => character !== "*").length;
    if (specificity > selectedSpecificity ||
      (specificity === selectedSpecificity && rule.allow)) {
      selected = rule;
      selectedSpecificity = specificity;
    }
  }
  return selected?.allow ?? true;
}

function assertJobDeadline(startedAt: number, timeoutMs: number): void {
  if (Date.now() - startedAt >= timeoutMs) throw new CrawlJobDeadlineError();
}

export function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6" && parsed.isIPv4MappedAddress()) return false;
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

export function sameAddress(left: string, right: string): boolean {
  try {
    return ipaddr.process(left).toString() === ipaddr.process(right).toString();
  } catch {
    return false;
  }
}

function isSafeRequest(request: CrawlRequest): boolean {
  if (!request || !Array.isArray(request.formats) || !Array.isArray(request.crawlPurposes) ||
    !request.options || !Array.isArray(request.options.includePatterns)) return false;
  if (!validateScopedUrl(request.url, request.url)) return false;
  const root = new URL(request.url);
  return Number.isInteger(request.limit) && request.limit >= 1 && request.limit <= MAX_CRAWL_PAGES &&
    Number.isInteger(request.depth) && request.depth >= 1 && request.depth <= MAX_CRAWL_DEPTH &&
    request.render === false &&
    request.formats.length === 1 && request.formats[0] === "markdown" &&
    request.source === "links" &&
    request.crawlPurposes.length === 1 && request.crawlPurposes[0] === "search" &&
    request.contentUse === "reference" &&
    request.options.includeExternalLinks === false &&
    request.options.includeSubdomains === false &&
    request.options.includePatterns.length === 1 &&
    request.options.includePatterns[0] === `${root.origin}${root.pathname}**`;
}

function snapshotCrawlRequest(request: CrawlRequest): CrawlRequest {
  return {
    url: request.url,
    limit: request.limit,
    depth: request.depth,
    render: request.render,
    formats: [...request.formats] as ["markdown"],
    source: request.source,
    crawlPurposes: [...request.crawlPurposes] as ["search"],
    contentUse: request.contentUse,
    options: {
      includeExternalLinks: request.options.includeExternalLinks,
      includeSubdomains: request.options.includeSubdomains,
      includePatterns: [...request.options.includePatterns],
    },
  };
}

export class PinnedHttpsTransportError extends Error {
  readonly stage: "tls_connect" | "tls_verification" | "peer_verification" | "http_request" | "response_body";
  constructor(stage: PinnedHttpsTransportError["stage"]) {
    super("pinned HTTPS transport failed: " + stage);
    this.stage = stage;
  }
}

export class NodePinnedHttpsTransport implements GuardedHttpTransport {
  async resolve(hostname: string): Promise<readonly string[]> {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    return addresses.map(({ address }) => address);
  }

  async request(url: URL, options: GuardedHttpRequestOptions): Promise<GuardedHttpResponse> {
    return new Promise((resolve, reject) => {
      const agent = new Agent({ keepAlive: false, maxSockets: 1 });
      const originalHostname = url.hostname;
      const pinnedAddress = options.pinnedAddress;
      const family = ipaddr.parse(pinnedAddress).kind() === "ipv4" ? 4 : 6;
      let connectionCallbackCalled = false;
      let secureConnectionEstablished = false;

      agent.createConnection = ((_, callback) => {
        if (options.signal.aborted) {
          connectionCallbackCalled = true;
          callback?.(new PinnedHttpsTransportError("tls_connect"));
          return undefined;
        }
        const socket = tlsConnect({
          host: pinnedAddress,
          port: 443,
          servername: originalHostname,
          rejectUnauthorized: true,
          checkServerIdentity: (_hostname, certificate) =>
            checkServerIdentity(originalHostname, certificate),
          family,
        });
        const failConnection = (error: Error) => {
          if (!connectionCallbackCalled) {
            connectionCallbackCalled = true;
            callback?.(error);
          }
          if (!socket.destroyed) socket.destroy(error);
        };
        const onAbort = () => failConnection(new PinnedHttpsTransportError("tls_connect"));
        options.signal.addEventListener("abort", onAbort, { once: true });
        socket.once("close", () => options.signal.removeEventListener("abort", onAbort));
        socket.once("secureConnect", () => {
          if (!socket.authorized) {
            failConnection(new PinnedHttpsTransportError("tls_verification"));
            return;
          }
          if (!sameAddress(socket.remoteAddress ?? "", pinnedAddress)) {
            failConnection(new PinnedHttpsTransportError("peer_verification"));
            return;
          }
          if (connectionCallbackCalled) return;
          connectionCallbackCalled = true;
          secureConnectionEstablished = true;
          callback?.(null, socket);
        });
        socket.once("error", () => failConnection(new PinnedHttpsTransportError("tls_connect")));
        return undefined;
      }) as typeof agent.createConnection;

      const request = httpsRequest(url, {
        method: "GET",
        agent,
        signal: options.signal,
        headers: {
          Accept: "text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.8",
          "Accept-Encoding": "identity",
          "User-Agent": "Scribe-Phase1-Feasibility/1.0",
        },
        maxHeaderSize: 16 * 1024,
      }, (response) => {
        // Snapshot the authenticated peer before body completion can detach/close the socket.
        const socket = response.socket;
        const remoteAddress = socket?.remoteAddress ?? "";
        const tlsAuthorized = !!socket && "authorized" in socket && Boolean(socket.authorized);
        if (!tlsAuthorized || !sameAddress(remoteAddress, pinnedAddress)) {
          response.destroy();
          agent.destroy();
          reject(new PinnedHttpsTransportError(tlsAuthorized ? "peer_verification" : "tls_verification"));
          return;
        }
        void readResponse(response, options.maxBytes).then(
          (body) => {
            resolve({
              status: response.statusCode ?? 0,
              headers: headersToRecord(response),
              body,
              remoteAddress,
              tlsAuthorized,
            });
          },
          () => reject(new PinnedHttpsTransportError("response_body")),
        ).finally(() => agent.destroy());
      });
      request.once("error", (error) => {
        agent.destroy();
        reject(error instanceof PinnedHttpsTransportError ? error :
          new PinnedHttpsTransportError(secureConnectionEstablished ? "http_request" : "tls_connect"));
      });
      request.end();
    });
  }
}

async function readResponse(response: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = response.headers["content-length"];
  if (declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxBytes) {
    response.destroy();
    throw new Error("provider response exceeded byte limit");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    size += bytes.byteLength;
    if (size > maxBytes) {
      response.destroy();
      throw new Error("provider response exceeded byte limit");
    }
    chunks.push(bytes);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function headersToRecord(response: IncomingMessage): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers)) {
    if (typeof value === "string") result[key] = value;
    else if (Array.isArray(value)) result[key] = value.join(", ");
  }
  return result;
}

function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("operation aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("operation aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
