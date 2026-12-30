import type { TriageItem } from "./item.ts";
import { evidenceOf, newestFirst } from "./thread.ts";

/**
 * One item per matter, also across sources (F4 AC5): what points to the page
 * of another item is put under that item, in `also`. Takes what `foldThreads`
 * gives.
 *
 * Only a connector says which page an item is about (`TriageItem.page`). A
 * link is untrusted text, so it moves its own item and nothing else: of the
 * item it points to only `evidence` and `also` change (AC6). What points to
 * several matters here, like a digest, stays by itself.
 * The order of the input does not matter. Design: DECISIONS.md "Joining across
 * sources (M5-T03, part 2b)".
 */
export function joinSources(items: Iterable<TriageItem>): TriageItem[] {
  const all = [...items].sort(newestFirst);
  const byPage = new Map<string, TriageItem>();
  for (const item of all) {
    if (item.page === undefined) continue;
    // Two connectors can read the same page. The choice must not change with time.
    const known = byPage.get(item.page);
    if (known === undefined || item.thread < known.thread) byPage.set(item.page, item);
  }
  const joined = new Map<TriageItem, TriageItem[]>();
  const rest: TriageItem[] = [];
  for (const item of all) {
    const main = matterOf(item, byPage);
    if (main === undefined || main === item) {
      rest.push(item);
      continue;
    }
    const others = joined.get(main);
    if (others) others.push(item);
    else joined.set(main, [item]);
  }
  return rest.map((item) => {
    const others = joined.get(item);
    if (others === undefined) return item;
    const also = [...(item.also ?? []), ...others].sort(newestFirst);
    // One of each first, so that every source is linked however long a thread is.
    const heads = [item, ...also].map((i) => ({ evidence: i.evidence.slice(0, 1) }));
    return { ...item, evidence: evidenceOf([...heads, item, ...also]), also };
  });
}

/** What has a page of its own is that matter, whatever it points to: so nothing is joined twice. */
function matterOf(
  item: TriageItem,
  byPage: ReadonlyMap<string, TriageItem>,
): TriageItem | undefined {
  if (item.page !== undefined) return byPage.get(item.page);
  const matters = new Set<TriageItem>();
  for (const link of item.links ?? []) {
    const matter = pageAbove(link, byPage);
    if (matter !== undefined) matters.add(matter);
  }
  return matters.size === 1 ? [...matters][0] : undefined;
}

/** The page itself, or the nearest one it is a part of. */
function pageAbove(link: string, byPage: ReadonlyMap<string, TriageItem>): TriageItem | undefined {
  for (
    let page = link;
    page.length > "https://".length;
    page = page.slice(0, page.lastIndexOf("/"))
  ) {
    const found = byPage.get(page);
    if (found !== undefined) return found;
  }
  return undefined;
}
