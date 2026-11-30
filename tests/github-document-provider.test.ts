import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createGitHubDocumentProvider,
  GITHUB_DOCUMENT_PATHS,
  GITHUB_DOCUMENT_SOURCE_IDENTITY,
  GITHUB_LICENSE_PATH,
  GITHUB_RAW_HOST,
  isAllowedGitHubDocumentUrl,
  type GitHubDocumentTransport,
} from "../src/phase1/github-document-provider.ts";

const commit = "1564bd56ea7e733e98f5a017aa9eb63d92e9f472";
const licenseBytes = readFileSync(new URL("./fixtures/opencode-LICENSE", import.meta.url));
const licenseText = new TextDecoder("utf-8", { fatal: true }).decode(licenseBytes);

function sourceUrl(path: string): string {
  return `https://${GITHUB_RAW_HOST}/anomalyco/opencode/${commit}/${path}`;
}

function makeProvider(options: {
  contents?: Map<string, string>;
  statuses?: Map<string, number>;
  contentTypes?: Map<string, string>;
  reserve?: () => Promise<unknown>;
  resolved?: readonly string[];
} = {}) {
  const requests: string[] = [];
  const reservations: string[] = [];
  const contents = options.contents ?? new Map([
    [GITHUB_LICENSE_PATH, licenseText],
    ...GITHUB_DOCUMENT_PATHS.map((path) => [path, `# ${path}\n\n<Notice>MDX remains inert</Notice>\n`] as const),
  ]);
  const transport: GitHubDocumentTransport = {
    async resolve(hostname) {
      assert.equal(hostname, GITHUB_RAW_HOST);
      return options.resolved ?? ["93.184.216.34"];
    },
    async request(url) {
      requests.push(url.href);
      const path = url.pathname.split(`/${commit}/`)[1] ?? "";
      const content = contents.get(path) ?? "";
      return {
        status: options.statuses?.get(path) ?? 200,
        headers: { "content-type": options.contentTypes?.get(path) ?? "text/plain; charset=utf-8" },
        body: new TextEncoder().encode(content),
        remoteAddress: "93.184.216.34",
        tlsAuthorized: true,
      };
    },
  };
  return {
    requests,
    reservations,
    provider: createGitHubDocumentProvider({
      transport,
      reserveHttpsRequest: async () => {
        reservations.push("reserved");
        await options.reserve?.();
      },
    }),
  };
}

test("GitHub provider exposes only the fixed repository commit paths and source identity", () => {
  assert.equal(GITHUB_DOCUMENT_SOURCE_IDENTITY.includes("github-document"), true);
  assert.equal(GITHUB_DOCUMENT_SOURCE_IDENTITY.includes("anomalyco/opencode"), true);
  assert.equal(GITHUB_DOCUMENT_SOURCE_IDENTITY.includes(commit), true);
  assert.deepEqual(GITHUB_DOCUMENT_PATHS, [
    "services/site/src/docs/content/index.mdx",
    "services/site/src/docs/content/agents.mdx",
    "services/site/src/docs/content/commands.mdx",
    "services/site/src/docs/content/config.mdx",
    "services/site/src/docs/content/mcp-servers.mdx",
  ]);
  const allowed = [GITHUB_LICENSE_PATH, ...GITHUB_DOCUMENT_PATHS].map(sourceUrl);
  for (const url of allowed) assert.equal(isAllowedGitHubDocumentUrl(url), true);
  for (const url of [
    `https://github.com/anomalyco/opencode/blob/${commit}/LICENSE`,
    `https://${GITHUB_RAW_HOST}/anomalyco/opencode/dev/LICENSE`,
    sourceUrl("services/site/src/docs/content/../LICENSE"),
    sourceUrl("services/site/src/docs/content/index.mdx?raw=1"),
    sourceUrl("services/site/src/docs/content/extra.mdx"),
    sourceUrl("services/site/src/docs/content/%2e%2e/LICENSE"),
  ]) {
    assert.equal(isAllowedGitHubDocumentUrl(url), false, url);
  }
});

test("provider obtains and validates the fixed MIT license before requesting documents", async () => {
  const { provider, requests, reservations } = makeProvider();
  const result = await provider.acquire();

  assert.equal(requests.length, 6);
  assert.equal(requests[0], sourceUrl(GITHUB_LICENSE_PATH));
  assert.deepEqual(requests.slice(1), GITHUB_DOCUMENT_PATHS.map(sourceUrl));
  assert.equal(reservations.length, 6);
  assert.equal(result.license.content, licenseText);
  assert.equal(result.license.sourceBytes.byteLength, 1065);
  assert.equal(result.license.sha256, createHash("sha256").update(licenseText).digest("hex"));
  assert.equal(result.license.sha256, "625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b");
  assert.equal(result.license.gitBlobSha1, "6439474beed8e0271df9862eff97ffd70ec2464c");
  assert.deepEqual(Buffer.from(result.license.sourceBytes), licenseBytes);
  assert.equal(result.documents.length, 5);
  assert.equal(result.requestCount, 6);
});

test("provider rejects an altered but otherwise valid MIT license before requesting documents", async () => {
  const alteredLicense = licenseText.replace("Copyright (c) 2025 opencode", "Copyright (c) 2025 opencode altered");
  const contents = new Map([
    [GITHUB_LICENSE_PATH, alteredLicense],
    ...GITHUB_DOCUMENT_PATHS.map((path) => [path, `# ${path}\n`] as const),
  ]);
  const { provider, requests } = makeProvider({ contents });
  await assert.rejects(provider.acquire(), /license|approved|sha-?256/i);
  assert.deepEqual(requests, [sourceUrl(GITHUB_LICENSE_PATH)]);
});

test("provider inspects unterminated frontmatter without quadratic backtracking", async () => {
  const longFrontmatter = `---\n${"\n".repeat(200_000)}x`;
  const contents = new Map([
    [GITHUB_LICENSE_PATH, licenseText],
    [GITHUB_DOCUMENT_PATHS[0]!, longFrontmatter],
    ...GITHUB_DOCUMENT_PATHS.slice(1).map((path) => [path, `# ${path}\n`] as const),
  ]);
  const { provider } = makeProvider({ contents });
  const startedAt = performance.now();
  const result = await provider.acquire();
  assert.equal(result.documents.length, GITHUB_DOCUMENT_PATHS.length);
  assert.ok(performance.now() - startedAt < 1_000, "bounded document inspection took over one second");
});

test("missing or non-MIT license stops before any document request", async () => {
  for (const invalidLicense of ["", "Apache License\nCopyright (c) 2025 opencode\n"]) {
    const contents = new Map([[GITHUB_LICENSE_PATH, invalidLicense]]);
    const { provider, requests } = makeProvider({ contents });
    await assert.rejects(provider.acquire(), /license/i);
    assert.deepEqual(requests, [sourceUrl(GITHUB_LICENSE_PATH)]);
  }
});

test("provider rejects empty or whitespace-only documents before requesting later files", async () => {
  for (const emptyDocument of ["", " \n\t\r\n "]) {
    const contents = new Map([
      [GITHUB_LICENSE_PATH, licenseText],
      [GITHUB_DOCUMENT_PATHS[0]!, emptyDocument],
      ...GITHUB_DOCUMENT_PATHS.slice(1).map((path) => [path, `# ${path}\n`] as const),
    ]);
    const { provider, requests } = makeProvider({ contents });
    await assert.rejects(provider.acquire(), /empty|blank|content/i);
    assert.deepEqual(requests, [sourceUrl(GITHUB_LICENSE_PATH), sourceUrl(GITHUB_DOCUMENT_PATHS[0]!)]);
  }
});

test("explicit per-document conflicting license or third-party rights notice stops acquisition", async () => {
  const contents = new Map([
    [GITHUB_LICENSE_PATH, licenseText],
    [GITHUB_DOCUMENT_PATHS[0]!, "---\nlicense: Apache-2.0\n---\n# Conflicting notice\n"],
  ]);
  const { provider, requests } = makeProvider({ contents });
  await assert.rejects(provider.acquire(), /rights|license/i);
  assert.deepEqual(requests, [sourceUrl(GITHUB_LICENSE_PATH), sourceUrl(GITHUB_DOCUMENT_PATHS[0]!)]);
});

test("provider rejects redirects, partial or forbidden responses, and unexpected content types without retry", async () => {
  for (const [status, contentType] of [
    [302, "text/plain"],
    [403, "text/plain"],
    [429, "text/plain"],
    [206, "text/plain"],
    [200, "text/html"],
  ] as const) {
    const statuses = new Map([[GITHUB_LICENSE_PATH, status]]);
    const contentTypes = new Map([[GITHUB_LICENSE_PATH, contentType]]);
    const { provider, requests } = makeProvider({ statuses, contentTypes });
    await assert.rejects(provider.acquire());
    assert.deepEqual(requests, [sourceUrl(GITHUB_LICENSE_PATH)]);
  }
});

test("persistent HTTPS reservation occurs before DNS or request and exhaustion prevents network", async () => {
  const order: string[] = [];
  const transport: GitHubDocumentTransport = {
    async resolve() {
      order.push("dns");
      return ["93.184.216.34"];
    },
    async request() {
      order.push("request");
      return {
        status: 200,
        headers: { "content-type": "text/plain" },
        body: new TextEncoder().encode(licenseText),
        remoteAddress: "93.184.216.34",
        tlsAuthorized: true,
      };
    },
  };
  const denied = createGitHubDocumentProvider({
    transport,
    reserveHttpsRequest: async () => {
      order.push("reserve");
      throw new Error("budget exhausted");
    },
  });
  await assert.rejects(denied.acquire(), /budget/i);
  assert.deepEqual(order, ["reserve"]);
});

test("request deadline also bounds a stalled GitHub DNS lookup", async () => {
  let requestCalled = false;
  const provider = createGitHubDocumentProvider({
    transport: {
      async resolve() {
        return new Promise<readonly string[]>(() => {});
      },
      async request() {
        requestCalled = true;
        throw new Error("must not request after DNS deadline");
      },
    },
    reserveHttpsRequest: async () => {},
    requestDeadlineMs: 20,
  });
  const outcome = await Promise.race([
    provider.acquire().then(() => "resolved", () => "rejected"),
    new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 150)),
  ]);
  assert.equal(outcome, "rejected");
  assert.equal(requestCalled, false);
});

test("MDX is handled as inert text and unsupported syntax is retained with a warning", async () => {
  const mdx = `---
title: Inert example
---
import Widget from "./widget"

# Safe heading

<Widget execute="never">Keep this source visible.</Widget>
`;
  const { provider } = makeProvider({
    contents: new Map([
      [GITHUB_LICENSE_PATH, licenseText],
      ...GITHUB_DOCUMENT_PATHS.map((path) => [path, mdx] as const),
    ]),
  });
  const result = await provider.acquire();

  assert.equal(result.documents[0]?.markdown.includes('import Widget from "./widget"'), true);
  assert.equal(result.documents[0]?.markdown.includes('<Widget execute="never">'), true);
  assert.equal(result.documents[0]?.markdown.includes("# Safe heading"), true);
  assert.ok(result.warnings.some((warning) => /MDX.*retained.*inert/i.test(warning)));
  assert.equal(result.documents[0]?.convertedSha256, result.documents[0]?.originalSha256);
});

function makeParameterizedProvider(source: {
  owner?: string;
  repository?: string;
  ref?: string;
  paths?: string[];
  maxDocuments?: number;
  license?: string;
  documentContent?: Map<string, string>;
} = {}) {
  const requests: string[] = [];
  const reservations: string[] = [];
  const resolvedCommit = "0123456789abcdef0123456789abcdef01234567";
  const transport: GitHubDocumentTransport = {
    async resolve(hostname) {
      assert.ok(hostname === "api.github.com" || hostname === GITHUB_RAW_HOST);
      return ["93.184.216.34"];
    },
    async request(url) {
      requests.push(url.href);
      const body = url.hostname === "api.github.com"
        ? JSON.stringify({ sha: resolvedCommit })
        : url.pathname.endsWith("/LICENSE")
          ? source.license ?? "MIT License\nCopyright 2026 Example\n"
          : source.documentContent?.get(decodeURIComponent(url.pathname.split(`/${resolvedCommit}/`)[1] ?? "")) ??
            `# ${url.pathname}\n\n<Widget>inert</Widget>\n`;
      return {
        status: 200,
        headers: {
          "content-type": url.hostname === "api.github.com" ? "application/json" : "text/plain; charset=utf-8",
        },
        body: new TextEncoder().encode(body),
        remoteAddress: "93.184.216.34",
        tlsAuthorized: true,
      };
    },
  };
  return {
    requests,
    reservations,
    resolvedCommit,
    provider: createGitHubDocumentProvider({
      transport,
      reserveHttpsRequest: async () => { reservations.push("reserved"); },
      source: {
        owner: source.owner ?? "example",
        repository: source.repository ?? "docs",
        ref: source.ref ?? "main",
        paths: source.paths ?? ["docs/index.md"],
        maxDocuments: source.maxDocuments ?? 5,
      },
    }),
  };
}

test("provider resolves only bounded GitHub refs", async () => {
  const { provider, requests, reservations, resolvedCommit } = makeParameterizedProvider({
    ref: "release/v2",
    paths: ["docs/index.md", "docs/guide.md"],
    maxDocuments: 2,
  });
  const result = await provider.acquire();

  assert.equal(requests[0], "https://api.github.com/repos/example/docs/commits/release%2Fv2");
  assert.equal(result.commit, resolvedCommit);
  assert.equal(result.documents.length, 2);
  assert.equal(result.coverage, "complete");
  assert.equal(reservations.length, 4);
});

test("provider pins fetched files to resolved commit", async () => {
  const { provider, requests, resolvedCommit } = makeParameterizedProvider();
  const result = await provider.acquire();

  assert.equal(
    requests[1],
    `https://${GITHUB_RAW_HOST}/example/docs/${resolvedCommit}/LICENSE`,
  );
  assert.equal(
    requests[2],
    `https://${GITHUB_RAW_HOST}/example/docs/${resolvedCommit}/docs/index.md`,
  );
  assert.match(result.sourceIdentity, new RegExp(`${resolvedCommit}.*docs/index\\.md`));
});

test("provider rejects unsafe path and ref before reservation", async () => {
  for (const input of [
    { ref: "../main" },
    { paths: ["docs/../private.md"] },
    { paths: ["/etc/passwd"] },
    { owner: "example/other" },
  ]) {
    const { provider, requests, reservations } = makeParameterizedProvider(input);
    await assert.rejects(provider.acquire());
    assert.deepEqual(requests, []);
    assert.deepEqual(reservations, []);
  }
});

test("provider requires an identified license before documents", async () => {
  const { provider } = makeParameterizedProvider();
  const result = await provider.acquire();

  assert.equal(result.license.path, "LICENSE");
  assert.match(result.license.sha256, /^[a-f0-9]{64}$/);
  assert.match(result.license.gitBlobSha1, /^[a-f0-9]{40}$/);
  assert.ok(result.license.content.includes("MIT License"));
});

test("parameterized provider rejects unknown license before requesting documents", async () => {
  const { provider, requests } = makeParameterizedProvider({ license: "Custom terms, all rights reserved." });

  await assert.rejects(provider.acquire(), /license|rights/i);

  assert.equal(requests.length, 2, "only commit resolution and LICENSE may be requested");
});

test("parameterized provider accepts one supported SPDX identifier", async () => {
  const { provider } = makeParameterizedProvider({
    license: "MIT License\nSPDX-License-Identifier: MIT\n",
  });

  const result = await provider.acquire();

  assert.ok(result.license.content.includes("SPDX-License-Identifier: MIT"));
  assert.equal(result.documents.length, 1);
});

test("parameterized provider preserves support for another single SPDX identifier", async () => {
  const { provider } = makeParameterizedProvider({
    license: "Apache License\nVersion 2.0\nSPDX-License-Identifier: Apache-2.0\n",
  });

  const result = await provider.acquire();

  assert.ok(result.license.content.includes("SPDX-License-Identifier: Apache-2.0"));
  assert.equal(result.documents.length, 1);
});

test("parameterized provider rejects unsupported SPDX expressions and identifiers before document requests", async () => {
  for (const declaration of [
    "MIT AND GPL-3.0-only",
    "MIT OR GPL-3.0-only",
    "MIT WITH Classpath-exception-2.0",
    "MIT\nSPDX-License-Identifier: GPL-3.0-only",
    "made-up-license",
  ]) {
    const { provider, requests } = makeParameterizedProvider({
      license: `SPDX-License-Identifier: ${declaration}\n`,
    });

    await assert.rejects(provider.acquire(), /license|rights/i, declaration);

    assert.equal(requests.length, 2, `must reject ${declaration} before document requests`);
  }
});

test("parameterized provider permits repeated identical SPDX declarations", async () => {
  const { provider } = makeParameterizedProvider({
    license: "MIT License\nSPDX-License-Identifier: MIT\nSPDX-License-Identifier: MIT\n",
  });

  const result = await provider.acquire();

  assert.equal(result.documents.length, 1);
});

test("parameterized provider stops on document-level conflicting license or third-party notice", async () => {
  const { provider, requests } = makeParameterizedProvider({
    paths: ["docs/first.md", "docs/second.md"],
    maxDocuments: 2,
    documentContent: new Map([
      ["docs/first.md", "# First\nSPDX-License-Identifier: Apache-2.0\n"],
      ["docs/second.md", "# Must not be requested\n"],
    ]),
  });

  await assert.rejects(provider.acquire(), /conflicting|third-party/i);

  assert.equal(requests.length, 3, "provider must stop after the first conflicting document");
  assert.ok(requests.at(-1)?.endsWith("/docs/first.md"));
});

test("parameterized provider stops before documents when LICENSE declarations conflict", async () => {
  const { provider, requests } = makeParameterizedProvider({
    license: "MIT License\nSPDX-License-Identifier: MIT\nSPDX-License-Identifier: GPL-3.0-only\n",
  });

  await assert.rejects(provider.acquire(), /license|rights/i);

  assert.equal(requests.length, 2, "only commit resolution and LICENSE may be requested");
});

test("parameterized provider rejects conflicting frontmatter and SPDX before requesting later documents", async () => {
  const { provider, requests } = makeParameterizedProvider({
    paths: ["docs/first.md", "docs/second.md"],
    maxDocuments: 2,
    documentContent: new Map([
      ["docs/first.md", "---\nlicense: MIT\n---\nSPDX-License-Identifier: Apache-2.0\n# First\n"],
      ["docs/second.md", "# Must not be requested\n"],
    ]),
  });

  await assert.rejects(provider.acquire(), /conflicting|third-party/i);

  assert.equal(requests.length, 3);
  assert.ok(requests.at(-1)?.endsWith("/docs/first.md"));
});

test("parameterized provider checks every frontmatter license declaration", async () => {
  const { provider, requests } = makeParameterizedProvider({
    paths: ["docs/first.md", "docs/second.md"],
    maxDocuments: 2,
    documentContent: new Map([
      ["docs/first.md", "---\nlicense: MIT\nspdx-license-identifier: GPL-3.0-only\n---\n# First\n"],
      ["docs/second.md", "# Must not be requested\n"],
    ]),
  });

  await assert.rejects(provider.acquire(), /conflicting|third-party/i);

  assert.equal(requests.length, 3);
  assert.ok(requests.at(-1)?.endsWith("/docs/first.md"));
});

test("parameterized provider rejects multiple conflicting document SPDX declarations before later documents", async () => {
  const { provider, requests } = makeParameterizedProvider({
    paths: ["docs/first.md", "docs/second.md"],
    maxDocuments: 2,
    documentContent: new Map([
      [
        "docs/first.md",
        "# First\nSPDX-License-Identifier: MIT\n" +
          "Ordinary text that pushes a later declaration beyond a short header scan.\n".repeat(40) +
          "SPDX-License-Identifier: GPL-3.0-only\n",
      ],
      ["docs/second.md", "# Must not be requested\n"],
    ]),
  });

  await assert.rejects(provider.acquire(), /conflicting|third-party/i);

  assert.equal(requests.length, 3);
  assert.ok(requests.at(-1)?.endsWith("/docs/first.md"));
});

test("parameterized provider rejects explicit third-party content notice before later documents", async () => {
  const { provider, requests } = makeParameterizedProvider({
    paths: ["docs/first.md", "docs/second.md"],
    maxDocuments: 2,
    documentContent: new Map([
      ["docs/first.md", "# First\n\nThis page contains third-party material.\n"],
      ["docs/second.md", "# Must not be requested\n"],
    ]),
  });

  await assert.rejects(provider.acquire(), /third-party rights notice/i);

  assert.equal(requests.length, 3);
  assert.ok(requests.at(-1)?.endsWith("/docs/first.md"));
});

test("parameterized provider checks third-party copyright notices throughout each document", async () => {
  const content = `# First\n${"Ordinary documentation line.\n".repeat(35)}Copyright 2020 Another Corporation.\n`;
  const { provider, requests } = makeParameterizedProvider({
    paths: ["docs/first.md", "docs/second.md"],
    maxDocuments: 2,
    documentContent: new Map([["docs/first.md", content]]),
  });

  await assert.rejects(provider.acquire(), /third-party rights notice/i);

  assert.equal(requests.length, 3);
  assert.ok(requests.at(-1)?.endsWith("/docs/first.md"));
});

test("parameterized provider treats MDX as inert text", async () => {
  const { provider } = makeParameterizedProvider();
  const result = await provider.acquire();

  assert.ok(result.documents[0]?.markdown.includes("<Widget>inert</Widget>"));
  assert.ok(result.warnings.some((warning) => /MDX.*inert/i.test(warning)));
});
