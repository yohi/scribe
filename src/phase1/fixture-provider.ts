import type { CrawlJob, CrawlPage, CrawlProvider, CrawlRequest } from "./crawl.ts";
import type { CrawlRecord } from "./crawl.ts";

export class FixtureProvider implements CrawlProvider {
  readonly name = "fixture";
  readonly submitted: CrawlRequest[] = [];
  private nextPage = 0;
  private readonly pages: CrawlPage[];
  private readonly terminal: CrawlJob;

  constructor(
    pages: CrawlPage[],
    terminal: CrawlJob = { status: "completed" },
  ) {
    this.pages = pages;
    const fixtureTotal = pages.reduce((total, page) => total + page.records.length, 0);
    this.terminal = {
      ...terminal,
      total: terminal.total ?? fixtureTotal,
      finished: terminal.finished ?? fixtureTotal,
    };
  }

  async submit(request: CrawlRequest): Promise<string> {
    this.submitted.push(request);
    return "fixture-job-1";
  }

  async poll(): Promise<CrawlJob> {
    return this.terminal;
  }

  async page(): Promise<CrawlPage> {
    const page = this.pages[this.nextPage];
    if (!page) throw new Error("fixture pagination exhausted unexpectedly");
    this.nextPage += 1;
    return page;
  }

  static fromRecords(records: CrawlRecord[]): FixtureProvider {
    return new FixtureProvider([{ records }]);
  }
}
