import { NodeHtmlMarkdown } from "node-html-markdown";
import { parse } from "parse5";
import { MAX_MARKDOWN_PAGE_BYTES, MAX_PROVIDER_RESPONSE_BYTES, utf8ByteLength } from "./limits.ts";
import { normalizeMarkdown, validateScopedUrl } from "./url.ts";

const converter = new NodeHtmlMarkdown({
  codeBlockStyle: "fenced",
  bulletMarker: "-",
  ignore: [
    "script",
    "style",
    "noscript",
    "nav",
    "footer",
    "header",
    "aside",
    "form",
    "button",
    "iframe",
    "object",
    "embed",
    "svg",
  ],
});

export function convertHtmlToMarkdown(html: string): string {
  if (typeof html !== "string") throw new Error("HTML input must be a string");
  if (utf8ByteLength(html) > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new Error("HTML input exceeded provider response byte limit");
  }
  const converted = converter.translate(html);
  const markdown = normalizeMarkdown(removeUnsafeMarkdownLinks(converted)).trim() + "\n";
  if (utf8ByteLength(markdown) > MAX_MARKDOWN_PAGE_BYTES) {
    throw new Error("converted Markdown page exceeded byte limit");
  }
  return markdown;
}

export function extractPageLinks(
  content: string,
  rootUrl: string,
  baseUrl = rootUrl,
  contentType = "text/html",
): string[] {
  const links = new Set<string>();
  const add = (raw: string) => {
    const candidate = raw.trim();
    if (!candidate || candidate.startsWith("#")) return;
    try {
      const url = new URL(candidate, baseUrl);
      url.hash = "";
      if (validateScopedUrl(rootUrl, url.href)) links.add(url.href);
    } catch {
      // Malformed links are untrusted input and are simply not discovered.
    }
  };

  if (/text\/markdown|text\/plain/i.test(contentType)) {
    // Link discovery from Markdown supports the common inline-link form. It is
    // discovery only; unsupported/reference-style links do not become requests.
    for (const match of content.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^)]*["'])?\s*\)/g)) {
      add(match[1]);
    }
    return [...links];
  }

  const document = parse(content);
  const visit = (node: { nodeName?: string; attrs?: Array<{ name: string; value: string }>; childNodes?: unknown[] }) => {
    if (node.nodeName === "a") {
      const href = node.attrs?.find((attribute) => attribute.name === "href")?.value;
      if (href) add(href);
    }
    for (const child of node.childNodes ?? []) {
      if (typeof child === "object" && child !== null) {
        visit(child as typeof node);
      }
    }
  };
  visit(document);
  return [...links];
}

export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("fetched document is not valid UTF-8");
  }
}

export function isNativeMarkdown(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "text/markdown" || mediaType === "text/plain";
}

export function sanitizeFetchedMarkdown(markdown: string): string {
  return normalizeMarkdown(removeUnsafeMarkdownLinks(markdown));
}

function removeUnsafeMarkdownLinks(markdown: string): string {
  return markdown.replace(/(!?)\[([^\]]*)\]\(([^)]*)\)/g, (_whole, image: string, label: string, destination: string) => {
    const target = destination.trim().replace(/^<|>$/g, "");
    if (/^(?:javascript|data|vbscript|file):/i.test(target)) return label;
    return `${image}[${label}](${destination})`;
  });
}
