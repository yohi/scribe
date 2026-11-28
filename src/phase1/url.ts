export function validateScopedUrl(rootValue: string, candidateValue: string): boolean {
  try {
    const root = new URL(rootValue);
    const raw = candidateValue.trim();
    if (!raw || raw !== candidateValue || /[\\\u0000-\u001f]/.test(raw)) return false;
    if (/%2f|%5c/i.test(raw)) return false;

    const candidate = new URL(raw);
    if (root.hostname !== "opencode.ai" || root.pathname !== "/docs/" || root.search || root.hash) return false;
    if (root.protocol !== "https:" || candidate.protocol !== "https:") return false;
    if (root.username || root.password || candidate.username || candidate.password) return false;
    if (root.port && root.port !== "443") return false;
    if (candidate.port && candidate.port !== "443") return false;
    if (root.origin !== candidate.origin) return false;
    if (isIpLiteral(candidate.hostname) || isInternalHost(candidate.hostname)) return false;

    const scopePath = root.pathname.endsWith("/") ? root.pathname : `${root.pathname}/`;
    const candidatePath = candidate.pathname;
    return candidatePath === scopePath.slice(0, -1) || candidatePath.startsWith(scopePath);
  } catch {
    return false;
  }
}

export function canonicalPageUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  return url.href;
}

export function normalizeMarkdown(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n");
}

function isIpLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function isInternalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || !host.includes(".");
}
