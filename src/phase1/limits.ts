export const MAX_CRAWL_PAGES = 20;
export const MAX_PROVIDER_RECORDS_PER_PAGE = 20;
export const MAX_PROVIDER_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_POLL_RESPONSE_BYTES = 64 * 1024;
export const MAX_MARKDOWN_PAGE_BYTES = 256 * 1024;
export const MAX_MARKDOWN_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
export const MAX_ZIP_EXPANDED_BYTES = 20 * 1024 * 1024;
export const PROVIDER_REQUEST_DEADLINE_MS = 10_000;
export const MAX_HTTP_PROVIDER_CONCURRENCY = 1;
export const MAX_CRAWL_DEPTH = 2;

/** Count UTF-8 bytes without allocating an encoded copy, matching TextEncoder's
 * replacement of unpaired UTF-16 surrogates with U+FFFD.
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
