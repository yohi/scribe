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
  if (utf8ByteLength(content) > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new Error("link-discovery input exceeded provider response byte limit");
  }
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
    transformMarkdownLinks(content, (destination, isImage) => {
      if (!isImage) add(destination);
    });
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
  return transformMarkdownLinks(markdown, () => {});
}

function transformMarkdownLinks(
  markdown: string,
  onLink: (destination: string, isImage: boolean) => void,
): string {
  const output: string[] = [];
  let outputOffset = 0;
  let openBracket = -1;
  let isImage = false;

  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] === "[" && (index === 0 || markdown[index - 1] !== "\\")) {
      openBracket = index;
      isImage = index > 0 && markdown[index - 1] === "!" &&
        (index < 2 || markdown[index - 2] !== "\\");
      continue;
    }
    if (markdown[index] !== "]" || openBracket < 0 || markdown[index + 1] !== "(") continue;

    const closeParen = markdown.indexOf(")", index + 2);
    if (closeParen < 0) break;
    const rawDestination = markdown.slice(index + 2, closeParen).trim();
    const angleEnd = rawDestination.indexOf(">");
    const destination = rawDestination.startsWith("<")
      ? rawDestination.slice(1, angleEnd < 0 ? rawDestination.length : angleEnd)
      : rawDestination.split(/\s/, 1)[0] ?? "";
    const label = markdown.slice(openBracket + 1, index);
    const prefixStart = isImage ? openBracket - 1 : openBracket;
    output.push(markdown.slice(outputOffset, prefixStart));
    onLink(destination, isImage);
    if (/^(?:javascript|data|vbscript|file):/i.test(destination)) {
      output.push(label);
    } else {
      output.push(markdown.slice(prefixStart, closeParen + 1));
    }
    outputOffset = closeParen + 1;
    index = closeParen;
    openBracket = -1;
    isImage = false;
  }
  output.push(markdown.slice(outputOffset));
  return output.join("");
}
