/** Longest address compared. Real ones of an item at any source are far shorter. */
export const PAGE_MAX = 500;
/** Most pages kept of one text, and of one thread. */
export const MAX_LINKS = 20;
/** More than any connector keeps of a text. */
const MAX_SCANNED = 20_000;

/** Brackets and quotes end an address: they are nearly always the text around it. */
const ADDRESS = /https:\/\/[^\s<>()[\]{}"'`|\\^]+/gi;

/**
 * An address in the one form pages are compared in: https only, in lower case,
 * without query, fragment, or a slash at the end. Undefined for anything else,
 * also for a whole site: everything there would be one matter.
 * For comparing, never for opening: lower case can be another page.
 */
export function pageOf(address: unknown): string | undefined {
  if (typeof address !== "string" || address.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  // "https://known.example@other.example/" only looks like the known one.
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  let path = url.pathname.toLowerCase();
  while (path.endsWith("/")) path = path.slice(0, -1);
  if (path === "") return undefined;
  const page = `https://${url.host}${path}`;
  return page.length > PAGE_MAX ? undefined : page;
}

/**
 * The pages a text points to, as `pageOf` gives them, in the text's order.
 * `cut`: the text goes on at the source, so an address at its very end may be
 * half of one. Quoted text counts: a reply is mostly about the same page.
 */
export function findLinks(text: string, { cut = false }: { cut?: boolean } = {}): string[] {
  const scanned = text.slice(0, MAX_SCANNED);
  const isCut = cut || scanned.length < text.length;
  const pages = new Set<string>();
  for (const { 0: found, index } of scanned.matchAll(ADDRESS)) {
    const after = index + found.length;
    // "https://example.com/item/1..." is an address somebody shortened.
    if ((isCut && after === scanned.length) || /(?:\.{3}|\u2026)/.test(found)) continue;
    const page = pageOf(found.replace(/[.,;:!?*_~]+$/, ""));
    if (page !== undefined) pages.add(page);
    if (pages.size === MAX_LINKS) break;
  }
  return [...pages];
}
