import { NodeHtmlMarkdown } from "node-html-markdown";
import { parse, parseFragment } from "parse5";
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
const MAX_MARKDOWN_LINK_NESTING = 256;

interface MarkdownLinkNode {
  tokenStart: number;
  bracketStart: number;
  closeBracket: number;
  end: number;
  destination: string;
  isImage: boolean;
  children: MarkdownLinkNode[];
}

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
  const bracketStack: Array<{ start: number; isImage: boolean }> = [];
  const links: MarkdownLinkNode[] = [];
  let precedingBackslashes = 0;
  for (let index = 0; index < markdown.length; index += 1) {
    const char = markdown[index];
    const escaped = precedingBackslashes % 2 === 1;
    if (!escaped && char === "[") {
      const isImage = index > 0 && markdown[index - 1] === "!" &&
        (index < 2 || markdown[index - 2] !== "\\");
      bracketStack.push({ start: index, isImage });
      if (bracketStack.length > MAX_MARKDOWN_LINK_NESTING) {
        throw new Error("Markdown link nesting exceeded safety limit");
      }
    } else if (!escaped && char === "]" && bracketStack.length > 0) {
      const opening = bracketStack.pop()!;
      if (markdown[index + 1] === "(") {
        const parsed = parseInlineLinkDestination(markdown, index + 1);
        const containsLineBreak = /[\r\n]/.test(markdown.slice(index + 2, parsed.end - 1));
        if (parsed.destination !== null && !containsLineBreak) {
          const tokenStart = opening.isImage ? opening.start - 1 : opening.start;
          const link: MarkdownLinkNode = {
            tokenStart,
            bracketStart: opening.start,
            closeBracket: index,
            end: parsed.end,
            destination: parsed.destination,
            isImage: opening.isImage,
            children: [],
          };
          links.push(link);
          onLink(parsed.destination, opening.isImage);
          index = parsed.end - 1;
          precedingBackslashes = 0;
          continue;
        }
        // A malformed outer link must not hide a valid link in its destination or title.
        // The for-loop increment then resumes immediately after the opening parenthesis.
        index += 1;
        precedingBackslashes = 0;
        continue;
      }
    }

    precedingBackslashes = char === "\\" ? precedingBackslashes + 1 : 0;
  }

  links.sort((left, right) => left.tokenStart - right.tokenStart || right.end - left.end);
  const roots: MarkdownLinkNode[] = [];
  const parents: MarkdownLinkNode[] = [];
  for (const link of links) {
    while (parents.length > 0) {
      const parent = parents[parents.length - 1]!;
      if (link.bracketStart > parent.bracketStart && link.end <= parent.closeBracket) break;
      parents.pop();
    }
    if (parents.length > 0) parents[parents.length - 1]!.children.push(link);
    else roots.push(link);
    parents.push(link);
  }

  const renderRange = (start: number, end: number, nodes: MarkdownLinkNode[]): string => {
    const output: string[] = [];
    let cursor = start;
    for (const link of nodes) {
      if (link.tokenStart < cursor || link.end > end) continue;
      output.push(markdown.slice(cursor, link.tokenStart));
      const label = renderRange(link.bracketStart + 1, link.closeBracket, link.children);
      if (hasUnsafeLinkScheme(link.destination)) {
        output.push(label);
      } else {
        output.push(`${link.isImage ? "!" : ""}[${label}]${markdown.slice(link.closeBracket + 1, link.end)}`);
      }
      cursor = link.end;
    }
    output.push(markdown.slice(cursor, end));
    return output.join("");
  };

  return renderRange(0, markdown.length, roots);
}

function parseInlineLinkDestination(
  markdown: string,
  openParen: number,
): { destination: string | null; end: number } {
  let index = openParen + 1;
  while (isMarkdownWhitespace(markdown[index])) index += 1;
  if (index >= markdown.length) return { destination: null, end: index };

  let destination: string;
  if (markdown[index] === "<") {
    const start = ++index;
    while (index < markdown.length && markdown[index] !== ">") {
      if (markdown[index] === "[" || markdown[index] === "]") {
        return { destination: null, end: index };
      }
      if (markdown[index] === "\\" && index + 1 < markdown.length) index += 1;
      index += 1;
    }
    if (index >= markdown.length) return { destination: null, end: index };
    destination = markdown.slice(start, index).trim();
    index += 1;
  } else {
    const start = index;
    let parentheses = 0;
    while (index < markdown.length) {
      const char = markdown[index]!;
      if (char === "[" || char === "]") {
        return { destination: null, end: index };
      }
      if (char === "\\" && index + 1 < markdown.length) {
        index += 2;
        continue;
      }
      if (isMarkdownWhitespace(char)) break;
      if (char === "(") {
        parentheses += 1;
        if (parentheses > MAX_MARKDOWN_LINK_NESTING) {
          return { destination: null, end: index };
        }
      } else if (char === ")") {
        if (parentheses === 0) {
          return {
            destination: markdown.slice(start, index).trim(),
            end: index + 1,
          };
        }
        parentheses -= 1;
      }
      index += 1;
    }
    destination = markdown.slice(start, index).trim();
  }

  while (isMarkdownWhitespace(markdown[index])) index += 1;
  if (markdown[index] === ")") {
    return { destination, end: index + 1 };
  }
  if (index >= markdown.length) return { destination: null, end: index };

  const titleStart = markdown[index];
  if (titleStart === "\"" || titleStart === "'") {
    index += 1;
    while (index < markdown.length && markdown[index] !== titleStart) {
      if (markdown[index] === "\\" && index + 1 < markdown.length) index += 1;
      index += 1;
    }
    if (index >= markdown.length) return { destination: null, end: index };
    index += 1;
  } else if (titleStart === "(") {
    let depth = 1;
    index += 1;
    while (index < markdown.length && depth > 0) {
      if (markdown[index] === "\\" && index + 1 < markdown.length) {
        index += 2;
        continue;
      }
      if (markdown[index] === "(") depth += 1;
      else if (markdown[index] === ")") depth -= 1;
      index += 1;
    }
    if (depth !== 0) return { destination: null, end: index };
  } else {
    return { destination: null, end: index };
  }

  while (isMarkdownWhitespace(markdown[index])) index += 1;
  if (markdown[index] === ")") {
    return { destination, end: index + 1 };
  }
  return { destination: null, end: index };
}

function isMarkdownWhitespace(value: string | undefined): boolean {
  return value !== undefined && /[\t\n\f\r ]/.test(value);
}

function hasUnsafeLinkScheme(destination: string): boolean {
  const decoded = decodeMarkdownDestination(destination);
  const normalized = decoded.replace(/[\u0000-\u0020\u007f]/g, "");
  return /^(?:javascript|data|vbscript|file):/i.test(normalized);
}

function decodeMarkdownDestination(destination: string): string {
  const decodedHtml = decodeHtmlCharacterReferences(destination);
  return decodedHtml.replace(/\\([\s\S])/g, (escape, character: string) => {
    const code = character.charCodeAt(0);
    const isAsciiPunctuation =
      (code >= 0x21 && code <= 0x2f) ||
      (code >= 0x3a && code <= 0x40) ||
      (code >= 0x5b && code <= 0x60) ||
      (code >= 0x7b && code <= 0x7e);
    return isAsciiPunctuation ? character : escape;
  });
}

function decodeHtmlCharacterReferences(value: string): string {
  const escapedAttribute = value.replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const fragment = parseFragment(`<a href="${escapedAttribute}"></a>`) as {
    childNodes?: Array<{ attrs?: Array<{ name: string; value: string }> }>;
  };
  return fragment.childNodes?.[0]?.attrs?.find((attribute) => attribute.name === "href")?.value ?? value;
}
